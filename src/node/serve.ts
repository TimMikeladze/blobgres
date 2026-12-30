import http from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";

/** What a host's WebSocket handlers use of a connection. Bun's own sockets have this shape. */
export interface ServerSocket<T> {
  data: T;
  sendBinary(b: Uint8Array): number;
  close(code?: number, reason?: string): void;
  ping(): void;
}
export interface Upgrader<T> {
  upgrade(req: Request, o: { data: T }): boolean;
}
export interface ServeOptions<T> {
  port: number;
  hostname?: string;
  fetch(req: Request, server: Upgrader<T>): Response | Promise<Response> | undefined;
  websocket: {
    open(ws: ServerSocket<T>): void;
    message(ws: ServerSocket<T>, m: string | Buffer): void;
    close(ws: ServerSocket<T>): void;
  };
}
export interface Serving {
  port: number;
  /** Take no new connections. Resolves when replies under way have been sent. */
  stop(): Promise<void>;
}

/** An HTTP and WebSocket server on either runtime: Bun.serve in Bun, node:http and ws in Node. */
export async function serve<T>(o: ServeOptions<T>): Promise<Serving> {
  if (process.versions.bun) {
    const server = Bun.serve({ idleTimeout: 255, ...o } as unknown as Parameters<typeof Bun.serve>[0]);
    return { port: server.port!, stop: () => server.stop() };
  }
  return serveNode(o);
}

/** Bun's limits: the largest message, and how much may wait for a slow reader. */
const WS_LIMIT = 16 * 2 ** 20;

/** Throws for what isn't a request (a malformed Host or target). */
function toRequest(req: http.IncomingMessage, signal?: AbortSignal): Request {
  const headers = new Headers();
  for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
  const bodyless = req.method === "GET" || req.method === "HEAD";
  return new Request(new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`), {
    method: req.method,
    headers,
    signal,
    ...(bodyless ? {} : { body: Readable.toWeb(req) as unknown as ReadableStream, duplex: "half" }),
  } as RequestInit);
}

async function reply(res: http.ServerResponse, r: Response) {
  res.writeHead(r.status, [...r.headers].flat());
  if (!r.body) return void res.end();
  if (res.destroyed) return void r.body.cancel().catch(() => {});
  res.flushHeaders(); // a stream's first event may be a long way off
  const reader = r.body.getReader();
  // The client went away: end the listen or live query behind this stream.
  let gone = false;
  res.once("close", () => {
    gone = true;
    if (!res.writableFinished) reader.cancel().catch(() => {});
  });
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done || gone) break;
      if (!res.write(value)) {
        await new Promise<void>((resolve) => {
          const go = () => (res.off("drain", go), res.off("close", go), resolve());
          res.once("drain", go).once("close", go);
        });
      }
    }
    res.end();
  } catch {
    res.destroy(); // cut short, so the client doesn't take it for a complete reply
  }
}

async function serveNode<T>(o: ServeOptions<T>): Promise<Serving> {
  const { WebSocketServer } = await import("ws");
  const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: WS_LIMIT });
  const server = http.createServer({ keepAliveTimeout: 65_000 }, async (req, res) => {
    const gone = new AbortController();
    res.on("error", () => {}).once("close", () => gone.abort());
    let request: Request;
    try {
      request = toRequest(req, gone.signal);
    } catch {
      return void res.writeHead(400).end();
    }
    try {
      const r = await o.fetch(request, { upgrade: () => false });
      await reply(res, r ?? new Response("upgrade required", { status: 426 }));
    } catch (e) {
      console.error("[blobgres] request failed", e);
      if (res.headersSent) res.destroy();
      else res.writeHead(500).end();
    }
  });
  server.on("upgrade", async (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    let taken = false;
    const upgrade = (_: Request, { data }: { data: T }) => {
      if (req.headers.upgrade?.toLowerCase() !== "websocket") return false;
      taken = true;
      sockets.handleUpgrade(req, socket, head, (ws) => {
        const s: ServerSocket<T> = {
          data,
          // 0 means dropped, as in Bun.
          sendBinary: (b) => (ws.readyState === ws.OPEN && ws.bufferedAmount <= WS_LIMIT ? (ws.send(b), b.length || 1) : 0),
          close: (code, reason) => ws.close(code, reason),
          ping: () => ws.ping(),
        };
        ws.on("message", (m: Buffer, binary) => o.websocket.message(s, binary ? m : m.toString()));
        ws.on("close", () => o.websocket.close(s));
        ws.on("error", () => ws.terminate());
        o.websocket.open(s);
      });
      return true;
    };
    let status = 400;
    try {
      status = (await o.fetch(toRequest(req), { upgrade }))?.status ?? 400;
    } catch {}
    if (!taken) socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.port, o.hostname, () => (server.off("error", reject), resolve()));
  });
  return {
    port: (server.address() as AddressInfo).port,
    stop: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections();
      }),
  };
}
