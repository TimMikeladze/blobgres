/**
 * Suspends a running query every few milliseconds (WebAssembly JSPI), for a host that has one thread
 * only: a Durable Object. While the query is suspended cancel requests arrive, the clock may move on
 * and other requests that don't need Postgres are answered. Postgres itself notices nothing: it
 * stops inside an interrupt check, and nobody else enters it, because the engine still holds the
 * session. What is on disk at that point is what a crash would leave, which backups can take: WAL
 * is written before the pages it covers.
 */
/** Aim for this long between two suspensions. Each one costs about a millisecond. */
const SLICE_MS = 40;
/** Interrupt polls (1021 CHECK_FOR_INTERRUPTS each) before the first one: short queries see none. */
const FIRST_SLICE = 4;
/**
 * And at most this many between two. Cloudflare's clock leaves out the time spent computing, so a
 * slice there looks like no time at all, and one sized by the clock alone would grow to seconds.
 */
const MAX_SLICE = 256;
const SLEEP_READS = 4096;
/** Exit status PGlite's Postgres leaves its main loop with after an error. */
const POSTGRES_MAIN_LONGJMP = 100;
const EMPTY = new Uint8Array(0);
const W = WebAssembly;
export class Suspension {
    trampolines;
    /** trampolines.ts, compiled. */
    constructor(trampolines) {
        this.trampolines = trampolines;
    }
    /** Postgres was entered in a way that lets it be suspended. */
    active = false;
    enter;
    /** PGlite's own socket callbacks, read and write, as function table indexes. */
    callbacks;
    /** Set while Postgres's timer handler runs, which JavaScript called. */
    hold = false;
    table;
    polls = 0;
    limit = FIRST_SLICE;
    left = FIRST_SLICE;
    reads = 0;
    pollsAtRead = 0;
    wait = 0;
    since = 0;
    static supported() {
        return typeof W.promising === "function" && typeof W.Suspending === "function" && !!W.JSTag;
    }
    /**
     * Instantiate `module` (patched with importTable) so that no JavaScript frames get on its stack.
     * `shared` is where emscripten looks up the imports of extensions it loads later.
     */
    async instantiate(module, imports, shared) {
        const { env, wasi_snapshot_preview1: wasi } = imports;
        let ex;
        let Longjmp;
        try {
            env._emscripten_throw_longjmp();
        }
        catch (e) {
            Longjmp = e.constructor;
        }
        const js = {
            tag: W.JSTag,
            save: () => ex.emscripten_stack_get_current(),
            // As emscripten's own invoke_*: a longjmp ends here, anything else goes on up.
            caught: (e, sp) => {
                ex._emscripten_stack_restore(sp);
                if (!(e instanceof Longjmp))
                    throw e;
                ex.setThrew(1, 0);
            },
            poll: env.emscripten_date_now,
            slice: () => {
                this.polls++;
                if (!this.active || this.hold || --this.left > 0)
                    return 0;
                this.wait = 0;
                return 1;
            },
            clock: wasi.clock_time_get,
            // pg_sleep and other waits read the clock over and over, and do nothing else.
            sleeping: () => {
                if (!this.active || this.hold || ++this.reads < SLEEP_READS)
                    return 0;
                const asleep = this.polls === this.pollsAtRead;
                this.reads = 0;
                this.pollsAtRead = this.polls;
                this.wait = 10;
                return asleep ? 1 : 0;
            },
            suspend: new W.Suspending(() => this.pause()),
        };
        const t = await WebAssembly.instantiate(this.trampolines, { js });
        for (const [name, f] of Object.entries(t.exports)) {
            if (name === "clock_time_get")
                wasi[name] = f;
            else
                env[name] = f;
            if (name.startsWith("invoke_"))
                shared[name] = f;
        }
        this.table = t.exports.__indirect_function_table;
        const instance = await WebAssembly.instantiate(module, imports);
        ex = instance.exports;
        this.enter = W.promising(ex.PostgresMainLoopOnce);
        return instance;
    }
    /** Runs before PGlite's module does: see which callbacks PGlite registers. */
    preRun = (mod) => {
        const start = mod.onRuntimeInitialized;
        mod.onRuntimeInitialized = () => {
            const set = mod._pgl_set_rw_cbs;
            mod._pgl_set_rw_cbs = (read, write) => {
                this.callbacks = [read, write];
                set(read, write);
            };
            try {
                start();
            }
            finally {
                mod._pgl_set_rw_cbs = set;
            }
        };
    };
    /**
     * Make `pg` enter Postgres through `enter`. PGlite's execProtocolRawSync does the same as run()
     * below in one go; here it only gets the output, piece by piece, to hand it on as it always does.
     */
    attach(pg) {
        const mod = pg.mod;
        const enter = this.enter;
        const sync = pg.execProtocolRawSync.bind(pg);
        let input = EMPTY;
        let at = 0;
        let output = [];
        const deliver = (bytes) => {
            const own = { heap: mod.HEAPU8, left: mod._pq_buffer_remaining_data, loop: mod._PostgresMainLoopOnce, ready: mod._PostgresSendReadyForQueryIfNecessary, flush: mod._pgl_pq_flush };
            let more = 1;
            // PGlite's callback reads what Postgres wrote from the heap: show it the piece instead.
            mod.HEAPU8 = bytes;
            mod._pq_buffer_remaining_data = () => more;
            mod._PostgresMainLoopOnce = () => void ((more = 0), put(0, bytes.length));
            mod._PostgresSendReadyForQueryIfNecessary = mod._pgl_pq_flush = () => { };
            try {
                const rest = sync(EMPTY);
                if (rest.length)
                    output.push(rest);
            }
            finally {
                mod.HEAPU8 = own.heap;
                mod._pq_buffer_remaining_data = own.left;
                mod._PostgresMainLoopOnce = own.loop;
                mod._PostgresSendReadyForQueryIfNecessary = own.ready;
                mod._pgl_pq_flush = own.flush;
            }
        };
        const [read, write] = this.callbacks;
        const put = this.table.get(write);
        const myRead = mod.addFunction((ptr, max) => {
            const n = Math.min(input.length - at, max);
            mod.HEAPU8.set(input.subarray(at, at + n), ptr);
            at += n;
            return n;
        }, "ipi");
        const myWrite = mod.addFunction((ptr, n) => (deliver(mod.HEAPU8.slice(ptr, ptr + n)), n), "ipi");
        const run = async (message) => {
            input = message;
            at = 0;
            output = [];
            this.limit = this.left = FIRST_SLICE;
            this.since = Date.now();
            mod._pgl_set_rw_cbs(myRead, myWrite);
            try {
                while (at < message.length || mod._pq_buffer_remaining_data() > 0) {
                    const sp = mod.stackSave();
                    this.active = true;
                    try {
                        await enter();
                    }
                    catch (e) {
                        this.active = false;
                        mod.stackRestore(sp);
                        if (e?.status === POSTGRES_MAIN_LONGJMP)
                            mod._PostgresMainLongJmp();
                    }
                    finally {
                        this.active = false;
                    }
                }
            }
            finally {
                try {
                    mod._PostgresSendReadyForQueryIfNecessary();
                    mod._pgl_pq_flush();
                }
                finally {
                    mod._pgl_set_rw_cbs(read, write);
                }
            }
            return concat(output);
        };
        pg.execProtocolRaw = (async (message, { syncToFs = true } = {}) => {
            // Startup packets, and Terminate, which PGlite ignores.
            const data = message[0] === 0 || message[0] === 0x58 ? sync(message) : await run(message);
            if (syncToFs)
                await pg.syncToFs();
            return data;
        });
    }
    async pause() {
        // A timer, unlike a resolved promise, lets events in.
        await new Promise((r) => setTimeout(r, this.wait));
        if (!this.wait) {
            const ms = Date.now() - this.since;
            this.limit = Math.min(MAX_SLICE, Math.max(1, Math.round(this.limit * Math.min(4, Math.max(0.25, SLICE_MS / Math.max(1, ms))))));
        }
        this.left = this.limit;
        this.since = Date.now();
    }
}
function concat(parts) {
    if (parts.length === 1)
        return parts[0];
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts)
        (out.set(p, o), (o += p.length));
    return out;
}
