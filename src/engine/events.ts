import { toJson } from "../server/encoding";

/** Server-sent events over a byte stream (byte streams can cross Durable Object RPC). */

const enc = new TextEncoder();
/**
 * Proxies drop quiet connections (ALB after 60s). Workers only notice a client that went away when
 * they next write to its stream, so this also bounds how long a dead subscription lingers there.
 */
const PING_MS = 10_000;
/** A subscriber this far behind is cut off instead of buffering without bound. */
const MAX_QUEUED_BYTES = 16 * 2 ** 20;

export interface EventSink {
  send(event: string, data: unknown): void;
  /** End the stream; with an error, send it as an `error` event first. */
  close(error?: { message: string; code?: string }): void;
  readonly closed: boolean;
}

/** A stream and its sink. `onClose` runs once, whether the reader cancelled or the sink closed. */
export function eventStream(onClose: () => void): { stream: ReadableStream<Uint8Array>; sink: EventSink } {
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  let closed = false;
  let ping: ReturnType<typeof setInterval> | undefined;
  const finish = () => {
    if (closed) return false;
    closed = true;
    clearInterval(ping);
    onClose();
    return true;
  };
  const write = (s: string) => {
    if (closed) return;
    if ((ctrl.desiredSize ?? 0) < -MAX_QUEUED_BYTES) return sink.close({ message: "subscriber too slow: events dropped" });
    ctrl.enqueue(enc.encode(s));
  };
  const sink: EventSink = {
    send: (event, data) => write(`event: ${event}\ndata: ${toJson(data)}\n\n`),
    close: (error) => {
      if (closed) return;
      if (error) ctrl.enqueue(enc.encode(`event: error\ndata: ${JSON.stringify(error)}\n\n`));
      if (finish()) ctrl.close();
    },
    get closed() {
      return closed;
    },
  };
  const stream = new ReadableStream<Uint8Array>(
    {
      start(c) {
        ctrl = c;
        ping = setInterval(() => write(": ping\n\n"), PING_MS);
      },
      cancel() {
        finish();
      },
    },
    { highWaterMark: 0, size: (c) => c?.byteLength ?? 0 },
  );
  return { stream, sink };
}

export const EVENT_STREAM_HEADERS = {
  "content-type": "text/event-stream",
  "cache-control": "no-cache",
  "x-accel-buffering": "no",
};
