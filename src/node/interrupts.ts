import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { DOStorageFS } from "../fs/do-storage-fs";
import { patchInterrupts } from "./patch-interrupts";

/**
 * Timeouts and cancel requests for SQL that is running. Postgres polls for them through an import
 * (see patch-interrupts.ts), and this is the other side of it: due timers go to Postgres's own
 * timeout handler, so statement_timeout, transaction_timeout and friends work as documented, and
 * cancel requests arrive through shared memory, because the thread that runs the query can't
 * receive anything meanwhile.
 */

/** Slots for connections whose query is to be cancelled; slot 0 cancels whatever runs. */
const SLOTS = 64;
export const cancelBuffer = () => new SharedArrayBuffer(4 * SLOTS);

/** Ask for the running (or queued) query of connection `pid` to be cancelled. */
export function requestCancel(flags: Int32Array, pid: number) {
  for (let i = 1; i < SLOTS; i++) if (Atomics.load(flags, i) === pid) return;
  for (let i = 1; i < SLOTS; i++) if (Atomics.compareExchange(flags, i, 0, pid) === 0) return;
}
/** The connection has nothing running any more: a late request must not hit its next query. */
export function clearCancel(flags: Int32Array, pid: number) {
  for (let i = 1; i < SLOTS; i++) Atomics.compareExchange(flags, i, pid, 0);
}
export const interruptAll = (flags: Int32Array, on: boolean) => void Atomics.store(flags, 0, on ? 1 : 0);

let compiled: Promise<WebAssembly.Module> | undefined;
/** The patched PGlite module, compiled once per process (threads get it from the main one). */
export function interruptibleWasm(): Promise<WebAssembly.Module> {
  return (compiled ??= (async () => {
    const pglite = dirname(createRequire(import.meta.url).resolve("@electric-sql/pglite"));
    return WebAssembly.compile(patchInterrupts(readFileSync(join(pglite, "pglite.wasm"))));
  })());
}

export class Interrupts {
  /** Connection whose SQL runs now (0: HTTP), or null when nothing may be interrupted. */
  private running: number | null = null;
  /** Forget a cancellation that came as the statement finished: the next one isn't meant. */
  private settled?: () => void;
  constructor(private readonly flags: Int32Array) {}

  begin(pid: number) {
    this.running = pid;
  }
  end() {
    this.running = null;
    this.settled?.();
  }

  private takeCancel(): boolean {
    if (Atomics.load(this.flags, 0)) return true;
    const pid = this.running;
    if (!pid) return false;
    for (let i = 1; i < SLOTS; i++) if (Atomics.compareExchange(this.flags, i, pid, 0) === pid) return true;
    return false;
  }

  /** Hook the PGlite instance that boots on `fs`. It must be given interruptibleWasm(). */
  attach(fs: DOStorageFS, module: WebAssembly.Module) {
    const init = fs.init.bind(fs);
    fs.init = async (pg, opts) => {
      const r = await init(pg, opts);
      r.emscriptenOpts.instantiateWasm = (imports: any, done: (i: WebAssembly.Instance, m: WebAssembly.Module) => void) => {
        void this.instantiate(module, imports).then((i) => done(i, module));
        return {};
      };
      return r;
    };
  }

  private async instantiate(module: WebAssembly.Module, imports: any): Promise<WebAssembly.Instance> {
    const env = imports.env;
    const wasi = imports.wasi_snapshot_preview1;
    const clock = wasi.clock_time_get;
    const memory = env.memory as WebAssembly.Memory;
    const timers = new Map<number, number>();
    let ex: any;
    let pending = 0;
    let cancel = 0;
    /** Inside Postgres's timer handler. */
    let busy = false;
    let clockReads = 0;
    let ints = new Int32Array(memory.buffer);
    const mem = () => (ints.buffer === memory.buffer ? ints : (ints = new Int32Array(memory.buffer)));
    const due = (now: number) => {
      for (const at of timers.values()) if (at <= now) return true;
      return false;
    };
    const poll = () => {
      if (busy) clockReads++;
      if (!ex || busy) return Date.now();
      if (this.running !== null) {
        const now = Date.now();
        for (const [which, at] of timers) {
          if (at > now) continue;
          timers.delete(which);
          mem()[pending] = 0;
          clockReads = 0;
          busy = true;
          try {
            ex._emscripten_timeout(which, performance.now());
          } finally {
            busy = false;
          }
          // Postgres reads the clock once, and once more for every timeout it finds expired. None:
          // the timer was left over from an earlier statement, and has been set again.
          if (clockReads < 2) continue;
          // The handlers of statement_timeout and lock_timeout signal their own process, which
          // does nothing in this build; the others set a flag of their own and InterruptPending.
          if (!mem()[pending]) mem()[cancel] = 1;
        }
        if (this.takeCancel()) mem()[cancel] = 1;
      }
      // Keep Postgres polling.
      mem()[pending] = 1;
      return Date.now();
    };
    let ticks = 0;
    const instance = await WebAssembly.instantiate(module, {
      ...imports,
      env: {
        ...env,
        emscripten_date_now: poll,
        _setitimer_js: (which: number, ms: number) => {
          // Not early: Postgres looks at its own clock (this one) before it lets a timeout happen.
          if (ms) timers.set(which, Date.now() + Math.ceil(ms) + 2);
          else timers.delete(which);
          return 0;
        },
      },
      wasi_snapshot_preview1: {
        ...wasi,
        // Sleeping (pg_sleep, waiting for a latch) spins on this clock without polling: deliver what
        // is due here, and jump ahead so the sleep ends and Postgres looks at it.
        clock_time_get: (id: number, precision: bigint, out: number) => {
          const rc = clock(id, precision, out);
          if (this.running !== null && (++ticks & 255) === 0 && !busy && (due(Date.now()) || this.cancelRequested())) {
            poll();
            const at = out >>> 3;
            const view = new BigInt64Array(memory.buffer);
            view[at] += 3_600_000_000_000n;
          }
          return rc;
        },
      },
    });
    ex = instance.exports;
    pending = (ex.InterruptPending as WebAssembly.Global).value >> 2;
    cancel = (ex.QueryCancelPending as WebAssembly.Global).value >> 2;
    this.settled = () => void (mem()[cancel] = 0);
    return instance;
  }

  private cancelRequested(): boolean {
    if (Atomics.load(this.flags, 0)) return true;
    const pid = this.running;
    if (pid) for (let i = 1; i < SLOTS; i++) if (Atomics.load(this.flags, i) === pid) return true;
    return false;
  }
}
