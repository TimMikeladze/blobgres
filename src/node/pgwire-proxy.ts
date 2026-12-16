import net from "node:net";

/**
 * Listens on localhost and tunnels each Postgres connection over the WebSocket endpoint at
 * <url>/v1/tenants/<database>/pgwire, for psql and drivers that need TCP when a deploy only has
 * HTTPS (Fargate, MicroVMs behind the router). The startup packet names the database; TLS is
 * declined locally because the WebSocket is already encrypted by https:// URLs.
 */
export async function proxyPgWire(o: { url: string; port: number; hostname?: string }) {
  const base = o.url.replace(/\/+$/, "").replace(/^http/, "ws");
  const server = net.createServer({ noDelay: true }, (sock) => {
    let buf = Buffer.alloc(0);
    let ws: WebSocket | null = null;
    let queue: Uint8Array[] = [];
    const onData = (d: Buffer) => {
      if (ws) return ws.readyState === WebSocket.OPEN ? ws.send(d) : void queue.push(d);
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 8) {
        const len = buf.readUInt32BE(0);
        if (len < 8 || len > 10240) return void sock.destroy();
        if (buf.length < len) return;
        const code = buf.readInt32BE(4);
        const packet = buf.subarray(0, len);
        buf = buf.subarray(len);
        if (code === 80877103 || code === 80877104) {
          sock.write("N");
          continue;
        }
        if (code !== 196608) return void sock.destroy();
        const parts = packet.subarray(8).toString().split("\0");
        const params: Record<string, string> = {};
        for (let i = 0; i + 1 < parts.length && parts[i]; i += 2) params[parts[i]] = parts[i + 1];
        const db = params.database || params.user || "";
        ws = new WebSocket(`${base}/v1/tenants/${encodeURIComponent(db)}/pgwire`);
        ws.binaryType = "arraybuffer";
        queue = [new Uint8Array(packet), ...(buf.length ? [new Uint8Array(buf)] : [])];
        // A Cloudflare Worker can't ping; pinging from here keeps idle connections open behind
        // proxies that drop quiet WebSockets.
        let ping: ReturnType<typeof setInterval> | undefined;
        ws.onopen = () => {
          for (const b of queue) ws!.send(b);
          queue = [];
          ping = setInterval(() => (ws as any)?.ping?.(), 25_000);
        };
        ws.onmessage = (e) => void sock.write(new Uint8Array(e.data as ArrayBuffer));
        ws.onclose = () => (clearInterval(ping), sock.end());
        ws.onerror = () => sock.destroy();
        return;
      }
    };
    sock.on("data", onData);
    sock.on("error", () => sock.destroy());
    sock.on("close", () => ws?.close());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.port, o.hostname ?? "127.0.0.1", () => resolve());
  });
  return { port: (server.address() as net.AddressInfo).port, stop: () => server.close() };
}
