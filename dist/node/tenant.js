import { PGlite } from "@electric-sql/pglite";
import { TenantEngine } from "../engine/tenant-engine.js";
import { DEFAULT_POSTGRESQL_CONF } from "../config.js";
import { Interrupts, cancelBuffer, clearCancel, interruptAll, requestCancel } from "../wasm/interrupts.js";
import { interruptibleWasm } from "./interrupts.js";
import { sqliteStorage } from "./sqlite-storage.js";
import { pickExtensions } from "./extensions.js";
export const ENGINE_METHODS = [
    "query", "exec", "transaction", "listen", "live", "status", "replicate", "evict", "collectGarbage", "resetFromRemote", "destroy", "fork", "history", "create",
];
/** A TenantEngine on a local SQLite file, with the timers and the gate it needs from its host. */
export class LocalTenant {
    o;
    engine;
    storage;
    /** Set while an exclusive section runs: new calls wait for it (blockConcurrencyWhile). */
    gate = null;
    timer = null;
    due = 0;
    ticks = 0;
    closed = false;
    budget;
    flags;
    constructor(o) {
        this.o = o;
        const { tenant, env } = o;
        this.budget = o.memoryBudgetMB;
        this.flags = o.flags ?? new Int32Array(cancelBuffer());
        const interrupts = new Interrupts(this.flags);
        const storage = (this.storage = sqliteStorage(o.path));
        this.engine = new TenantEngine({
            storage,
            store: o.store,
            journalStore: o.journalStore,
            interrupts,
            exists: o.exists,
            exclusive: async (fn) => {
                while (this.gate)
                    await this.gate;
                const p = fn();
                this.gate = p.then(() => { }, () => { });
                try {
                    return await p;
                }
                finally {
                    this.gate = null;
                }
            },
            schedule: (ms) => {
                if (this.closed)
                    return;
                const due = Date.now() + ms;
                if (this.timer && this.due <= due)
                    return;
                if (this.timer)
                    clearTimeout(this.timer);
                this.due = due;
                this.timer = setTimeout(() => {
                    this.timer = null;
                    void this.tick();
                }, ms);
                o.onState?.();
            },
            wipe: async () => {
                this.clearTimer();
                storage.dropAll();
            },
            createPg: async (fs, extra) => {
                const wasm = o.wasm ?? (await interruptibleWasm());
                interrupts.attach(fs, wasm);
                return PGlite.create({
                    fs,
                    pgliteWasmModule: wasm,
                    postgresqlconf: [...DEFAULT_POSTGRESQL_CONF, ...extra],
                    extensions: pickExtensions(env.BLOBGRES_EXTENSIONS),
                });
            },
            template: o.template,
            memoryBudgetMB: () => this.budget,
        }, env);
    }
    get booted() {
        return this.engine.booted;
    }
    get subscriptions() {
        return this.engine.subscriptions;
    }
    get working() {
        return this.ticks > 0 || !!this.gate;
    }
    clearTimer() {
        if (this.timer)
            clearTimeout(this.timer);
        this.timer = null;
    }
    async tick() {
        this.ticks++;
        this.o.onState?.();
        try {
            while (this.gate)
                await this.gate;
            await this.engine.tick();
        }
        catch (e) {
            console.error(`[blobgres ${this.o.tenant}] tick failed`, e);
        }
        finally {
            this.ticks--;
            this.o.onState?.();
        }
    }
    async enter(fn) {
        while (this.gate)
            await this.gate;
        try {
            return await fn();
        }
        finally {
            this.o.onState?.();
        }
    }
    call(method, args) {
        // Only reads, so it answers while the gate is held (a restore, an eviction).
        if (method === "exists")
            return Promise.resolve(this.engine.exists());
        return this.enter(() => this.engine[method](...args));
    }
    /**
     * Cycles wait behind exclusive sections like calls do, except while the connection holds the
     * session (inside its own transaction).
     */
    wire(session) {
        const { tenant } = this.o;
        const enter = (fn) => (session.release ? fn() : this.enter(fn));
        return {
            start: (o) => enter(() => this.engine.wireStart(tenant, session, o)),
            cycle: (bytes, o) => enter(() => this.engine.wire(tenant, session, bytes, o)),
            close: (statements) => enter(() => this.engine.wireClose(tenant, session, statements)),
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
    async finish() {
        if (this.engine.shipping && this.engine.replicationRetryAt <= Date.now()) {
            this.clearTimer();
            await this.tick();
            return this.engine.shipping;
        }
        await this.engine.autovacuum({ closing: true });
        return false;
    }
    setMemoryBudget(mb) {
        if (mb === this.budget)
            return;
        this.budget = mb;
        this.engine.refitCache();
    }
    async disconnect() {
        this.engine.disconnect();
    }
    async close() {
        this.closed = true;
        try {
            await this.engine.close();
        }
        catch (e) {
            this.closed = false;
            throw e;
        }
        // Closing checkpoints, which may have scheduled a ship.
        this.kill();
    }
    halt() {
        this.closed = true;
        this.clearTimer();
    }
    kill() {
        this.halt();
        this.storage.db.close();
    }
}
