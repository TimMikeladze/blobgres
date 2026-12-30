/**
 * Timeouts and cancel requests for SQL that is running. Postgres polls for them through an import
 * (see patch-interrupts.ts), and this is the other side of it: due timers go to Postgres's own
 * timeout handler, so statement_timeout, transaction_timeout and friends work as documented, and
 * cancel requests arrive through shared memory, because the thread that runs the query can't
 * receive anything meanwhile. A Worker has no second thread: there the query itself is suspended
 * every few milliseconds (suspend.ts).
 */
/** Slots for connections whose query is to be cancelled; slot 0 cancels whatever runs. */
const SLOTS = 64;
export const cancelBuffer = () => new SharedArrayBuffer(4 * SLOTS);
/** Cancel flags for a host without threads (Workers have no SharedArrayBuffer). */
export const localFlags = () => new Int32Array(SLOTS);
/** Ask for the running (or queued) query of connection `pid` to be cancelled. */
export function requestCancel(flags, pid) {
    for (let i = 1; i < SLOTS; i++)
        if (Atomics.load(flags, i) === pid)
            return;
    for (let i = 1; i < SLOTS; i++)
        if (Atomics.compareExchange(flags, i, 0, pid) === 0)
            return;
}
/** The connection has nothing running any more: a late request must not hit its next query. */
export function clearCancel(flags, pid) {
    for (let i = 1; i < SLOTS; i++)
        Atomics.compareExchange(flags, i, pid, 0);
}
export const interruptAll = (flags, on) => void Atomics.store(flags, 0, on ? 1 : 0);
export class Interrupts {
    flags;
    suspension;
    /** Connection whose SQL runs now (0: HTTP), or null when nothing may be interrupted. */
    running = null;
    /** Forget a cancellation that came as the statement finished: the next one isn't meant. */
    settled;
    constructor(flags, 
    /** Suspends running queries: the host's thread is the only one. */
    suspension) {
        this.flags = flags;
        this.suspension = suspension;
    }
    begin(pid) {
        this.running = pid;
    }
    end() {
        this.running = null;
        this.settled?.();
    }
    takeCancel() {
        if (Atomics.load(this.flags, 0))
            return true;
        const pid = this.running;
        if (!pid)
            return false;
        for (let i = 1; i < SLOTS; i++)
            if (Atomics.compareExchange(this.flags, i, pid, 0) === pid)
                return true;
        return false;
    }
    /** Hook the PGlite instance that boots on `fs`. It must be given interruptibleWasm(). */
    attach(fs, module) {
        const init = fs.init.bind(fs);
        fs.init = async (pg, opts) => {
            const r = await init(pg, opts);
            r.emscriptenOpts.instantiateWasm = (imports, done) => {
                void this.instantiate(module, imports).then((i) => done(i, module));
                return {};
            };
            const hook = this.suspension?.preRun;
            if (hook)
                r.emscriptenOpts.preRun = [...(r.emscriptenOpts.preRun ?? []), hook];
            return r;
        };
    }
    async instantiate(module, imports) {
        if (this.suspension) {
            const instance = await this.suspension.instantiate(module, this.hook(imports), imports.env);
            this.hooked(instance);
            return instance;
        }
        const instance = await WebAssembly.instantiate(module, this.hook(imports));
        this.hooked(instance);
        return instance;
    }
    hooked = () => { };
    hook(imports) {
        const env = imports.env;
        const wasi = imports.wasi_snapshot_preview1;
        const clock = wasi.clock_time_get;
        const memory = env.memory;
        const timers = new Map();
        let ex;
        let pending = 0;
        let cancel = 0;
        /** Inside Postgres's timer handler. */
        let busy = false;
        let clockReads = 0;
        let ints = new Int32Array(memory.buffer);
        const mem = () => (ints.buffer === memory.buffer ? ints : (ints = new Int32Array(memory.buffer)));
        const due = (now) => {
            for (const at of timers.values())
                if (at <= now)
                    return true;
            return false;
        };
        const poll = () => {
            if (busy)
                clockReads++;
            if (!ex || busy)
                return Date.now();
            if (this.running !== null) {
                const now = Date.now();
                for (const [which, at] of [...timers]) {
                    if (at > now)
                        continue;
                    timers.delete(which);
                    mem()[pending] = 0;
                    clockReads = 0;
                    busy = true;
                    if (this.suspension)
                        this.suspension.hold = true;
                    try {
                        ex._emscripten_timeout(which, performance.now());
                    }
                    finally {
                        busy = false;
                        if (this.suspension)
                            this.suspension.hold = false;
                    }
                    // Postgres reads the clock once, and once more for every timeout it finds expired. None:
                    // the timer was left over from an earlier statement, and has been set again.
                    if (clockReads === 0)
                        timers.set(which, at); // it has its alarm off just now: ask again
                    if (clockReads < 2)
                        continue;
                    // The handlers of statement_timeout and lock_timeout signal their own process, which
                    // does nothing in this build; the others set a flag of their own and InterruptPending.
                    if (!mem()[pending])
                        mem()[cancel] = 1;
                }
                if (this.takeCancel())
                    mem()[cancel] = 1;
            }
            // Keep Postgres polling.
            mem()[pending] = 1;
            return Date.now();
        };
        let ticks = 0;
        this.hooked = (instance) => {
            ex = instance.exports;
            pending = ex.InterruptPending.value >> 2;
            cancel = ex.QueryCancelPending.value >> 2;
            this.settled = () => void (mem()[cancel] = 0);
        };
        return {
            ...imports,
            env: {
                ...env,
                emscripten_date_now: poll,
                _setitimer_js: (which, ms) => {
                    // Not early: Postgres looks at its own clock (this one) before it lets a timeout happen. A
                    // microsecond is what it asks for when the time is up already. It asks again after every
                    // error it handles, so a loop of those would push a later time ahead of itself for ever.
                    if (ms)
                        timers.set(which, Date.now() + (ms > 0.001 ? Math.ceil(ms) + 2 : 0));
                    else
                        timers.delete(which);
                    return 0;
                },
            },
            wasi_snapshot_preview1: {
                ...wasi,
                // Sleeping (pg_sleep, waiting for a latch) spins on this clock without polling: deliver what
                // is due here, and jump ahead so the sleep ends and Postgres looks at it.
                clock_time_get: (id, precision, out) => {
                    const rc = clock(id, precision, out);
                    if (this.running !== null && (++ticks & 255) === 0 && !busy && (due(Date.now()) || this.cancelRequested())) {
                        poll();
                        const at = out >>> 3;
                        const view = new BigInt64Array(memory.buffer);
                        view[at] += 3600000000000n;
                    }
                    return rc;
                },
            },
        };
    }
    cancelRequested() {
        if (Atomics.load(this.flags, 0))
            return true;
        const pid = this.running;
        if (pid)
            for (let i = 1; i < SLOTS; i++)
                if (Atomics.load(this.flags, i) === pid)
                    return true;
        return false;
    }
}
