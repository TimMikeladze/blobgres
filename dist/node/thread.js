import { SessionLostError } from "../engine/tenant-engine.js";
import { cancelBuffer, clearCancel, interruptAll, requestCancel } from "../wasm/interrupts.js";
import { interruptibleWasm } from "./interrupts.js";
import { startThread } from "./threads.js";
const LOST = "the database's thread stopped while running this. Request outcome unknown.";
export class ThreadTenant {
    o;
    thread;
    flags;
    state = { booted: false, subscriptions: 0, working: false };
    waiting = new Map();
    streams = new Map();
    sessions = new Map();
    ids = 0;
    gone = false;
    started;
    constructor(o) {
        this.o = o;
        const flags = cancelBuffer();
        this.flags = new Int32Array(flags);
        this.started = this.start(flags);
        this.started.catch((e) => (console.error(`[blobgres ${o.tenant}] could not start`, e), this.lost()));
    }
    async start(flags) {
        const { onLost: _, exists: __, ...init } = this.o;
        const wasm = await interruptibleWasm();
        if (this.gone)
            return;
        const thread = await startThread("tenant-worker", {
            message: (m) => this.receive(m),
            error: (message) => {
                console.error(`[blobgres ${init.tenant}] thread failed`, message);
                this.lost();
            },
            exit: () => this.lost(),
        });
        if (this.gone)
            return thread.terminate();
        this.thread = thread;
        thread.post({ t: "init", init: { ...init, wasm, flags } });
    }
    get booted() {
        return this.state.booted;
    }
    get subscriptions() {
        return this.state.subscriptions;
    }
    get working() {
        return this.state.working;
    }
    lost() {
        if (this.gone)
            return;
        this.kill();
        this.o.onLost();
    }
    async post(m) {
        await this.started;
        if (!this.gone)
            this.thread.post(m);
    }
    ask(m, session) {
        if (this.gone)
            return Promise.reject(new SessionLostError(LOST));
        const id = ++this.ids;
        return new Promise((resolve, reject) => {
            this.waiting.set(id, { resolve, reject, session });
            void this.post(m(id));
        });
    }
    receive(m) {
        switch (m.t) {
            case "state":
                this.state = m.state;
                return;
            case "ok":
            case "fail": {
                const w = this.waiting.get(m.id);
                this.waiting.delete(m.id);
                if (!w)
                    return;
                if (w.session && m.wire) {
                    w.session.status = m.wire.status;
                    w.session.release = m.wire.held ? () => { } : null;
                    w.session.ended ??= m.wire.ended;
                    w.session.idle = m.wire.idle;
                }
                if (m.t === "fail") {
                    return w.reject(m.error.name === "SessionLostError" ? new SessionLostError(m.error.message) : new Error(m.error.message));
                }
                return w.resolve(m.stream === undefined ? m.value : { ok: true, result: this.stream(m.stream) });
            }
            case "chunk": {
                const c = this.streams.get(m.stream);
                if (!c)
                    return;
                if (m.bytes)
                    return c.enqueue(m.bytes);
                this.streams.delete(m.stream);
                return c.close();
            }
            case "notify":
                return this.sessions.get(m.wire)?.notify?.(m.channel, m.payload, m.pid);
            case "terminate":
                return this.sessions.get(m.wire)?.terminate?.(m.message, m.code);
            case "exists":
                void (async () => {
                    // Unknown counts as taken: a fork must not land on an existing database.
                    const value = await Promise.resolve(this.o.exists(m.tenant)).catch(() => true);
                    await this.post({ t: "exists", id: m.id, value });
                })();
        }
    }
    stream(id) {
        return new ReadableStream({
            start: (c) => void this.streams.set(id, c),
            pull: () => this.post({ t: "pull", stream: id }),
            cancel: () => {
                this.streams.delete(id);
                return this.post({ t: "cancel", stream: id });
            },
        }, { highWaterMark: 0 });
    }
    async call(method, args) {
        try {
            return await this.ask((id) => ({ t: "call", id, method, args }));
        }
        catch (e) {
            if (e instanceof SessionLostError)
                return { ok: false, error: { message: LOST, code: "OUTCOME_UNKNOWN" } };
            throw e;
        }
    }
    wire(session) {
        const wire = ++this.ids;
        this.sessions.set(wire, session);
        const ask = (op, args) => this.ask((id) => ({ t: "wire", id, wire, op, args, pid: session.pid }), session);
        return {
            start: (o) => ask("start", [o]),
            cycle: (bytes, o) => ask("cycle", [bytes, o]),
            close: async (statements) => {
                try {
                    if (!this.gone)
                        await ask("close", [statements]);
                }
                finally {
                    this.sessions.delete(wire);
                }
            },
        };
    }
    cancel(pid, on) {
        if (on)
            requestCancel(this.flags, pid);
        else
            clearCancel(this.flags, pid);
    }
    interrupt(on) {
        interruptAll(this.flags, on);
    }
    finish() {
        return this.ask((id) => ({ t: "do", id, op: "finish" }));
    }
    setMemoryBudget(mb) {
        void this.post({ t: "budget", mb });
    }
    async disconnect() {
        await this.ask((id) => ({ t: "do", id, op: "disconnect" }));
    }
    async close() {
        await this.ask((id) => ({ t: "do", id, op: "close" }));
        this.kill();
    }
    halt() {
        this.kill();
    }
    kill() {
        if (this.gone)
            return;
        this.gone = true;
        this.state = { booted: false, subscriptions: 0, working: false };
        this.thread?.terminate();
        for (const w of this.waiting.values())
            w.reject(new SessionLostError(LOST));
        this.waiting.clear();
        for (const s of this.sessions.values())
            s.terminate?.("terminating connection: the database's thread stopped", "57P02");
        this.sessions.clear();
        for (const c of this.streams.values()) {
            try {
                c.error(new Error("the database's thread stopped"));
            }
            catch { }
        }
        this.streams.clear();
    }
}
