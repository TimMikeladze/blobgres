/** A thread of this process on either runtime: a Web Worker in Bun, worker_threads in Node. */
export interface Thread<In, Out> {
  post(m: In): void;
  terminate(): void;
}

/** Starts the module `name` next to this one. */
export async function startThread<In, Out>(
  name: string,
  on: { message(m: Out): void; error(message: string): void; exit(): void },
): Promise<Thread<In, Out>> {
  // Sources run as they are in Bun; the package has them compiled.
  const url = new URL(`./${name}.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`, import.meta.url);
  if (process.versions.bun) {
    const w = new Worker(url.href);
    w.onmessage = (e: MessageEvent<Out>) => on.message(e.data);
    w.onerror = (e) => on.error(e.message);
    w.addEventListener("close", () => on.exit());
    return { post: (m) => w.postMessage(m), terminate: () => w.terminate() };
  }
  const { Worker: NodeWorker } = await import("node:worker_threads");
  const w = new NodeWorker(url);
  w.on("message", (m: Out) => on.message(m));
  w.on("error", (e) => on.error(e instanceof Error ? e.message : String(e)));
  w.on("exit", () => on.exit());
  return { post: (m) => w.postMessage(m), terminate: () => void w.terminate() };
}

/** Inside such a thread: receive from, and answer, the one that started it. */
export async function threadPort<In, Out>(receive: (m: In) => void): Promise<(m: Out) => void> {
  if (process.versions.bun) {
    const self = globalThis as unknown as { postMessage(m: Out): void; onmessage: ((e: MessageEvent<In>) => void) | null };
    self.onmessage = (e) => receive(e.data);
    return (m) => self.postMessage(m);
  }
  const { parentPort } = await import("node:worker_threads");
  parentPort!.on("message", receive);
  return (m) => parentPort!.postMessage(m);
}
