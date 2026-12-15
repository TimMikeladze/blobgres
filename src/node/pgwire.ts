import type { Socket, TCPSocketListener } from "bun";
import { TENANT_RE, replayable, type WireSession } from "../engine/tenant-engine";
import { safeEqual, tenantToken } from "../server/worker";
import type { TenantHost } from "./host";

/**
 * Postgres wire protocol in front of a TenantHost. Startup, SSL refusal and cleartext password
 * auth happen here; after that, messages go to the database's Postgres a cycle at a time (up to
 * a Sync, a simple Query or a Flush). The startup `database` parameter names the database, and
 * the password is BLOBGRES_TOKEN or a tenant token for that database. No TLS.
 */

const SSL_REQUEST = 80877103;
const GSS_REQUEST = 80877104;
const CANCEL_REQUEST = 80877102;
const PROTOCOL_3 = 196608;

interface Conn {
  buf: Uint8Array;
  phase: "startup" | "password" | "auth" | "ready" | "closed";
  params: Record<string, string>;
  database?: string;
  wire?: { cycle(bytes: Uint8Array, o: { replay: boolean; named: string[] }): Promise<Uint8Array>; close(statements: string[]): Promise<void> };
  session: WireSession;
  pending: Uint8Array[];
  statements: Set<string>;
  queue: Promise<void>;
  out: Uint8Array[];
  idleTimer: ReturnType<typeof setTimeout> | null;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function msg(type: string, body: Uint8Array = new Uint8Array()): Uint8Array {
  const out = new Uint8Array(5 + body.length);
  out[0] = type.charCodeAt(0);
  new DataView(out.buffer).setUint32(1, 4 + body.length);
  out.set(body, 5);
  return out;
}
const int32 = (n: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setInt32(0, n);
  return b;
};
const concat = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) (out.set(p, o), (o += p.length));
  return out;
};
const cstr = (s: string) => enc.encode(s + "\0");
const parameterStatus = (k: string, v: string) => msg("S", concat([cstr(k), cstr(v)]));
const readyForQuery = (s: string) => msg("Z", enc.encode(s));

// PGlite exits when Postgres asks the client for COPY data: refuse it before it gets there.
const COPY_FROM_STDIN = /\bcopy\b[\s\S]*?\bfrom\s+stdin\b/i;
const sqlOf = (m: Uint8Array) => (m[0] === 0x51 ? dec.decode(m.subarray(5, m.length - 1)) : m[0] === 0x50 ? dec.decode(m.subarray(m.indexOf(0, 5) + 1, m.indexOf(0, m.indexOf(0, 5) + 1))) : "");

/** ErrorResponse; FATAL closes the connection. */
function errorResponse(message: string, code: string, severity = "FATAL") {
  return msg("E", concat([enc.encode("S"), cstr(severity), enc.encode("V"), cstr(severity), enc.encode("C"), cstr(code), enc.encode("M"), cstr(message), new Uint8Array([0])]));
}

export interface PgWireOptions {
  port: number;
  hostname?: string;
  /** Roll back and close a connection idle inside a transaction for this long. */
  idleInTransactionMs?: number;
}

export function listenPgWire(host: TenantHost, o: PgWireOptions): TCPSocketListener<Conn> {
  const token = host.env.BLOBGRES_TOKEN;
  const idleTx = o.idleInTransactionMs ?? 30_000;

  const send = (s: Socket<Conn>, bytes: Uint8Array) => {
    const c = s.data;
    if (c.out.length) return void c.out.push(bytes);
    const n = s.write(bytes);
    if (n < bytes.length) c.out.push(bytes.subarray(Math.max(n, 0)));
  };

  const fatal = (s: Socket<Conn>, message: string, code: string) => {
    send(s, errorResponse(message, code));
    s.flush();
    s.end();
  };

  async function authenticate(s: Socket<Conn>, password: string) {
    const c = s.data;
    const db = c.database!;
    const ok = !!token && ((await safeEqual(password, token)) || (password.startsWith("t1.") && (await safeEqual(password, await tenantToken(token, db)))));
    if (!ok) return fatal(s, `password authentication failed for database "${db}"`, "28P01");
    c.wire = await host.openWire(db, c.session);
    if (c.phase === "closed") return;
    // Boots (or creates) the database, and reads what clients expect to be told at startup.
    const r = await host
      .api(db)
      .query(db, "select current_setting('server_version') v, current_setting('TimeZone') tz, current_setting('DateStyle') ds, current_setting('IntervalStyle') iv", [], { rowMode: "object" });
    if (!r.ok) return fatal(s, r.error.message, "57P03");
    const row = r.result.rows[0] as { v: string; tz: string; ds: string; iv: string };
    c.phase = "ready";
    send(
      s,
      concat([
        msg("R", int32(0)),
        parameterStatus("server_version", row.v),
        parameterStatus("server_encoding", "UTF8"),
        parameterStatus("client_encoding", "UTF8"),
        parameterStatus("DateStyle", row.ds),
        parameterStatus("IntervalStyle", row.iv),
        parameterStatus("TimeZone", row.tz),
        parameterStatus("integer_datetimes", "on"),
        parameterStatus("standard_conforming_strings", "on"),
        parameterStatus("application_name", c.params.application_name ?? ""),
        parameterStatus("is_superuser", "on"),
        msg("K", concat([int32(process.pid), int32((Math.random() * 2 ** 31) | 0)])),
        readyForQuery("I"),
      ]),
    );
    // Messages that arrived during auth.
    data(s, new Uint8Array());
  }

  function startup(s: Socket<Conn>, packet: Uint8Array) {
    const c = s.data;
    const code = new DataView(packet.buffer, packet.byteOffset).getInt32(4);
    if (code === SSL_REQUEST || code === GSS_REQUEST) return void send(s, enc.encode("N"));
    if (code === CANCEL_REQUEST) return void s.end();
    if (code !== PROTOCOL_3) return fatal(s, `unsupported protocol ${code >> 16}.${code & 0xffff}`, "0A000");
    const parts = dec.decode(packet.subarray(8)).split("\0");
    for (let i = 0; i + 1 < parts.length && parts[i]; i += 2) c.params[parts[i]] = parts[i + 1];
    const db = c.params.database || c.params.user;
    if (!db || !TENANT_RE.test(db)) return fatal(s, `invalid database name "${db ?? ""}"`, "3D000");
    const only = host.env.BLOBGRES_HOST_TENANT;
    if (only && db !== only) return fatal(s, `this host serves database "${only}" only`, "3D000");
    c.database = db;
    c.phase = "password";
    send(s, msg("R", int32(3)));
  }

  /** Track named prepared statements so they can be deallocated when the connection closes. */
  function track(c: Conn, m: Uint8Array) {
    const type = String.fromCharCode(m[0]);
    if (type === "P") {
      const name = dec.decode(m.subarray(5, m.indexOf(0, 5)));
      if (name) c.statements.add(name);
    } else if (type === "C" && m[5] === 0x53) {
      c.statements.delete(dec.decode(m.subarray(6, m.indexOf(0, 6))));
    }
  }

  function cycle(s: Socket<Conn>, messages: Uint8Array[], replay: boolean) {
    const c = s.data;
    const bytes = concat(messages);
    if (messages.some((m) => COPY_FROM_STDIN.test(sqlOf(m)))) {
      c.queue = c.queue.then(() => {
        if (c.phase !== "closed") send(s, concat([errorResponse("COPY FROM STDIN is not supported over pgwire; use INSERT", "0A000", "ERROR"), readyForQuery(c.session.status)]));
      });
      return;
    }
    const named = messages.filter((m) => m[0] === 0x50).map((m) => dec.decode(m.subarray(5, m.indexOf(0, 5)))).filter(Boolean);
    if (c.idleTimer) clearTimeout(c.idleTimer);
    c.idleTimer = null;
    c.queue = c.queue.then(async () => {
      if (c.phase === "closed") return;
      try {
        const out = await c.wire!.cycle(bytes, { replay, named });
        // The socket may have closed while the cycle ran.
        if ((c.phase as Conn["phase"]) === "closed") return;
        send(s, out);
        // Holding the session: inside a transaction, or between a Flush and its Sync.
        if (c.session.release && idleTx > 0) {
          c.idleTimer = setTimeout(() => fatal(s, "terminating connection due to idle-in-transaction timeout", "25P03"), idleTx);
        }
      } catch (e: any) {
        fatal(s, String(e?.message ?? e), "XX000");
      }
    });
  }

  function frontend(s: Socket<Conn>, m: Uint8Array) {
    const c = s.data;
    const type = String.fromCharCode(m[0]);
    if (type === "X") return void s.end();
    track(c, m);
    c.pending.push(m);
    if (type === "Q") {
      const sql = dec.decode(m.subarray(5, m.length - 1));
      c.pending = [];
      return cycle(s, [m], replayable(sql));
    }
    if (type === "S" || type === "H" || type === "c" || type === "f") {
      const batch = c.pending;
      c.pending = [];
      const executes = batch.filter((x) => x[0] === 0x45).length;
      return cycle(s, batch, type === "S" && executes === 1);
    }
  }

  function data(s: Socket<Conn>, chunk: Uint8Array) {
    const c = s.data;
    if (chunk.length) c.buf = c.buf.length ? concat([c.buf, chunk]) : new Uint8Array(chunk);
    while (c.phase !== "closed" && c.phase !== "auth") {
      const typed = c.phase !== "startup";
      const head = typed ? 5 : 4;
      if (c.buf.length < head) return;
      const len = new DataView(c.buf.buffer, c.buf.byteOffset).getUint32(typed ? 1 : 0);
      const total = typed ? 1 + len : len;
      if (len < 4 || total > 1 << 30) return fatal(s, "invalid message length", "08P01");
      if (c.buf.length < total) return;
      const m = c.buf.slice(0, total);
      c.buf = c.buf.subarray(total);
      if (c.phase === "startup") startup(s, m);
      else if (c.phase === "password") {
        if (m[0] !== 0x70) return fatal(s, "expected a password message", "08P01");
        const password = dec.decode(m.subarray(5, m.length - 1));
        c.phase = "auth";
        void authenticate(s, password).catch((e) => fatal(s, String(e?.message ?? e), "XX000"));
        return;
      } else frontend(s, m);
    }
  }

  return Bun.listen<Conn>({
    hostname: o.hostname ?? "0.0.0.0",
    port: o.port,
    socket: {
      open(s) {
        s.data = {
          buf: new Uint8Array(),
          phase: "startup",
          params: {},
          session: { release: null, status: "I" },
          pending: [],
          statements: new Set(),
          queue: Promise.resolve(),
          out: [],
          idleTimer: null,
        };
      },
      data(s, chunk) {
        data(s, chunk);
      },
      drain(s) {
        const c = s.data;
        while (c.out.length) {
          const b = c.out[0];
          const n = s.write(b);
          if (n < b.length) {
            c.out[0] = b.subarray(Math.max(n, 0));
            return;
          }
          c.out.shift();
        }
      },
      close(s) {
        const c = s.data;
        const wasReady = !!c.wire;
        c.phase = "closed";
        if (c.idleTimer) clearTimeout(c.idleTimer);
        if (!wasReady) return;
        c.queue = c.queue.then(() => c.wire!.close([...c.statements])).catch((e) => console.warn(`[pgwire ${c.database}] close failed`, String(e)));
      },
    },
  });
}
