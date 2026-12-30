import net from "node:net";
import tls from "node:tls";
import { readFileSync, statSync } from "node:fs";
import { PgWireConnection, WS_PING_MS, pgwireTenant } from "../server/pgwire.js";
export * from "../server/pgwire.js";
/** A TenantHost as a pgwire backend. */
export function hostBackend(host) {
    return {
        env: host.env,
        openWire: (db, session) => host.openWire(db, session),
        cancel: (pid, secret) => host.cancel(pid, secret),
    };
}
/**
 * PEM text, `base64:` and base64 PEM (for secret stores that mangle newlines), or a file path
 * for each. Files are re-read when they change (certificate renewals);
 * while a new pair is unreadable (missing, or half replaced) the last good one is kept. Returns
 * null from the getter until a pair has loaded.
 */
export function tlsSource(cert, key) {
    if (!cert || !key)
        return null;
    const inline = (v) => v.includes("-----BEGIN") || v.startsWith("base64:");
    const stamp = (v) => (inline(v) ? "" : String(statSync(v).mtimeMs));
    const read = (v) => (v.startsWith("base64:") ? Buffer.from(v.slice(7), "base64").toString() : inline(v) ? v : readFileSync(v, "utf8"));
    let good = null;
    let tried = "";
    return () => {
        try {
            const at = stamp(cert) + "/" + stamp(key);
            if (at !== tried) {
                tried = at;
                good = tls.createSecureContext({ cert: read(cert), key: read(key) });
            }
        }
        catch (e) {
            if (!good)
                console.warn("[pgwire] TLS certificate not loadable yet:", String(e.message ?? e));
        }
        return good;
    };
}
/** Postgres wire protocol over TCP, upgraded to TLS after an SSLRequest when a certificate is set. */
export async function listenPgWire(host, o) {
    const backend = hostBackend(host);
    const ssl = o.ssl ?? "require";
    const secureContext = ssl === "off" ? null : tlsSource(o.tlsCert, o.tlsKey);
    if (ssl === "require" && !secureContext) {
        throw new Error("pgwire: BLOBGRES_PGWIRE_SSL=require needs BLOBGRES_PGWIRE_TLS_CERT and BLOBGRES_PGWIRE_TLS_KEY (or BLOBGRES_PGWIRE_SSL=off on a private network)");
    }
    // A certificate that isn't there yet (Caddy still obtaining it) only declines TLS until it is.
    secureContext?.();
    const sockets = new Set();
    const server = net.createServer({ keepAlive: true, keepAliveInitialDelay: 30_000, noDelay: true }, (sock) => {
        sockets.add(sock);
        let current = sock;
        const t = {
            secure: false,
            write: (b) => void current.write(b),
            end: () => void current.end(),
        };
        if (secureContext) {
            t.startTls = () => {
                const ctx = secureContext();
                if (!ctx)
                    return false;
                sock.write("S");
                sock.removeAllListeners("data");
                const ts = new tls.TLSSocket(sock, { isServer: true, secureContext: ctx, ALPNProtocols: ["postgresql"] });
                current = ts;
                t.secure = true;
                ts.on("data", (d) => conn.feed(d));
                ts.on("error", () => ts.destroy());
                ts.on("close", () => conn.closed());
                return true;
            };
        }
        const conn = new PgWireConnection(backend, t, o);
        sock.on("data", (d) => conn.feed(d));
        sock.on("error", () => sock.destroy());
        sock.on("close", () => {
            sockets.delete(sock);
            conn.closed();
        });
    });
    const listen = (hostname) => new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(o.port, hostname, () => (server.off("error", reject), resolve()));
    });
    // "::" takes IPv4 too, and Fly's proxy reaches Machines over IPv6. Hosts without IPv6 get 0.0.0.0.
    if (o.hostname)
        await listen(o.hostname);
    else
        await listen("::").catch((e) => (e?.code === "EAFNOSUPPORT" || e?.code === "EADDRNOTAVAIL" ? listen("0.0.0.0") : Promise.reject(e)));
    return {
        port: server.address().port,
        drain: () => void server.close(),
        stop() {
            server.close();
            for (const s of sockets)
                s.destroy();
        },
    };
}
/**
 * Options of serve() for a host: the HTTP API, plus pgwire tunnelled through a WebSocket at
 * /v1/tenants/:db/pgwire (binary frames carry the Postgres byte stream). The WebSocket is as
 * private as the HTTP endpoint it rides on, so TLS is not negotiated inside it.
 */
export function hostServe(host, cfg = {}) {
    const backend = hostBackend(host);
    return {
        fetch(req, server) {
            const tenant = pgwireTenant(req);
            if (tenant)
                return server.upgrade(req, { data: { tenant } }) ? undefined : new Response("websocket upgrade failed", { status: 400 });
            return host.fetch(req);
        },
        websocket: {
            open(ws) {
                const t = {
                    secure: true,
                    // 0: the server dropped the frame (backpressure limit). A gap in the byte stream can't be recovered.
                    write: (b) => void (ws.sendBinary(b) === 0 && ws.close(1011, "backpressure")),
                    end: () => ws.close(),
                };
                ws.data.conn = new PgWireConnection(backend, t, { ...cfg, database: ws.data.tenant });
                ws.data.ping = setInterval(() => ws.ping(), WS_PING_MS);
            },
            message(ws, m) {
                ws.data.conn.feed(typeof m === "string" ? new TextEncoder().encode(m) : new Uint8Array(m));
            },
            close(ws) {
                clearInterval(ws.data.ping);
                ws.data.conn?.closed();
            },
        },
    };
}
