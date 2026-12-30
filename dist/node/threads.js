/** Starts the module `name` next to this one. */
export async function startThread(name, on) {
    // Sources run as they are in Bun; the package has them compiled.
    const url = new URL(`./${name}.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`, import.meta.url);
    if (process.versions.bun) {
        const w = new Worker(url.href);
        w.onmessage = (e) => on.message(e.data);
        w.onerror = (e) => on.error(e.message);
        w.addEventListener("close", () => on.exit());
        return { post: (m) => w.postMessage(m), terminate: () => w.terminate() };
    }
    const { Worker: NodeWorker } = await import("node:worker_threads");
    const w = new NodeWorker(url);
    w.on("message", (m) => on.message(m));
    w.on("error", (e) => on.error(e instanceof Error ? e.message : String(e)));
    w.on("exit", () => on.exit());
    return { post: (m) => w.postMessage(m), terminate: () => void w.terminate() };
}
/** Inside such a thread: receive from, and answer, the one that started it. */
export async function threadPort(receive) {
    if (process.versions.bun) {
        const self = globalThis;
        self.onmessage = (e) => receive(e.data);
        return (m) => self.postMessage(m);
    }
    const { parentPort } = await import("node:worker_threads");
    parentPort.on("message", receive);
    return (m) => parentPort.postMessage(m);
}
