import net from "node:net";
/**
 * Listens on localhost and tunnels each Postgres connection over the WebSocket endpoint at
 * <url>/v1/tenants/<database>/pgwire, for psql and drivers that need TCP when a deploy only has
 * HTTPS (Fargate, MicroVMs behind the router). The startup packet names the database; TLS is
 * declined locally because the WebSocket is already encrypted by https:// URLs.
 */
export async function proxyPgWire(o) {
    // Node's own WebSocket can't ping.
    const Socket = process.versions.bun ? WebSocket : (await import("ws")).WebSocket;
    const base = o.url.replace(/\/+$/, "").replace(/^http/, "ws");
    /** Which database a connection's cancel key belongs to: a cancel request names no database. */
    const keys = new Map();
    const server = net.createServer({ noDelay: true }, (sock) => {
        let buf = Buffer.alloc(0);
        let ws = null;
        let queue = [];
        let key = "";
        /** The server's messages up to the first ReadyForQuery, to find its BackendKeyData. */
        let login = Buffer.alloc(0);
        const watch = (b, db) => {
            if (!login)
                return;
            login = Buffer.concat([login, b]);
            while (login && login.length >= 5) {
                const size = 1 + login.readUInt32BE(1);
                if (login.length < size)
                    return;
                if (login[0] === 0x4b)
                    keys.set((key = login.subarray(5, 13).toString("hex")), db);
                login = login[0] === 0x5a || login[0] === 0x45 ? null : login.subarray(size);
            }
        };
        const onData = (d) => {
            if (ws)
                return ws.readyState === Socket.OPEN ? ws.send(d) : void queue.push(d);
            buf = Buffer.concat([buf, d]);
            while (buf.length >= 8) {
                const len = buf.readUInt32BE(0);
                if (len < 8 || len > 10240)
                    return void sock.destroy();
                if (buf.length < len)
                    return;
                const code = buf.readInt32BE(4);
                const packet = buf.subarray(0, len);
                buf = buf.subarray(len);
                if (code === 80877103 || code === 80877104) {
                    sock.write("N");
                    continue;
                }
                if (code === 80877102) {
                    const target = keys.get(packet.subarray(8, 16).toString("hex"));
                    sock.end();
                    if (!target)
                        return;
                    const c = new Socket(`${base}/v1/tenants/${encodeURIComponent(target)}/pgwire`);
                    c.onopen = () => c.send(new Uint8Array(packet));
                    return;
                }
                if (code !== 196608)
                    return void sock.destroy();
                const parts = packet.subarray(8).toString().split("\0");
                const params = {};
                for (let i = 0; i + 1 < parts.length && parts[i]; i += 2)
                    params[parts[i]] = parts[i + 1];
                const db = params.database || params.user || "";
                ws = new Socket(`${base}/v1/tenants/${encodeURIComponent(db)}/pgwire`);
                ws.binaryType = "arraybuffer";
                queue = [new Uint8Array(packet), ...(buf.length ? [new Uint8Array(buf)] : [])];
                // A Cloudflare Worker can't ping; pinging from here keeps idle connections open behind
                // proxies that drop quiet WebSockets.
                let ping;
                ws.onopen = () => {
                    for (const b of queue)
                        ws.send(b);
                    queue = [];
                    ping = setInterval(() => ws?.ping?.(), 25_000);
                };
                ws.onmessage = (e) => {
                    const b = new Uint8Array(e.data);
                    watch(b, db);
                    sock.write(b);
                };
                ws.onclose = () => (clearInterval(ping), sock.end());
                ws.onerror = () => sock.destroy();
                return;
            }
        };
        sock.on("data", onData);
        sock.on("error", () => sock.destroy());
        sock.on("close", () => {
            keys.delete(key);
            ws?.close();
        });
    });
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(o.port, o.hostname ?? "127.0.0.1", () => resolve());
    });
    return { port: server.address().port, stop: () => server.close() };
}
