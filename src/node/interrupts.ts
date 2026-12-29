import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { patchInterrupts } from "../wasm/patch-interrupts";

let compiled: Promise<WebAssembly.Module> | undefined;
/** The patched PGlite module, compiled once per process (threads get it from the main one). */
export function interruptibleWasm(): Promise<WebAssembly.Module> {
  return (compiled ??= (async () => {
    const pglite = dirname(createRequire(import.meta.url).resolve("@electric-sql/pglite"));
    return WebAssembly.compile(patchInterrupts(readFileSync(join(pglite, "pglite.wasm"))));
  })());
}
