import { resolve } from "node:path";
import { tenantToken } from "../client/index";
import { AUTH_CLEARTEXT, StartupReader, errorResponse, pgwireTenant } from "../server/pgwire";
import type { Management } from "./service";

const assets = new Map([
  ["/", "console/index.html"], ["/app.js", "console/app.js"], ["/studio.js", "console/studio.js"], ["/style.css", "console/style.css"],
  ["/dm-sans-latin.woff2", "site/fonts/dm-sans-latin.woff2"],
]);

interface Relay {
  name: string;
  reader?: StartupReader;
  deadline?: ReturnType<typeof setTimeout>;
  upstream?: WebSocket;
  session?: ReturnType<Management["session"]>;
  phase: "starting" | "connecting" | "ready" | "closed";
}

function frame(payload: Buffer, type?: string) {
  const prefix = type ? 1 : 0;
  const out = Buffer.alloc(4 + prefix + payload.length);
  if (type) out[0] = type.charCodeAt(0);
  out.writeUInt32BE(payload.length + 4, prefix);
  payload.copy(out, 4 + prefix);
  return out;
}

// Terminate client authentication here. Only a tenant-scoped credential reaches the upstream.
async function relay(service: Management, ws: Bun.ServerWebSocket<Relay>, password: string, rest: Uint8Array) {
  const r = ws.data;
  const db = service.catalog.get(r.name);
  r.session = service.session(db, password, () => { r.upstream?.close(); ws.close(); });
  const { token, url } = service.options.upstream;
  const scoped = await tenantToken(token, db.id);
  if (r.phase === "closed") return;
  const upstream = new WebSocket(url.replace(/\/+$/, "").replace(/^http/, "ws") + "/v1/tenants/" + db.id + "/pgwire");
  upstream.binaryType = "arraybuffer";
  r.upstream = upstream;
  upstream.onopen = () => {
    if (r.phase === "closed" || !r.session?.valid()) return upstream.close();
    upstream.send(frame(Buffer.from("\x00\x03\x00\x00user\0app\0database\0" + db.id + "\0\0")));
  };
  let auth = 0;
  upstream.onmessage = e => {
    let bytes = new Uint8Array(e.data as ArrayBuffer);
    if (r.phase === "connecting") {
      const n = Math.min(bytes.length, AUTH_CLEARTEXT.length - auth);
      if (!bytes.subarray(0, n).every((v, i) => v === AUTH_CLEARTEXT[auth + i])) return ws.close();
      auth += n;
      if (auth !== AUTH_CLEARTEXT.length) return;
      bytes = bytes.subarray(n);
      upstream.send(frame(Buffer.from(scoped + "\0"), "p"));
      if (rest.length) upstream.send(rest);
      r.phase = "ready";
      clearTimeout(r.deadline);
    }
    if (bytes.length && ws.sendBinary(bytes) === 0) ws.close();
  };
  upstream.onerror = upstream.onclose = () => ws.close();
}

export function serveManagement(service: Management, port: number, hostname = "127.0.0.1") {
  const sweep = setInterval(() => void service.sweep().catch(console.error), 10_000);
  const leases = setInterval(() => service.checkSessions(), 1000);
  const server = Bun.serve<Relay>({
    port, hostname, maxRequestBodySize: service.limits.maxBodyBytes, idleTimeout: 255,
    fetch(req, server) {
      const name = pgwireTenant(req);
      if (name && server.upgrade(req, { data: { name, phase: "starting" } })) return;
      const path = new URL(req.url).pathname;
      if (path === "/healthz") return Response.json({ ok: true });
      const file = assets.get(path);
      if (file && req.method === "GET") return new Response(Bun.file(resolve(import.meta.dir, "../..", file)), {
        headers: {
          "content-security-policy": "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
          "x-content-type-options": "nosniff", "cache-control": "no-cache",
        },
      });
      return service.fetch(req);
    },
    websocket: {
      maxPayloadLength: service.limits.maxBodyBytes,
      open(ws) {
        ws.data.reader = new StartupReader(b => void ws.sendBinary(b));
        ws.data.deadline = setTimeout(() => ws.close(), 15000);
      },
      message(ws, m) {
        const d = ws.data;
        const b = typeof m === "string" ? Buffer.from(m) : m;
        if (d.phase === "ready" && d.session?.valid()) return void d.upstream!.send(b);
        if (d.phase !== "starting") return ws.close();
        const got = d.reader!.feed(b);
        if (!got) return;
        const fail = () => {
          ws.sendBinary(errorResponse("Database authentication failed", "28P01"));
          ws.close();
        };
        if (typeof got === "string" || d.reader!.database !== d.name) return fail();
        d.phase = "connecting";
        d.reader = undefined;
        void relay(service, ws, got.password, got.rest).catch(fail);
      },
      close(ws) {
        clearTimeout(ws.data.deadline);
        ws.data.phase = "closed";
        ws.data.upstream?.close();
        ws.data.session?.release();
      },
    },
  });
  return { server, stop: () => { clearInterval(sweep); clearInterval(leases); server.stop(true); } };
}
