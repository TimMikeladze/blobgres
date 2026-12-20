import { COPY_FROM_STDIN_MESSAGE, TENANT_RE, copiesFromStdin, replayable, SessionLostError, type WireSession } from "../engine/tenant-engine";
import type { RpcResult, QueryResult } from "../types";
import { safeEqual, tenantToken } from "./worker";

/**
 * Postgres wire protocol in front of a WireBackend (the Bun host, or a Durable Object). Runs in
 * Bun and in Workers: no Node APIs here. A PgWireConnection handles startup, TLS
 * negotiation and cleartext password auth itself; after that, messages go to the database's
 * Postgres a cycle at a time (up to a Sync, a simple Query or a Flush). The startup `database`
 * parameter names the database, and the password is BLOBGRES_TOKEN or a tenant token for that
 * database. Transports: TCP (src/node/pgwire.ts, TLS after an SSLRequest) and WebSocket at
 * /v1/tenants/:db/pgwire (Bun host, router, Cloudflare Worker).
 */

const SSL_REQUEST = 80877103;
const GSS_REQUEST = 80877104;
const CANCEL_REQUEST = 80877102;
const PROTOCOL_3 = 196608;
/** Startup and password messages are small; anything bigger before auth is refused. */
const PRE_AUTH_MAX = 10 * 1024;
const MESSAGE_MAX = 1 << 30;
/** Notifications held for a connection that is busy or inside a transaction. */
const NOTIFY_QUEUE_MAX = 10_000;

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

/** NotificationResponse. */
export const notificationResponse = (pid: number, channel: string, payload: string) => msg("A", concat([int32(pid), cstr(channel), cstr(payload)]));

/** ErrorResponse; FATAL closes the connection. */
export function errorResponse(message: string, code: string, severity = "FATAL") {
  return msg("E", concat([enc.encode("S"), cstr(severity), enc.encode("V"), cstr(severity), enc.encode("C"), cstr(code), enc.encode("M"), cstr(message), new Uint8Array([0])]));
}

const nameOf = (m: Uint8Array, from: number) => dec.decode(m.subarray(from, m.indexOf(0, from)));
const sqlOf = (m: Uint8Array) => {
  if (m[0] === 0x51) return dec.decode(m.subarray(5, m.length - 1));
  if (m[0] !== 0x50) return "";
  const nameEnd = m.indexOf(0, 5);
  return nameOf(m, nameEnd + 1);
};

export type SslMode = "require" | "prefer" | "off";

export interface PgWireConfig {
  /** Close a connection that holds the session (open transaction, Flush without Sync) idle this long. */
  idleInTransactionMs?: number;
  /** require: refuse password auth over plaintext; prefer: allow it; off: never offer TLS. Default require. */
  ssl?: SslMode;
  /** Milliseconds to finish startup and auth. Default 15s. */
  startupTimeoutMs?: number;
  /** Only this database may be named at startup (the WebSocket URL's). */
  database?: string;
}

/** One side of a connection: TCP (maybe upgraded to TLS) or a WebSocket. */
export interface WireTransport {
  write(bytes: Uint8Array): void;
  end(): void;
  /** Already encrypted (TLS, or a WebSocket behind HTTPS). */
  secure: boolean;
  /** Answer an SSLRequest with 'S' and switch to TLS; false when no certificate is loadable (answer 'N'). */
  startTls?: () => boolean;
}

/** A connection's way into its database's session (TenantEngine.wire / wireClose). */
export interface WireHandle {
  lease?(sql: string): Promise<RpcResult<QueryResult>>;
  cycle(bytes: Uint8Array, o: { replay: boolean; named: string[]; stateful?: boolean }): Promise<Uint8Array>;
  close(statements: string[]): Promise<void>;
}

export interface WireBackend {
  env: { BLOBGRES_TOKEN?: string; BLOBGRES_HOST_TENANT?: string; BLOBGRES_PGWIRE_SESSION?: string; BLOBGRES_PGWIRE_LEASE_IDLE_MS?: string };
  openWire(db: string, session: WireSession): Promise<WireHandle>;
  /** A query outside the connection's session, in object row mode. */
  query(db: string, sql: string): Promise<RpcResult<QueryResult>>;
}

export class PgWireConnection {
  private buf = new Uint8Array();
  private phase: "startup" | "password" | "auth" | "ready" | "closed" = "startup";
  private params: Record<string, string> = {};
  private database?: string;
  private wire?: WireHandle;
  private readonly session: WireSession = {
    release: null,
    status: "I",
    pid: (Math.random() * 2 ** 31) | 0,
    notify: (channel, payload, pid) => this.notify(notificationResponse(pid, channel, payload)),
  };
  /** Cycles queued or running: notifications wait until none are. */
  private cycles = 0;
  private outbox: Uint8Array[] = [];
  private dropped = 0;
  private pending: Uint8Array[] = [];
  private readonly statements = new Set<string>();
  private readonly statementPrefix = enc.encode(crypto.randomUUID() + "_");
  /** Named statements sent to Postgres in earlier cycles: a restart since then breaks the connection. */
  private sent = 0;
  private queue: Promise<void> = Promise.resolve();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null;

  constructor(
    private readonly host: WireBackend,
    private readonly t: WireTransport,
    private readonly cfg: PgWireConfig = {},
  ) {
    this.startupTimer = setTimeout(() => this.fatal("timeout waiting for startup", "08P01"), cfg.startupTimeoutMs ?? 15_000);
  }

  private send(bytes: Uint8Array) {
    if (this.phase !== "closed") this.t.write(bytes);
  }

  private fatal(message: string, code: string) {
    if (this.phase === "closed") return;
    try {
      this.t.write(errorResponse(message, code));
      this.t.end();
    } finally {
      this.closed();
    }
  }

  /** Bytes from the client. */
  feed(chunk: Uint8Array) {
    if (this.phase === "closed") return;
    if (chunk.length) this.buf = this.buf.length ? concat([this.buf, chunk]) : new Uint8Array(chunk);
    while (this.phase === "startup" || this.phase === "password" || this.phase === "ready") {
      const typed = this.phase !== "startup";
      const head = typed ? 5 : 4;
      if (this.buf.length < head) return;
      const len = new DataView(this.buf.buffer, this.buf.byteOffset).getUint32(typed ? 1 : 0);
      const total = typed ? 1 + len : len;
      const max = this.phase === "ready" ? MESSAGE_MAX : PRE_AUTH_MAX;
      if (len < 4 || total > max) return this.fatal("invalid message length", "08P01");
      if (this.buf.length < total) return;
      const m = this.buf.slice(0, total);
      this.buf = this.buf.subarray(total);
      if (this.phase === "startup") this.startup(m);
      else if (this.phase === "password") this.password(m);
      else this.frontend(m);
    }
  }

  private startup(packet: Uint8Array) {
    if (packet.length < 8) return this.fatal("invalid startup packet", "08P01");
    const code = new DataView(packet.buffer, packet.byteOffset).getInt32(4);
    const ssl = this.cfg.ssl ?? "require";
    if (code === SSL_REQUEST) {
      if (!this.t.startTls || this.t.secure || ssl === "off") return this.send(enc.encode("N"));
      // Bytes sent before the handshake would be read as if they came over TLS (CVE-2021-23214).
      if (this.buf.length) return this.fatal("received unencrypted data after SSL request", "08P01");
      if (!this.t.startTls()) this.send(enc.encode("N"));
      return;
    }
    if (code === GSS_REQUEST) return this.send(enc.encode("N"));
    if (code === CANCEL_REQUEST) {
      this.t.end();
      return this.closed();
    }
    if (code !== PROTOCOL_3) return this.fatal(`unsupported frontend protocol ${code >> 16}.${code & 0xffff}`, "0A000");
    const parts = dec.decode(packet.subarray(8)).split("\0");
    for (let i = 0; i + 1 < parts.length && parts[i]; i += 2) this.params[parts[i]] = parts[i + 1];
    const db = this.params.database || this.params.user;
    if (!db || !TENANT_RE.test(db)) return this.fatal(`invalid database name "${db ?? ""}"`, "3D000");
    const only = this.host.env.BLOBGRES_HOST_TENANT;
    if (only && db !== only) return this.fatal(`this host serves database "${only}" only`, "3D000");
    if (this.cfg.database && db !== this.cfg.database) return this.fatal(`this endpoint serves database "${this.cfg.database}" only`, "3D000");
    if (!this.t.secure && ssl === "require") return this.fatal("TLS is required: connect with sslmode=require", "28000");
    this.database = db;
    this.phase = "password";
    this.send(msg("R", int32(3)));
  }

  private password(m: Uint8Array) {
    if (m[0] !== 0x70) return this.fatal("expected a password message", "08P01");
    // The limit is for the client: opening the database (restore, journal replay) can take longer.
    if (this.startupTimer) clearTimeout(this.startupTimer);
    this.startupTimer = null;
    this.phase = "auth";
    void this.authenticate(dec.decode(m.subarray(5, m.length - 1))).catch((e) => this.fatal(String(e?.message ?? e), "XX000"));
  }

  private async authenticate(password: string) {
    const db = this.database!;
    const token = this.host.env.BLOBGRES_TOKEN;
    const ok = !!token && ((await safeEqual(password, token)) || (password.startsWith("t1.") && (await safeEqual(password, await tenantToken(token, db)))));
    if (!ok) return this.fatal(`password authentication failed for database "${db}"`, "28P01");
    const wire = await this.host.openWire(db, this.session);
    this.wire = wire;
    if ((this.phase as string) === "closed") return void wire.close([]);
    // Boots (or creates) the database, and reads what clients expect to be told at startup.
    const sql = "select current_setting('server_version') v, current_setting('TimeZone') tz, current_setting('DateStyle') ds, current_setting('IntervalStyle') iv";
    const exclusive = this.host.env.BLOBGRES_PGWIRE_SESSION === "exclusive";
    if (exclusive && !wire.lease) return this.fatal("exclusive sessions unavailable", "0A000");
    const startup = exclusive ? wire.lease!(sql) : this.host.query(db, sql);
    // A disconnect during login must wait for the reservation before releasing it.
    this.queue = startup.then(() => {}, () => {});
    const r = await startup;
    if (!r.ok) return this.fatal(r.error.message, r.error.code === "53300" ? "53300" : "57P03");
    if ((this.phase as string) === "closed") return;
    const row = r.result.rows[0] as { v: string; tz: string; ds: string; iv: string };
    this.phase = "ready";
    this.send(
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
        parameterStatus("application_name", this.params.application_name ?? ""),
        parameterStatus("is_superuser", "on"),
        msg("K", concat([int32(this.session.pid!), int32((Math.random() * 2 ** 31) | 0)])),
        readyForQuery("I"),
      ]),
    );
    this.armIdleTimeout();
    // Messages that arrived during auth.
    this.feed(new Uint8Array());
  }

  /** Track named prepared statements so they can be deallocated when the connection closes. */
  private track(m: Uint8Array) {
    if (m[0] === 0x50) {
      const name = nameOf(m, 5);
      if (name) this.statements.add(name);
    } else if (m[0] === 0x43 && m[5] === 0x53) {
      this.statements.delete(nameOf(m, 6));
    }
  }

  /** Drivers reuse statement names on different connections to the same backend. */
  private scopeStatement(m: Uint8Array) {
    // Parse has a statement name first. Bind has it after the portal name.
    // Describe and Close identify statements with an S, and portals with a P.
    const at = m[0] === 0x50 ? 5 : m[0] === 0x42 ? m.indexOf(0, 5) + 1 :
      (m[0] === 0x44 || m[0] === 0x43) && m[5] === 0x53 ? 6 : 0;
    if (!at || !m[at]) return m;
    const scoped = concat([m.subarray(0, at), this.statementPrefix, m.subarray(at)]);
    new DataView(scoped.buffer).setUint32(1, scoped.length - 1);
    return scoped;
  }

  private frontend(m: Uint8Array) {
    const type = m[0];
    if (type === 0x58) {
      // Terminate
      this.t.end();
      return this.closed();
    }
    m = this.scopeStatement(m);
    this.track(m);
    this.pending.push(m);
    if (type === 0x51) {
      this.pending = [];
      return this.cycle([m], replayable(sqlOf(m)));
    }
    // Sync, Flush, CopyDone, CopyFail
    if (type === 0x53 || type === 0x48 || type === 0x63 || type === 0x66) {
      const batch = this.pending;
      this.pending = [];
      const executes = batch.filter((x) => x[0] === 0x45).length;
      return this.cycle(batch, type === 0x53 && executes === 1);
    }
  }

  private cycle(messages: Uint8Array[], replay: boolean) {
    const stateful = this.sent > 0;
    this.sent = this.statements.size;
    const refused = messages.some((m) => copiesFromStdin(sqlOf(m)));
    const bytes = concat(messages);
    const named = messages.filter((m) => m[0] === 0x50).map((m) => nameOf(m, 5)).filter(Boolean);
    this.cycles++;
    this.queue = this.queue.then(async () => {
      if (this.phase === "closed") return;
      try {
        if (this.idleTimer) clearTimeout(this.idleTimer);
        this.idleTimer = null;
        const out = refused
          ? concat([errorResponse(COPY_FROM_STDIN_MESSAGE, "0A000", "ERROR"), readyForQuery(this.session.status)])
          : await this.wire!.cycle(bytes, { replay, named, stateful });
        if ((this.phase as string) === "closed") return;
        this.send(out);
        this.armIdleTimeout();
      } catch (e: any) {
        this.fatal(String(e?.message ?? e), e instanceof SessionLostError ? "57P01" : "XX000");
      } finally {
        this.cycles--;
        this.flushNotifications();
      }
    });
  }

  /**
   * A notification for this connection. Like Postgres, held while a reply is pending or a
   * transaction is open, and sent once the connection is idle.
   */
  private notify(m: Uint8Array) {
    if (this.phase === "closed") return;
    if (this.outbox.length >= NOTIFY_QUEUE_MAX) {
      if (this.dropped++ === 0) console.warn(`[pgwire ${this.database}] notification queue full: dropping notifications`);
      return;
    }
    this.outbox.push(m);
    this.flushNotifications();
  }

  private flushNotifications() {
    if (!this.outbox.length || this.cycles || this.phase !== "ready" || this.session.status !== "I") return;
    const out = concat(this.outbox);
    this.outbox = [];
    this.dropped = 0;
    this.send(out);
  }

  private armIdleTimeout() {
    const tx = this.cfg.idleInTransactionMs ?? 30_000;
    const configured = Number(this.host.env.BLOBGRES_PGWIRE_LEASE_IDLE_MS);
    const lease = this.host.env.BLOBGRES_PGWIRE_SESSION === "exclusive"
      ? (configured > 0 && configured <= 2_147_483_647 ? configured : 30_000)
      : Infinity;
    if (this.session.release && tx > 0 && tx <= lease) {
      this.idleTimer = setTimeout(() => this.fatal("terminating connection due to idle-in-transaction timeout", "25P03"), tx);
    } else if (Number.isFinite(lease)) {
      this.idleTimer = setTimeout(() => this.fatal("exclusive connection idle timeout", "57P05"), lease);
    }
  }

  /** The transport closed (or this side closed it): free the session. */
  closed() {
    if (this.phase === "closed") return;
    this.phase = "closed";
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.startupTimer) clearTimeout(this.startupTimer);
    const wire = this.wire;
    if (!wire) return;
    this.queue = this.queue.then(() => wire.close([...this.statements])).catch((e) => console.warn(`[pgwire ${this.database}] close failed`, String(e)));
  }
}

const PGWIRE_PATH = /^\/v1\/tenants\/([^/]+)\/pgwire$/;

/** The database named by a /v1/tenants/:db/pgwire WebSocket upgrade, or null. */
export function pgwireTenant(req: Request): string | null {
  if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return null;
  const m = PGWIRE_PATH.exec(new URL(req.url).pathname);
  if (!m) return null;
  try {
    const t = decodeURIComponent(m[1]);
    return TENANT_RE.test(t) ? t : null;
  } catch {
    return null;
  }
}

/** Load balancers drop quiet connections (ALB after 60s): ping more often than that. */
export const WS_PING_MS = 25_000;

/**
 * Reads a client's startup up to its password, without a database behind it: the router uses
 * this to check the password before it starts a host. Returns what to send the host once checked.
 */
export class StartupReader {
  private buf = new Uint8Array();
  private startup?: Uint8Array;
  database?: string;
  constructor(private readonly reply: (b: Uint8Array) => void) {}

  /** Feeds bytes; returns {startup, password, rest} once a password arrived, an error string, or null for more. */
  feed(chunk: Uint8Array): { startup: Uint8Array; password: string; passwordMsg: Uint8Array; rest: Uint8Array } | string | null {
    this.buf = this.buf.length ? concat([this.buf, chunk]) : new Uint8Array(chunk);
    for (;;) {
      const typed = !!this.startup;
      const head = typed ? 5 : 4;
      if (this.buf.length < head) return null;
      const len = new DataView(this.buf.buffer, this.buf.byteOffset).getUint32(typed ? 1 : 0);
      const total = typed ? 1 + len : len;
      if (len < 4 || total > PRE_AUTH_MAX) return "invalid message length";
      if (this.buf.length < total) return null;
      const m = this.buf.slice(0, total);
      this.buf = this.buf.subarray(total);
      if (typed) {
        if (m[0] !== 0x70) return "expected a password message";
        return { startup: this.startup!, password: dec.decode(m.subarray(5, m.length - 1)), passwordMsg: m, rest: this.buf };
      }
      if (m.length < 8) return "invalid startup packet";
      const code = new DataView(m.buffer, m.byteOffset).getInt32(4);
      if (code === SSL_REQUEST || code === GSS_REQUEST) {
        this.reply(enc.encode("N"));
        continue;
      }
      if (code !== PROTOCOL_3) return "unsupported frontend protocol";
      const parts = dec.decode(m.subarray(8)).split("\0");
      const params: Record<string, string> = {};
      for (let i = 0; i + 1 < parts.length && parts[i]; i += 2) params[parts[i]] = parts[i + 1];
      this.database = params.database || params.user;
      this.startup = m;
      this.reply(msg("R", int32(3)));
    }
  }
}

/** AuthenticationCleartextPassword, which a host sends and the router has already sent. */
export const AUTH_CLEARTEXT = msg("R", int32(3));
