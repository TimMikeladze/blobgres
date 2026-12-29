import { InvalidSqlRequest, KeyConflict, replayable, validateSql } from "../server/sql.js";
import { reviveFloats, toJson } from "../server/encoding.js";
import { SessionSettings, idleTimeouts, touchesSettings } from "./session.js";
import { dueTables } from "./vacuum.js";
export { COPY_FROM_STDIN_MESSAGE, copiesFromStdin, replayable, sqlKeywords } from "../server/sql.js";
import { installTemplate } from "../fs/template.js";
import { DOStorageFS } from "../fs/do-storage-fs.js";
import { createZstdCodec } from "../fs/codec.js";
import { Fetcher } from "../tiering/fetcher.js";
import { Journal, UnknownCommit } from "../journal/journal.js";
import { Replicator, FencedError, ForkError, forkDatabase, livePins, readHistory } from "../replication/replicator.js";
import { BASE_SERIALIZERS, DRIVER_PARSERS, TOUCHES_EXTENSIONS, hasArrayParam, vectorSerializers } from "../server/parsers.js";
import { lastCommandTag, listenOps, messagesSql, quoteIdent, stripNotifications, validChannel } from "./notify.js";
import { eventStream } from "./events.js";
const MB = 2 ** 20;
const SYNC = Uint8Array.of(0x53, 0, 0, 0, 4);
async function batchDigest(statements, rowMode) {
    const input = JSON.stringify([rowMode, statements.map(s => [s.sql, s.params ?? []])]);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}
/** Postgres restarted under a pgwire connection: its session (prepared statements, settings) is gone. */
export class SessionLostError extends Error {
}
class LimitReached extends Error {
    code = "53300";
}
/** No database of this name, and requests don't create one. */
export class UnknownDatabase extends Error {
    code = "3D000";
    constructor(tenant) {
        super(`database "${tenant}" does not exist; create it with POST /v1/tenants/${tenant}/create`);
    }
}
async function digestOf(r) {
    const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(toJson({ fields: r.fields, rows: r.rows })));
    return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}
class SessionBusy extends Error {
    code = "53300";
    constructor(message = "tenant reserved by an exclusive pgwire connection") { super(message); }
}
/** A simple Query protocol message. */
export function simpleQuery(sql) {
    const body = new TextEncoder().encode(sql + "\0");
    const out = new Uint8Array(5 + body.length);
    out[0] = 0x51;
    new DataView(out.buffer).setUint32(1, 4 + body.length);
    out.set(body, 5);
    return out;
}
/** Protocol names can be longer than the 63 bytes accepted by SQL DEALLOCATE. */
function closeStatement(name) {
    const body = new TextEncoder().encode("S" + name + "\0");
    const bytes = new Uint8Array(5 + body.length + SYNC.length);
    bytes[0] = 0x43;
    new DataView(bytes.buffer).setUint32(1, body.length + 4);
    bytes.set(body, 5);
    bytes.set(SYNC, 5 + body.length);
    return bytes;
}
/** Execute of a portal that doesn't exist, then Sync. */
const CLOSE_CYCLE = (() => {
    const portal = new TextEncoder().encode("__blobgres_close\0");
    const out = new Uint8Array(1 + 4 + portal.length + 4 + 5);
    const v = new DataView(out.buffer);
    out[0] = 0x45;
    v.setUint32(1, 4 + portal.length + 4);
    out.set(portal, 5);
    v.setUint32(5 + portal.length, 0);
    out[9 + portal.length] = 0x53;
    v.setUint32(10 + portal.length, 4);
    return out;
})();
/** Whether a run of backend messages has an ErrorResponse. */
function hasError(out) {
    for (let i = 0; i + 5 <= out.length;) {
        if (out[i] === 0x45)
            return true;
        i += 1 + (((out[i + 1] << 24) | (out[i + 2] << 16) | (out[i + 3] << 8) | out[i + 4]) >>> 0);
    }
    return false;
}
/** The FATAL ErrorResponse in a run of backend messages, if there is one, and where it ends. */
function fatalError(out) {
    for (let i = 0; i + 5 <= out.length;) {
        const end = i + 1 + (((out[i + 1] << 24) | (out[i + 2] << 16) | (out[i + 3] << 8) | out[i + 4]) >>> 0);
        if (out[i] === 0x45) {
            const fields = new TextDecoder().decode(out.subarray(i + 5, end)).split("\0");
            if (fields.includes("VFATAL"))
                return { message: fields.find((f) => f[0] === "M")?.slice(1) ?? "terminating connection", end };
        }
        i = end;
    }
}
/** FIFO async lock. */
class Lock {
    tail = Promise.resolve();
    users = 0;
    /** Held, or about to be. */
    get busy() {
        return this.users > 0;
    }
    acquire() {
        let release;
        this.users++;
        const next = new Promise((r) => (release = () => (this.users--, r())));
        const ready = this.tail.then(() => release);
        this.tail = this.tail.then(() => next);
        return ready;
    }
}
/** Status byte of the last ReadyForQuery ('Z') in a run of backend messages, if any. */
export function readyStatus(out) {
    let status;
    for (let i = 0; i + 5 <= out.length;) {
        const len = ((out[i + 1] << 24) | (out[i + 2] << 16) | (out[i + 3] << 8) | out[i + 4]) >>> 0;
        if (out[i] === 0x5a && len === 5 && i + 5 < out.length)
            status = String.fromCharCode(out[i + 5]);
        i += 1 + len;
    }
    return status;
}
export const TENANT_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
export const prefixFor = (env, tenant) => `${(env.BLOBGRES_PREFIX ?? "tenants").replace(/\/+$/, "")}/${tenant}`;
const errorOf = (e) => ({
    message: String(e?.message ?? e),
    // Only Postgres SQLSTATE codes (5 characters); other errors carry numeric or library codes.
    code: e instanceof UnknownCommit ? "OUTCOME_UNKNOWN" : typeof e?.code === "string" && /^[0-9A-Z]{5}$/.test(e.code) ? e.code : undefined,
    detail: e?.detail,
    hint: e?.hint,
    position: e?.position,
    fenced: !(e instanceof UnknownCommit) && (e instanceof FencedError || e?.name === "FencedError") || undefined,
    conflict: e instanceof SessionBusy || e instanceof LimitReached || e instanceof KeyConflict || ((e instanceof ForkError || e?.name === "ForkError") && e.status !== 400) || undefined,
    missing: e instanceof UnknownDatabase || undefined,
    invalid: e instanceof InvalidSqlRequest || ((e instanceof ForkError || e?.name === "ForkError") && e.status === 400) || undefined,
});
/** LISTEN over HTTP would change the shared session's listens behind the engine's back. */
function refuseListen(sql) {
    if (listenOps(sql).length) {
        throw new InvalidSqlRequest("LISTEN and UNLISTEN need a pgwire connection or POST /v1/tenants/:id/listen");
    }
}
const toResult = (r) => ({
    rows: r.rows,
    fields: r.fields.map((f) => ({ name: f.name, dataTypeID: f.dataTypeID })),
    affectedRows: r.affectedRows ?? 0,
});
/** PGlite reports affectedRows of several statements as a running total. */
const toResults = (rs) => rs.map((r, i) => ({ ...toResult(r), affectedRows: (r.affectedRows ?? 0) - (i ? (rs[i - 1].affectedRows ?? 0) : 0) }));
const AUTO_CONF = "/postgresql.auto.conf";
/** Files of the `postgres` database (its OID is fixed), the only one connections use. */
const DATABASE_DIR = "/base/5/";
/** Settings reported to clients at startup (libpq's ParameterStatus). */
const REPORTED = [
    "server_version", "server_encoding", "client_encoding", "application_name", "DateStyle", "IntervalStyle", "TimeZone",
    "integer_datetimes", "standard_conforming_strings", "is_superuser", "session_authorization", "default_transaction_read_only", "search_path",
];
/**
 * One Postgres database (one tenant). PGDATA lives in local SQLite storage; changes replicate to
 * object storage in the background, and with a journal every commit is durable there first.
 */
export class TenantEngine {
    host;
    env;
    constructor(host, env) {
        this.host = host;
        this.env = env;
    }
    fs;
    rep = null;
    pg;
    /** pgvector parameter serializers, read on the first array parameter. null: read again. */
    serializers = null;
    /** Bumped when extensions may have changed: a read that started earlier is not cached. */
    serializersGen = 0;
    storageReady;
    pgReady;
    /** When the next tick is due (0: none scheduled), and what for. */
    wakeAt = 0;
    shipDue = 0;
    vacuumDue = 0;
    retryAfter = 0;
    /** Creating a database on request: an unknown one is not an error. */
    creating = false;
    /** A destroy or reset is replacing the database. */
    replacing = null;
    get booted() { return !!this.pg; }
    /** Changes are waiting to be shipped (a host about to close the database ships them first). */
    get shipping() { return this.shipDue > 0; }
    get replicationRetryAt() { return this.retryAfter; }
    bootMs = 0;
    fencedReason = null;
    tier = null;
    journal = null;
    /** Journal records taken but not yet appended (an append failed): sent before anything new. */
    jBacklog = [];
    jBusy = null;
    jAgain = null;
    /** Postgres operations in flight: eviction waits until none are. */
    active = 0;
    /** One Postgres session: HTTP requests and pgwire cycles take turns; an open wire transaction keeps it. */
    lock = new Lock();
    maintenance = new Lock();
    lastSizeCheck = 0;
    evictions = 0;
    evictedBytes = 0;
    /** Listening pgwire connections and HTTP streams. The session listens to their union. */
    subscribers = new Set();
    /** HTTP streams (listen and live), ended when the tenant is destroyed. */
    sinks = new Set();
    /** Notifications from the running operation, delivered once its commit is durable. */
    notes = [];
    /** Notifications of commits whose journal append failed: delivered if a later one succeeds. */
    held = [];
    /** Open pgwire connections. */
    wires = new Set();
    settings = new SessionSettings();
    /** HTTP requests share their settings; the engine's own work runs with none. */
    http = {};
    system = {};
    /** What ended the session of the current Postgres instance. */
    fatal;
    /** Dead-row counts from before this Postgres instance started. */
    carried = null;
    vacuumRetry = new Map();
    vacuumChecked = 0;
    /** Pid of the connection whose operation is running (0: HTTP). */
    sender = 0;
    lives = new Set();
    /** Live queries running for the first time: they count towards the limit. */
    opening = 0;
    liveTimer = null;
    liveRunning = false;
    liveDirty = false;
    /** Operations that wrote, counted. */
    writes = 0;
    /** Open subscriptions (listening connections, HTTP streams): a host keeps the tenant open for these. */
    get subscriptions() {
        return this.subscribers.size + this.lives.size;
    }
    get tiering() {
        const t = this.env.BLOBGRES_TIERING;
        return t === "on" ? true : t === "off" ? false : undefined;
    }
    get localMaxBytes() {
        return Number(this.env.BLOBGRES_LOCAL_MAX_MB ?? 8192) * MB;
    }
    // ------------------------------------------------------------------ lifecycle
    /**
     * Open local storage, restoring from object storage when this object is empty.
     * Not wrapped in blockConcurrencyWhile (which resets the object after 30s): a multi-GB restore
     * can take longer. Concurrent callers share the same promise instead.
     */
    ensureStorage(tenant) {
        if (!TENANT_RE.test(tenant))
            return Promise.reject(new Error(`invalid tenant id "${tenant}"`));
        this.storageReady ??= this.openStorage(tenant).catch((e) => {
            this.storageReady = undefined;
            throw e;
        });
        return this.storageReady;
    }
    async openStorage(tenant) {
        const storage = this.host.storage;
        const store = this.host.store;
        const prefix = prefixFor(this.env, tenant);
        const mode = this.env.BLOBGRES_JOURNAL;
        if (mode && !store)
            throw new Error("BLOBGRES_JOURNAL needs object storage");
        // Before anything is written here: a mistyped name must not leave a database behind.
        if (this.localIsEmpty() && !this.creating && this.env.BLOBGRES_AUTO_CREATE !== "1" && !(await this.known(prefix))) {
            throw new UnknownDatabase(tenant);
        }
        // Before boot the heap is unknown: assume PGlite's 32MB minimum plus shared_buffers.
        const cacheBytes = this.cacheBudget(32 * MB + this.sharedBuffersMB() * MB);
        let codec;
        if ((this.env.BLOBGRES_COMPRESSION ?? "zstd") === "zstd")
            codec = await createZstdCodec(1, this.host.zstdWasm);
        // With a memory budget the cache shrinks as the heap grows; dirty chunks can't be dropped, so
        // keep their share small.
        const maxDirtyBytes = this.budgetMB() ? Math.min(cacheBytes / 2, 8 * MB) : cacheBytes / 2;
        const fs = new DOStorageFS(storage, { cacheBytes, maxDirtyBytes, codec, onFlush: () => this.scheduleReplication() });
        const bound = fs.getMeta("tenant");
        if (bound && bound !== tenant)
            throw new Error(`this object holds tenant "${bound}", not "${tenant}"`);
        if (!bound)
            fs.putMeta("tenant", tenant);
        const interrupted = !!fs.getMeta("restore_pending");
        if (interrupted && !store)
            throw new Error("restore interrupted: reconnect the object store");
        if (store) {
            const log = (m, x) => console.log(`[blobgres ${tenant}] ${m}`, x ?? "");
            this.journal = mode
                ? new Journal(this.host.journalStore ?? store, { prefix, mode, writerId: crypto.randomUUID(), log })
                : null;
            const rep = (this.rep = new Replicator(fs, store, {
                prefix,
                packBytes: 2 * 2 ** 20,
                tiering: this.tiering,
                journalPosition: this.journal ? () => this.journal.position : undefined,
                log,
            }));
            this.tier = new Fetcher(fs, store);
            let claimed = false;
            if (this.journal) {
                await this.recoverWithJournal(fs, tenant);
            }
            else if (interrupted || (fs.isEmpty() && (await rep.remoteExists()))) {
                await this.restoreFromRemote(fs, tenant);
            }
            else if (fs.isEmpty()) {
                // A new database. Its name is claimed in the bucket before it takes a write, so that a
                // fork can't take the name too; with the bucket unreachable it is not created. If a fork
                // was made just now, this is that fork.
                const head = await rep.claim();
                if (head.base)
                    await this.restoreFromRemote(fs, tenant, true);
                claimed = true;
            }
            try {
                if (!this.journal && !claimed)
                    await rep.open();
            }
            catch (e) {
                if (e instanceof FencedError)
                    this.fencedReason = e.message;
                // Otherwise (bucket briefly unreachable, or not the one this copy was shipped to): keep
                // serving from local storage, which is the primary copy; the next replication step
                // retries the claim and status() shows the error.
                else {
                    console.error(`[blobgres ${tenant}] could not open object storage at startup`, String(e));
                    rep.lastError = String(e?.message ?? e);
                }
            }
        }
        // A first initdb that was interrupted leaves a partial PGDATA that can never boot.
        if (!fs.isEmpty() && !fs.getMeta("pg_ready") && !(this.rep && this.rep.status().lastHi > 0)) {
            console.warn(`[blobgres ${tenant}] discarding partially initialized database`);
            fs.wipe();
            fs.putMeta("tenant", tenant);
        }
        if (fs.isEmpty() && this.host.template && codec && !this.journal) {
            const chunks = await installTemplate(fs, this.host.template);
            console.log(`[blobgres ${tenant}] new database from template`, { chunks });
        }
        this.fs = fs;
        // A process restart loses its timer, while dirty versions and open cuts survive on disk.
        if (this.rep?.pending && !this.rep.fenced && !this.fencedReason)
            this.scheduleReplication();
    }
    /** Does object storage hold this database (its HEAD, or its commit journal)? */
    async known(prefix) {
        const store = this.host.store;
        if (!store)
            return false;
        if (await store.get(`${prefix}/HEAD`))
            return true;
        return !!this.env.BLOBGRES_JOURNAL && !!(await (this.host.journalStore ?? store).get(`${prefix}/j/COMMIT`));
    }
    /**
     * With a commit journal, local storage is only a cache. Keep it if it is exactly where the
     * journal ends (this host wrote the last record: a restart, or a resumed VM). Otherwise rebuild:
     * restore the last snapshot, then replay the journal records it does not cover. Opening the
     * journal seals it, so a previous host can no longer acknowledge writes.
     */
    async recoverWithJournal(fs, tenant) {
        const j = this.journal;
        const rep = this.rep;
        if (!fs.isEmpty()) {
            const raw = fs.getMeta("journal_at");
            const at = raw ? JSON.parse(String(raw)) : { seg: -1, size: 0 };
            if (await this.adoptStore(fs, tenant, at.id))
                return;
            await j.open(0, undefined, true);
            if (at.id && at.id === j.endBeforeSeal.id && j.endBeforeSeal.seg === at.seg && j.endBeforeSeal.size === at.size) {
                try {
                    const shipped = rep.status().lastHi > 0;
                    await rep.open();
                    // HEAD is gone, and the journal's older segments with it: only a new base covers them.
                    if (shipped && !rep.committed?.base)
                        await this.shipAll();
                    this.journaled(fs);
                    return;
                }
                catch (e) {
                    if (!(e instanceof FencedError))
                        throw e;
                    // Another host committed a snapshot meanwhile: rebuild below.
                }
            }
            console.warn(`[blobgres ${tenant}] another host wrote since this local copy: rebuilding it`);
            fs.wipe();
            fs.putMeta("tenant", tenant);
        }
        // Claim HEAD first, so the previous owner can no longer commit snapshots; then restore the
        // snapshot; then read and seal the journal. Records the previous owner appends until the seal
        // are replayed too; after it, its appends fail.
        const head = await rep.claim();
        let hi = 0;
        let from = 0;
        if (head.base) {
            await this.restoreFromRemote(fs, tenant);
            hi = rep.committed.hi;
            from = rep.committed.journal?.from ?? 0;
        }
        let replayed = 0;
        await j.open(from, (batch) => {
            const records = batch.filter((r) => r.ver > hi);
            if (!records.length)
                return;
            fs.applyJournal(records);
            replayed += records.length;
        });
        await rep.verifyClaim();
        if (replayed) {
            fs.putMeta("tenant", tenant);
            fs.putMeta("pg_ready", 1);
        }
        console.log(`[blobgres ${tenant}] recovered`, { snapshot: hi, replayed });
        this.journaled(fs);
    }
    /** Local storage is where the journal ends: record that, and journal every change from here on. */
    journaled(fs) {
        fs.putMeta("journal_at", JSON.stringify(this.journal.end));
        fs.putMeta("journal_store", this.storeId());
        fs.putMeta("adopting", null);
        fs.enableJournal();
    }
    /** Which buckets the journal and snapshots go to, or null when a store can't tell. */
    storeId() {
        const { store, journalStore } = this.host;
        const ids = [store?.id, (journalStore ?? store)?.id];
        return ids.every(Boolean) ? ids.join(" ") : null;
    }
    async shipAll() {
        const rep = this.rep;
        while ((await rep.step({ budgetMs: 25_000 })).more)
            ;
    }
    /**
     * This disk holds a database whose journal is not in the bucket: the host was pointed at another
     * bucket, or journaling was just turned on. Local storage is then the only copy, so keep it: open
     * a journal and ship a complete snapshot before serving. Returns false when the bucket is where
     * this copy came from, or another host has written there: the bucket wins, as usual.
     */
    async adoptStore(fs, tenant, journaledBefore) {
        const j = this.journal;
        const rep = this.rep;
        // Set while adopting, so an interrupted attempt is not mistaken for an outdated copy.
        const resuming = !!fs.getMeta("adopting");
        if (!fs.getMeta("pg_ready"))
            return false;
        if (!resuming) {
            if (await j.exists())
                return false;
            if (journaledBefore) {
                const was = fs.getMeta("journal_store") ?? null;
                const now = this.storeId();
                if (was && was === now)
                    return false; // same bucket: the database was deleted there
                if ((!was || !now) && (await rep.remoteState()) === "none") {
                    throw new Error("the bucket has nothing for this database, but this host's disk has a copy that was journaled elsewhere. " +
                        "Point the host at the previous bucket, or delete the local copy to start over");
                }
            }
            fs.putMeta("adopting", 1);
        }
        let foreign = 0;
        try {
            await rep.open();
            await j.open(0, (batch) => void (foreign += batch.length));
        }
        catch (e) {
            if (!(e instanceof FencedError))
                throw e;
            return false;
        }
        if (foreign)
            return false;
        console.warn(`[blobgres ${tenant}] no journal in this bucket yet: shipping the local copy to it`);
        await this.shipAll();
        this.journaled(fs);
        return true;
    }
    /**
     * Make everything flushed so far durable in the journal (group commit: concurrent callers
     * share appends). Without a journal, local storage is durable and this is a no-op.
     */
    durable(o = {}) {
        if (!this.journal || !this.fs)
            return Promise.resolve();
        // Nothing a client could have been told is committed (no WAL written, no failed append
        // waiting): skip the round trip. Read-only requests usually end here.
        if (!o.force && !this.jBacklog.length && !this.jBusy && !this.fs.journalNeedsAppend)
            return Promise.resolve();
        if (this.jBusy) {
            this.jAgain ??= this.jBusy
                .catch(() => { })
                .then(() => {
                this.jAgain = null;
                return this.durable();
            });
            return this.jAgain;
        }
        const j = this.journal;
        const fs = this.fs;
        const run = async () => {
            try {
                const rec = fs.takeJournal();
                if (rec)
                    this.jBacklog.push(rec);
                while (this.jBacklog.length) {
                    await j.append(this.jBacklog[0]);
                    this.jBacklog.shift();
                    fs.putMeta("journal_at", JSON.stringify(j.end));
                }
            }
            catch (e) {
                if (e instanceof FencedError)
                    this.fencedReason = e.message;
                throw e;
            }
        };
        // Clear only after assigning: run() can finish synchronously (nothing to append), and a
        // `finally` inside it would then run before the assignment and leave jBusy set for good.
        const p = run();
        this.jBusy = p;
        const clear = () => {
            if (this.jBusy === p)
                this.jBusy = null;
        };
        p.then(clear, clear);
        return p;
    }
    /**
     * Restore into this (empty) object. Lazy when every cut in HEAD is indexed: only chunk locations
     * and the file table come down, plus the small non-relation files Postgres needs to boot.
     */
    async restoreFromRemote(fs, tenant, claimed = !!this.journal) {
        // Lazy only applies to indexed chains (written with tiering on); others restore eagerly.
        const lazy = this.tiering !== false && (this.env.BLOBGRES_LAZY_RESTORE ?? "on") !== "off";
        if (!await this.rep.restore({ lazy, claimed }))
            throw new Error("restore interrupted: missing remote base");
        if (lazy && this.tier)
            await this.tier.fetchAll({ filter: (f) => !f.evictable });
        fs.putMeta("tenant", tenant);
        fs.putMeta("pg_ready", 1);
    }
    ensurePg(tenant) {
        this.pgReady ??= (async () => {
            await this.ensureStorage(tenant);
            const t0 = Date.now();
            let setAside = null;
            // Booting can read relation data that is only in object storage (crash recovery after a
            // lazy restore replays WAL into data pages): fetch what it faulted on and boot again.
            for (let attempt = 0;; attempt++) {
                this.fs.takeMisses();
                try {
                    // blockConcurrencyWhile resets the whole object if its callback throws: hand the
                    // error out as a value and throw it here, where the retry can handle it.
                    const r = await this.host.exclusive(() => this.bootPg().then((pg) => ({ pg, error: null }), (error) => ({ pg: null, error })));
                    if (r.error)
                        throw r.error;
                    const pg = r.pg;
                    this.bootMs = Date.now() - t0;
                    this.fitCache(pg);
                    // initdb or crash recovery wrote files: make them durable before serving.
                    if (setAside) {
                        const rejected = new TextDecoder().decode(setAside.conf).split("\n").filter((l) => l && !l.startsWith("#")).join("\n");
                        console.warn(`[blobgres ${tenant}] Postgres does not start with these ALTER SYSTEM settings; started without them:\n${rejected}`);
                        this.fs.putMeta("rejected_settings", rejected);
                    }
                    await this.durable({ force: true });
                    if (!this.fs.getMeta("pg_ready"))
                        this.fs.putMeta("pg_ready", 1);
                    this.dropSerializers();
                    this.settings.forget();
                    this.carried = null;
                    // After a FATAL error PGlite still sends its Sync and ROLLBACK, and reports how those
                    // failed: remember the first one.
                    this.fatal = undefined;
                    const send = pg.execProtocolStream.bind(pg);
                    pg.execProtocolStream = (m, options) => send(m, options).catch((e) => {
                        if (e?.severity === "FATAL")
                            this.fatal ??= e;
                        throw e;
                    });
                    pg.onNotification((channel, payload) => this.notes.push({ channel, payload, pid: this.sender }));
                    // A new instance listens to nothing: take up the subscribers' channels again.
                    await this.reconcileListens(pg, true);
                    this.pg = pg;
                    return pg;
                }
                catch (e) {
                    // Drop our reference to the failed instance so its memory can be reclaimed before the
                    // next attempt (a Durable Object has 128MB in all).
                    this.fs.releaseInstance();
                    const misses = this.fs.takeMisses();
                    if (!misses.length || !this.tier || attempt >= 30) {
                        // ALTER SYSTEM accepts values Postgres can't start with (a missing library, more
                        // memory than there is). Nobody can connect to undo that, so try without.
                        const conf = setAside ? null : this.fs.readSmall(AUTO_CONF);
                        if (conf && new TextDecoder().decode(conf).split("\n").some((l) => l.trim() && !l.trim().startsWith("#"))) {
                            setAside = { conf, error: e };
                            this.fs.writeFile(AUTO_CONF, "# Do not edit this file manually!\n# It will be overwritten by the ALTER SYSTEM command.\n");
                            this.fs.releaseInstance();
                            continue;
                        }
                        if (setAside) {
                            // They were not the cause: put them back.
                            this.fs.writeFile(AUTO_CONF, setAside.conf);
                            this.fs.releaseInstance();
                            e = setAside.error;
                        }
                        console.error(`[blobgres ${tenant}] boot failed`, String(e?.message ?? e), String(e?.cause?.message ?? e?.cause ?? ""));
                        throw e;
                    }
                    // Replay stops at the first unreadable page, so each round finds one fault. Relations
                    // touched by recent WAL are the hot ones: fetch them whole (bounded).
                    for (const m of misses)
                        await this.tier.fetchFile(m.fid, 1024);
                }
            }
        })().catch((e) => {
            this.pgReady = undefined;
            throw e;
        });
        return this.pgReady;
    }
    async bootPg() {
        const extra = (this.env.BLOBGRES_POSTGRESQL_CONF ?? "").split(",").map((s) => s.trim()).filter(Boolean);
        // With a memory budget, a third goes to shared_buffers. Postgres keeps dirty pages there at 8KB
        // granularity; with 8MB, random writes to an index bigger than that (HNSW inserts, foreign-key
        // locks) evict a page per row and each eviction rewrites a 64KB chunk: 1,000 HNSW inserts at
        // 12k vectors went from 60s and 9,600 chunk writes to 4s and 170.
        const sb = this.sharedBuffersMB();
        if (sb)
            extra.unshift(`shared_buffers=${sb}MB`);
        return this.host.createPg(this.fs, extra);
    }
    /**
     * Shut Postgres down and make every commit durable. The next call boots it again. Throws when
     * the journal append failed: those changes are only local, so keep this engine (the next
     * request retries the append) instead of discarding it.
     */
    async close() {
        // Under the session lock: a request that is still running finishes first.
        const resume = await this.lock.acquire();
        try {
            await this.closeNow();
        }
        finally {
            resume();
        }
    }
    closeNow() {
        return this.host.exclusive(async () => {
            await this.closePg();
            if (this.journal && this.fs && (this.jBacklog.length || this.fs.journalNeedsAppend)) {
                throw new Error("journal append pending after close");
            }
        });
    }
    /** The host is stopping: end connections and streams, so that close() has nothing to wait for. */
    disconnect(message = "terminating connection: the server is shutting down") {
        this.endWires(message);
        for (const sink of [...this.sinks])
            sink.close({ message, code: "57P01" });
    }
    /** Shut Postgres down (it checkpoints); the next request boots it again. */
    /**
     * Postgres ended its session with a FATAL error (transaction_timeout does): the instance can't
     * go on, and the next request starts another, which recovers from the WAL as after a crash.
     */
    abandonPg() {
        this.fs?.flush(true);
        this.pg = undefined;
        this.pgReady = undefined;
        this.settings.forget();
        this.fs?.releaseInstance();
    }
    async closePg() {
        const pg = this.pg;
        this.pg = undefined;
        this.pgReady = undefined;
        this.settings.forget();
        if (pg)
            await pg.close().catch((e) => console.warn("[blobgres] close failed", String(e)));
        this.fs?.releaseInstance();
        await this.durable({ force: true }).catch((e) => console.warn("[blobgres] journal append after close failed", String(e)));
    }
    /** A new ALTER SYSTEM: whoever ran it has seen to the settings that were set aside. */
    settingsReviewed(sql) {
        if (/\balter\s+system\b/i.test(sql) && this.fs?.getMeta("rejected_settings"))
            this.fs.putMeta("rejected_settings", null);
    }
    /**
     * Run a Postgres operation; when it faulted on chunks that live only in object storage, fetch
     * them and run it again. Each retry fetches more (readahead widens on sequential access), so a
     * cold scan converges in a few rounds.
     */
    async withFaults(tenant, fn, o = {}) {
        const owner = o.owner ?? this.http;
        for (let attempt = 0;; attempt++) {
            this.active++;
            let notes = [];
            try {
                // Lock first: a pgwire transaction may hold the session, and Postgres must not be swapped
                // between taking a reference to it and using it.
                const release = await this.lock.acquire();
                let v;
                try {
                    if (this.lease)
                        throw new SessionBusy();
                    const pg = await this.writable(tenant);
                    await this.settings.enter(pg, owner);
                    this.fs.takeMisses();
                    const flushes = this.fs.stats.flushes;
                    let completed = false;
                    let died = false;
                    try {
                        if (owner !== this.system)
                            this.host.interrupts?.begin(0);
                        v = await fn(pg);
                        completed = true;
                    }
                    catch (e) {
                        died = e?.severity === "FATAL";
                        throw died ? (this.fatal ?? e) : e;
                    }
                    finally {
                        this.host.interrupts?.end();
                        if (died)
                            this.abandonPg();
                        const idle = died || (await this.ensureIdle(pg));
                        if (o.sql !== undefined && touchesSettings(o.sql) && this.pg === pg)
                            await this.settings.note(pg, owner, o.sql);
                        if (completed && o.sql !== undefined)
                            this.settingsReviewed(o.sql);
                        if (!idle && completed)
                            throw new InvalidSqlRequest("HTTP cannot leave a transaction open");
                    }
                    // PGlite skips its sync after the COMMIT of pg.transaction(): without this, a transaction
                    // would sit in memory until the next query, and be lost if the object were evicted first.
                    this.fs.flush(true);
                    this.fitCache(pg);
                    // Live reruns are read-only: only other operations' writes schedule them.
                    if (!o.quiet && this.fs.stats.flushes !== flushes)
                        this.wrote();
                }
                finally {
                    notes = this.takeNotes();
                    release();
                }
                // Acknowledge only once the commit is durable (a no-op without a journal).
                const mine = notes;
                notes = [];
                await this.settle(mine);
                return v;
            }
            catch (e) {
                // Part of the request may have committed before the error.
                if (notes.length)
                    await this.settle(notes).catch(() => { });
                if (e instanceof FencedError)
                    throw e;
                const misses = this.fs?.takeMisses() ?? [];
                if (!misses.length || !this.tier || attempt >= (o.maxFetches ?? 200))
                    throw e;
                await this.tier.fetchMisses(misses);
                if (o.replay === false) {
                    // Not safe to resend blindly: part of it may have committed before the fault.
                    throw new Error(`${String(e?.message ?? e)} (cold data has now been fetched; statements before the failure that committed ` +
                        `stay committed, so check before sending the request again)`);
                }
            }
            finally {
                this.active--;
            }
        }
    }
    /** Make commits durable, then deliver their notifications: nobody hears of a commit that failed. */
    async settle(notes) {
        try {
            await this.durable();
        }
        catch (e) {
            this.held.push(...notes);
            throw e;
        }
        if (this.held.length)
            this.deliver(this.held.splice(0));
        this.deliver(notes);
    }
    budgetMB() {
        const mb = this.host.memoryBudgetMB ? this.host.memoryBudgetMB() : Number(this.env.BLOBGRES_MEMORY_MB);
        return mb && mb > 0 ? mb : undefined;
    }
    /** shared_buffers set from the memory budget at boot (0 without a budget or when the conf sets it). */
    sharedBuffersMB() {
        const budget = this.budgetMB();
        if (!budget || /(^|,)\s*shared_buffers/.test(this.env.BLOBGRES_POSTGRESQL_CONF ?? ""))
            return 0;
        return Math.floor(budget / 3);
    }
    /** Resize the chunk cache to the current memory share (the host calls this when tenants open or close). */
    refitCache() {
        if (!this.fs || !this.budgetMB())
            return;
        if (this.pg)
            this.fitCache(this.pg);
        else
            this.fs.setCacheBytes(this.cacheBudget(32 * MB + this.sharedBuffersMB() * MB));
    }
    /** Chunk cache size for a WASM heap of `heap` bytes. */
    cacheBudget(heap) {
        const cap = this.env.BLOBGRES_CACHE_MB ? Number(this.env.BLOBGRES_CACHE_MB) * MB : Infinity;
        const budget = this.budgetMB();
        if (!budget)
            return Number.isFinite(cap) ? cap : 16 * MB;
        return Math.min(cap, Math.max(16 * MB, budget * MB - heap));
    }
    fitCache(pg) {
        if (!this.budgetMB())
            return;
        const heap = pg?.mod?.HEAPU8?.byteLength;
        if (!heap)
            return;
        const want = this.cacheBudget(heap);
        if (want !== this.fs.cacheBytes)
            this.fs.setCacheBytes(want);
    }
    async writable(tenant) {
        await this.ensureStorage(tenant);
        const reason = this.fencedReason ?? this.rep?.fenced;
        if (reason)
            throw new FencedError(`database is fenced: ${reason}`);
        return this.ensurePg(tenant);
    }
    /** Ask for a tick in `ms`, unless one comes sooner. */
    wake(ms) {
        const at = Date.now() + ms;
        if (this.wakeAt && this.wakeAt <= at)
            return;
        this.wakeAt = at;
        this.host.schedule(ms);
    }
    scheduleReplication(delayMs) {
        if (!this.rep || this.shipDue)
            return;
        const delay = delayMs ?? Number(this.env.BLOBGRES_REPLICATION_DELAY_MS ?? 2000);
        this.shipDue = Date.now() + delay;
        this.wake(delay);
    }
    scheduleVacuum() {
        if (this.vacuumDue || this.env.BLOBGRES_AUTOVACUUM === "off")
            return;
        const delay = Number(this.env.BLOBGRES_AUTOVACUUM_DELAY_MS ?? 5000);
        // Under steady writes, look at the tables every six delays (30s by default).
        const ms = Math.max(delay, this.vacuumChecked + 6 * delay - Date.now());
        this.vacuumDue = Date.now() + ms;
        this.wake(ms);
    }
    /** The alarm: replicate, evict, prefetch, vacuum. */
    async tick() {
        this.wakeAt = 0;
        const early = 20; // timers may fire a little before their time
        try {
            const due = (at) => at > 0 && at <= Date.now() + early;
            // Only skipped when this wake-up is for the vacuum alone. (After a restart nothing is noted
            // as due: an alarm that outlived it was for replication.)
            if (!due(this.vacuumDue) || due(this.shipDue)) {
                const release = await this.maintenance.acquire();
                try {
                    await this.tickOnce();
                }
                finally {
                    release();
                }
            }
            if (due(this.vacuumDue))
                await this.autovacuum();
        }
        finally {
            const next = Math.min(this.shipDue || Infinity, this.vacuumDue || Infinity);
            if (Number.isFinite(next))
                this.wake(Math.max(0, next - Date.now()));
        }
    }
    /**
     * Vacuum and analyze the tables that need it, one statement per turn of the session so that
     * requests run in between. Also called by a host before it closes an idle database.
     */
    async autovacuum(o = {}) {
        const wanted = this.vacuumDue > 0;
        this.vacuumDue = 0;
        const tenant = this.fs?.getMeta("tenant");
        if (!wanted || !this.pg || !tenant || this.lease || this.fencedReason || this.rep?.fenced || this.replacing)
            return;
        if (this.lock.busy)
            return o.closing ? undefined : this.scheduleVacuum(); // in use: later
        const run = (fn) => this.withFaults(String(tenant), fn, { quiet: true, owner: this.system, maxFetches: 20 });
        this.vacuumChecked = Date.now();
        try {
            this.carried ??= JSON.parse(String(this.fs.getMeta("vacuum") ?? "{}"));
            const { tasks, counts } = await run((pg) => dueTables(pg, this.carried));
            for (const t of tasks) {
                if ((this.vacuumRetry.get(t.oid) ?? 0) > Date.now())
                    continue;
                if (!this.pg || this.lease || this.replacing)
                    break;
                try {
                    await run((pg) => pg.exec(t.sql));
                    this.vacuumRetry.delete(t.oid);
                    delete this.carried?.[t.oid];
                    delete counts[t.oid];
                }
                catch (e) {
                    if (e instanceof FencedError)
                        throw e;
                    console.warn(`[blobgres ${tenant}] autovacuum of ${t.table} failed`, String(e?.message ?? e));
                    this.vacuumRetry.set(t.oid, Date.now() + 3_600_000);
                }
            }
            const text = JSON.stringify(counts);
            if (this.fs && text !== String(this.fs.getMeta("vacuum") ?? "{}"))
                this.fs.putMeta("vacuum", text);
        }
        catch (e) {
            console.warn(`[blobgres ${tenant}] autovacuum failed`, String(e?.message ?? e));
        }
    }
    async tickOnce() {
        this.shipDue = 0;
        this.retryAfter = 0;
        let tenant = this.fs?.getMeta("tenant");
        if (!tenant) {
            try {
                tenant = this.host.storage.sql.exec(`SELECT v FROM fs_meta WHERE k='tenant'`).toArray()[0]?.v;
            }
            catch {
                return; // nothing stored here (destroyed or never used): a stray alarm
            }
        }
        if (!tenant)
            return;
        try {
            await this.ensureStorage(String(tenant));
        }
        catch (e) {
            if (e instanceof UnknownDatabase)
                return; // its creation never finished
            throw e;
        }
        if (!this.rep || this.rep.fenced)
            return;
        try {
            // Short slices: requests queued behind this alarm run between slices.
            const slice = Number(this.env.BLOBGRES_REPLICATION_SLICE_MS ?? 300);
            const r = await this.rep.step({ budgetMs: slice });
            // Snapshot committed: journal segments before its replay point are no longer needed.
            if (r.committed !== undefined && this.journal) {
                await this.journal.trim(this.rep.committed?.journal?.from ?? 0).catch((e) => console.warn("journal trim failed", String(e)));
            }
            if (!this.fs.openCut)
                await this.maybeEvict();
            if (!r.more && !this.rep.pending && (this.env.BLOBGRES_PREFETCH ?? "off") === "on")
                await this.prefetch(slice);
            if (r.more || this.rep.pending)
                this.scheduleReplication(r.more ? 0 : undefined);
        }
        catch (e) {
            if (e instanceof FencedError) {
                this.fencedReason = e.message;
                console.error(`[blobgres ${tenant}] fenced: ${e.message}`);
                return;
            }
            console.error(`[blobgres ${tenant}] replication failed, retrying`, String(e));
            this.retryAfter = Date.now() + 5000;
            this.scheduleReplication(5_000);
        }
    }
    /** Past the high watermark, drop cold committed chunks down to 75% of it. */
    async maybeEvict(force) {
        const fs = this.fs;
        if (!fs || !this.rep || fs.openCut || (!fs.tiered && force === undefined))
            return { freed: 0, chunks: 0 };
        if (force === undefined) {
            // Scan (billed per row read on Cloudflare) only when the bound says the watermark is near.
            if (fs.storedBytesAtMost() <= this.localMaxBytes)
                return { freed: 0, chunks: 0 };
            if (Date.now() - this.lastSizeCheck < 30_000)
                return { freed: 0, chunks: 0 };
            this.lastSizeCheck = Date.now();
            const local = fs.storedBytes();
            if (local <= this.localMaxBytes)
                return { freed: 0, chunks: 0 };
            force = local - this.localMaxBytes * 0.75;
        }
        if (this.active > 0) {
            this.lastSizeCheck = 0; // busy: try again on the next alarm
            return { freed: 0, chunks: 0 };
        }
        const bytes = force;
        const rep = this.rep;
        const r = await this.host.exclusive(async () => {
            try {
                return await this.closeAndEvict(fs, rep, bytes);
            }
            catch (e) {
                // Never throw out of blockConcurrencyWhile (that resets the object): eviction is optional.
                console.error("[blobgres] eviction failed", String(e));
                return { freed: 0, chunks: 0 };
            }
        });
        this.evictions++;
        this.evictedBytes += r.freed;
        console.log(`[blobgres] evicted ${r.chunks} chunks (${(r.freed / MB).toFixed(1)}MB)`);
        return r;
    }
    async closeAndEvict(fs, rep, bytes) {
        {
            // Postgres's shared buffers may hold pages of chunks we drop and write them back later
            // without reading first; close it so every later access goes through a read (and faults).
            await this.closePg();
            // Closing checkpoints, which writes pages; only committed chunks can go, so ship those first.
            const t0 = Date.now();
            while ((rep.pending || fs.openCut) && Date.now() - t0 < 15_000)
                await rep.step({ budgetMs: 5_000 });
            if (fs.openCut)
                return { freed: 0, chunks: 0 };
            return fs.evict(bytes);
        }
    }
    /** Pull remote data back while idle and under the watermark (after a lazy restore or fork). */
    async prefetch(budgetMs) {
        const fs = this.fs;
        if (!fs?.tiered || !this.tier || fs.openCut)
            return;
        if (fs.storedBytesAtMost() > this.localMaxBytes / 2 && fs.storedBytes() > this.localMaxBytes / 2)
            return;
        const r = await this.tier.fetchAll({ budgetMs, maxBytes: 32 * MB });
        if (r.more)
            this.scheduleReplication(1000);
    }
    // ------------------------------------------------------------------ RPC API
    async run(fn) {
        try {
            if (this.lease)
                throw new SessionBusy();
            return { ok: true, result: await fn() };
        }
        catch (e) {
            return { ok: false, error: errorOf(e) };
        }
    }
    dropSerializers() {
        this.serializers = null;
        this.serializersGen++;
    }
    /** Serializers for a statement's params: pgvector's types only when one is an array. */
    async vectorParams(params, read) {
        if (!hasArrayParam(params))
            return BASE_SERIALIZERS;
        if (this.serializers)
            return this.serializers;
        const gen = this.serializersGen;
        const serializers = await read();
        // Requests interleave: a CREATE/DROP EXTENSION may have finished while this read waited.
        if (gen === this.serializersGen)
            this.serializers = serializers;
        return serializers;
    }
    /** Sync reports the actual transaction state even on SQL errors. Keep the session lock until idle. */
    async ensureIdle(pg) {
        try {
            if (readyStatus(pg.execProtocolRawSync(SYNC)) === "I")
                return true;
            if (readyStatus(pg.execProtocolRawSync(simpleQuery("ROLLBACK"))) === "I")
                return false;
        }
        catch {
            // An unresponsive backend cannot be handed off to another request.
        }
        await this.closePg();
        throw new Error("lost Postgres session while checking transaction status");
    }
    query(tenant, sql, params = [], opts = {}) {
        return this.run(async () => {
            validateSql(sql);
            refuseListen(sql);
            // Read in its own withFaults: a fault there must not replay the statement.
            const serializers = await this.vectorParams(params, () => this.withFaults(tenant, vectorSerializers));
            try {
                return await this.withFaults(tenant, async (pg) => toResult(await pg.query(sql, params, { rowMode: opts.rowMode ?? "object", parsers: DRIVER_PARSERS, serializers })), { replay: replayable(sql), sql });
            }
            finally {
                if (TOUCHES_EXTENSIONS.test(sql))
                    this.dropSerializers();
            }
        });
    }
    exec(tenant, sql) {
        return this.run(() => {
            validateSql(sql, true);
            refuseListen(sql);
            return this.withFaults(tenant, async (pg) => {
                try {
                    return toResults(await pg.exec(sql, { parsers: DRIVER_PARSERS }));
                }
                finally {
                    if (TOUCHES_EXTENSIONS.test(sql))
                        this.dropSerializers();
                }
            }, { replay: replayable(sql), sql });
        });
    }
    transaction(tenant, statements, opts = {}) {
        return this.run(async () => {
            const { idempotencyKey: key, rowMode = "object" } = opts;
            if (key !== undefined && (typeof key !== "string" || !key.trim() || key.length > 256 || key.includes("\0"))) {
                throw new InvalidSqlRequest("idempotencyKey must be a nonempty string up to 256 characters");
            }
            if (rowMode !== "object" && rowMode !== "array")
                throw new InvalidSqlRequest("invalid rowMode");
            for (const s of statements)
                (validateSql(s.sql), refuseListen(s.sql));
            const digest = key && await batchDigest(statements, rowMode);
            return this.withFaults(tenant, async (pg) => {
                try {
                    return await pg.transaction(async (tx) => {
                        if (key) {
                            await tx.exec(`CREATE SCHEMA IF NOT EXISTS blobgres_internal;
                CREATE TABLE IF NOT EXISTS blobgres_internal.transactions (
                  request_key text PRIMARY KEY, digest text NOT NULL, result text NOT NULL
                )`);
                            const { rows } = await tx.query("SELECT digest, result FROM blobgres_internal.transactions WHERE request_key = $1", [key]);
                            if (rows.length) {
                                if (rows[0].digest !== digest)
                                    throw new KeyConflict("idempotencyKey already used for a different batch");
                                return reviveFloats(JSON.parse(rows[0].result));
                            }
                        }
                        const out = [];
                        for (const s of statements) {
                            const params = s.params ?? [];
                            // Read inside the transaction: an earlier statement in it may have created the types.
                            const serializers = await this.vectorParams(params, () => vectorSerializers(tx));
                            out.push(toResult(await tx.query(s.sql, params, { rowMode, parsers: DRIVER_PARSERS, serializers })));
                            if (TOUCHES_EXTENSIONS.test(s.sql))
                                this.dropSerializers();
                        }
                        if (key) {
                            await tx.query("INSERT INTO blobgres_internal.transactions(request_key, digest, result) VALUES ($1, $2, $3)", [key, digest, toJson(out)]);
                        }
                        return out;
                    });
                }
                finally {
                    // A rollback discards types read inside the transaction.
                    if (statements.some((s) => TOUCHES_EXTENSIONS.test(s.sql)))
                        this.dropSerializers();
                }
            }, { sql: statements.map((s) => s.sql).join(";\n") });
        });
    }
    lease;
    /**
     * Attach a pgwire connection: open the database, apply the settings from its startup packet, and
     * return the parameters clients are told. `exclusive` reserves the database for it, with a
     * fresh Postgres session, until wireClose.
     */
    async wireStart(tenant, s, o = {}) {
        if (this.lease)
            return { ok: false, error: errorOf(new SessionBusy()) };
        // Reserve before awaiting, then drain calls already inside the maintenance and SQL locks.
        if (o.exclusive)
            this.lease = s;
        this.wires.add(s);
        const release = o.exclusive ? await this.maintenance.acquire() : undefined;
        const resume = await this.lock.acquire();
        this.active++;
        let ok = false;
        try {
            if (s.ended)
                throw new SessionLostError(s.ended);
            if (o.exclusive && this.pg)
                await this.closePg();
            const pg = await this.writable(tenant);
            s.pg = pg;
            await this.settings.enter(pg, s);
            if (o.settings && Object.keys(o.settings).length)
                await this.settings.start(pg, s, o.settings);
            s.idle = idleTimeouts(s);
            const { rows } = await pg.query(`select n k, pg_catalog.current_setting(n) v from pg_catalog.unnest($1::text[]) n`, [REPORTED]);
            ok = true;
            return { ok: true, result: Object.fromEntries(rows.map((r) => [r.k, r.v])) };
        }
        catch (e) {
            return { ok: false, error: errorOf(e) };
        }
        finally {
            // An exclusive connection stays active: nothing may close Postgres under it.
            if (!ok || !o.exclusive)
                this.active--;
            if (!ok) {
                this.wires.delete(s);
                if (o.exclusive)
                    this.lease = undefined;
            }
            resume();
            release?.();
        }
    }
    /** End every pgwire connection, as Postgres does when its database is dropped or the server stops. */
    endWires(message) {
        for (const s of [...this.wires]) {
            s.ended = message;
            s.terminate?.(message, "57P01");
        }
    }
    /**
     * One pgwire cycle (messages up to a Sync, a simple Query or a Flush) through Postgres's own
     * protocol handler. Takes the session lock and keeps it until a reply ends in ReadyForQuery
     * with no transaction open, so nothing else runs between a Flush and its Sync or inside a
     * transaction. Replies only once the commit is durable. A cycle that failed on cold data
     * fetches it, drops the named statements it prepared, and runs again when `o.replay` says it
     * is one statement and it started and ended outside a transaction; otherwise the client gets
     * the error and the data is there for its retry. When Postgres restarted since the last
     * cycle and the connection prepared named statements (`stateful`), throws SessionLostError.
     */
    async wire(tenant, s, bytes, o) {
        for (let attempt = 0;; attempt++) {
            if (s.ended)
                throw new SessionLostError(s.ended);
            if (this.lease && this.lease !== s)
                throw new SessionBusy();
            if (this.lease === s && s.pg !== this.pg)
                throw new SessionLostError("Postgres restarted. Reconnect to reserve a new session.");
            const inTransaction = !!s.release;
            if (!s.release) {
                s.release = await this.lock.acquire();
                this.active++;
            }
            let pg;
            try {
                // Terminated while waiting for the session.
                if (s.ended)
                    throw new SessionLostError(s.ended);
                pg = await this.writable(tenant);
                if (!inTransaction)
                    await this.settings.enter(pg, s);
            }
            catch (e) {
                this.endWire(s);
                throw e;
            }
            // A connection inside a transaction or with named statements would find them gone; one
            // without carries on.
            if (s.pg && s.pg !== pg && (o.stateful || inTransaction)) {
                this.endWire(s);
                throw new SessionLostError("terminating connection: Postgres restarted and this session's state is gone; reconnect");
            }
            s.pg = pg;
            const before = s.status;
            const text = new TextDecoder().decode(bytes);
            const sqls = /listen|set|discard|\bdo\b|call/i.test(text) ? messagesSql(bytes) : [];
            const ops = s.notify && sqls.length ? sqls.flatMap(listenOps) : [];
            // A prepared SET runs again without its text being sent.
            for (const sql of sqls)
                this.settingsReviewed(sql);
            if (sqls.some(touchesSettings))
                s.touched = o.named.length ? "statement" : (s.touched ?? "transaction");
            this.fs.takeMisses();
            const flushes = this.fs.stats.flushes;
            // A throw leaves the session in an unknown state: keep the lock; the connection is closed
            // and wireClose rolls back.
            this.sender = s.pid ?? 0;
            let out;
            try {
                this.host.interrupts?.begin(this.sender);
                out = await pg.execProtocolRaw(bytes);
            }
            finally {
                this.host.interrupts?.end();
                this.sender = 0;
            }
            this.fs.flush(true);
            this.fitCache(pg);
            const ready = readyStatus(out);
            if (ready)
                s.status = ready;
            const failed = hasError(out);
            const fatal = failed ? fatalError(out) : undefined;
            if (fatal) {
                s.ended = fatal.message;
                this.abandonPg();
                this.endWire(s);
                await this.settle(this.takeNotes());
                return stripNotifications(out.slice(0, fatal.end));
            }
            const misses = failed ? this.fs.takeMisses() : [];
            if (misses.length && ready === "I" && o.named.length) {
                for (const n of o.named)
                    await pg.execProtocolRaw(closeStatement(n)).catch(() => { });
            }
            if (ops.length)
                (s.listenPending ??= []).push(...ops);
            if (failed)
                s.listenFailed = true;
            if (ready === "I") {
                const pending = s.listenPending;
                const committed = !s.listenFailed && lastCommandTag(out) !== "ROLLBACK";
                s.listenPending = undefined;
                s.listenFailed = false;
                if (pending) {
                    if (committed)
                        this.applyListens(Object.assign(s, { channels: s.channels ?? new Set() }), pending);
                    // The cycle changed the session's listens directly; put back what others listen to.
                    await this.reconcileListens(pg).catch((e) => console.warn("[blobgres] LISTEN reconcile failed", String(e)));
                }
                if (s.touched) {
                    await this.settings.note(pg, s, sqls.join(";\n"));
                    s.idle = idleTimeouts(s);
                    if (s.touched === "transaction")
                        s.touched = undefined;
                }
            }
            const notes = this.takeNotes();
            if (this.fs.stats.flushes !== flushes)
                this.wrote();
            if (ready === "I")
                this.endWire(s);
            if (TOUCHES_EXTENSIONS.test(text))
                this.dropSerializers();
            await this.settle(notes);
            if (misses.length && this.tier && attempt < 200) {
                await this.tier.fetchMisses(misses);
                if (o.replay && before === "I" && ready === "I")
                    continue;
            }
            return stripNotifications(out);
        }
    }
    /**
     * A pgwire connection closed: end whatever it left open (an unfinished extended-protocol
     * cycle, a transaction), drop its named statements, and free the session.
     */
    async wireClose(tenant, s, statements) {
        this.wires.delete(s);
        this.subscribers.delete(s);
        s.channels?.clear();
        if (this.lease === s) {
            try {
                // Closing the backend also removes session settings, prepared statements, locks,
                // temporary objects and any other state a SQL-level reset could leave behind.
                if (s.pg === this.pg) {
                    if (s.release)
                        await this.pg?.execProtocolRaw(CLOSE_CYCLE).catch(() => { });
                    await this.closePg();
                }
            }
            finally {
                this.endWire(s);
                this.active--;
                this.lease = undefined;
            }
            return;
        }
        if (!s.release && (!statements.length || !s.pg || s.pg !== this.pg || s.ended))
            return;
        if (!s.release) {
            s.release = await this.lock.acquire();
            this.active++;
        }
        try {
            // The instance it used is gone, and so is all it left there. Don't boot one to clean up.
            if (!this.pg || s.pg !== this.pg)
                return;
            const pg = this.pg;
            // Executing a portal that doesn't exist errors, so the Sync after it aborts an implicit
            // transaction left by a Flush without its Sync; an explicit one then needs ROLLBACK.
            const ready = readyStatus(await pg.execProtocolRaw(CLOSE_CYCLE).catch(() => new Uint8Array()));
            if (ready !== "I")
                await pg.execProtocolRaw(simpleQuery("ROLLBACK")).catch(() => { });
            for (const n of statements)
                await pg.execProtocolRaw(closeStatement(n)).catch(() => { });
            this.fs.flush(true);
            s.status = "I";
        }
        finally {
            this.endWire(s);
        }
    }
    // ------------------------------------------------------------------ LISTEN/NOTIFY, live queries
    takeNotes() {
        const n = this.notes;
        this.notes = [];
        return n;
    }
    deliver(notes) {
        for (const n of notes) {
            for (const sub of this.subscribers) {
                if (!sub.channels.has(n.channel))
                    continue;
                try {
                    sub.notify(n.channel, n.payload, n.pid);
                }
                catch (e) {
                    console.warn("[blobgres] notification delivery failed", String(e));
                }
            }
        }
    }
    applyListens(sub, ops) {
        for (const op of ops) {
            if (op.op === "listen")
                sub.channels.add(op.channel);
            else if (op.op === "unlisten")
                sub.channels.delete(op.channel);
            else
                sub.channels.clear();
        }
        if (sub.channels.size)
            this.subscribers.add(sub);
        else
            this.subscribers.delete(sub);
    }
    /** Make the session listen to exactly the subscribers' channels. Call with the session lock held. */
    async reconcileListens(pg, fresh = false) {
        const want = new Set();
        for (const sub of this.subscribers)
            for (const c of sub.channels)
                want.add(c);
        if (fresh && !want.size)
            return;
        const have = fresh
            ? new Set()
            : new Set((await pg.query("select pg_listening_channels() c")).rows.map((r) => r.c));
        const sql = [
            ...[...want].filter((c) => !have.has(c)).map((c) => `LISTEN ${quoteIdent(c)}`),
            ...[...have].filter((c) => !want.has(c)).map((c) => `UNLISTEN ${quoteIdent(c)}`),
        ];
        if (sql.length)
            await pg.exec(sql.join(";"));
    }
    /**
     * Stream notifications on `channels` as server-sent events. `ready` is sent once the session
     * listens, so a NOTIFY sent after it arrives.
     */
    listen(tenant, channels) {
        return this.run(async () => {
            if (!Array.isArray(channels) || !channels.length || channels.length > 100 || !channels.every(validChannel)) {
                throw new InvalidSqlRequest('"channels" must be 1 to 100 channel names of at most 63 bytes');
            }
            const sub = { channels: new Set(channels), notify: (channel, payload) => sink.send("notification", { channel, payload }) };
            const { stream, sink } = eventStream(() => {
                this.subscribers.delete(sub);
                this.sinks.delete(sink);
            });
            this.sinks.add(sink);
            try {
                await this.withFaults(tenant, async (pg) => {
                    if (sink.closed)
                        return;
                    this.subscribers.add(sub);
                    await this.reconcileListens(pg);
                }, { quiet: true });
            }
            catch (e) {
                sink.close();
                throw e;
            }
            sink.send("ready", {});
            return stream;
        });
    }
    /**
     * Stream a query's result as server-sent events: now, and again after every write that changes
     * it. Each run is a READ ONLY transaction.
     */
    live(tenant, q) {
        return this.run(async () => {
            const { sql, params = [], rowMode = "object" } = q ?? {};
            validateSql(sql);
            refuseListen(sql);
            if (!Array.isArray(params))
                throw new InvalidSqlRequest("Expected an array of parameters");
            if (rowMode !== "object" && rowMode !== "array")
                throw new InvalidSqlRequest("invalid rowMode");
            const max = Number(this.env.BLOBGRES_LIVE_MAX ?? 100);
            if (this.lives.size + this.opening >= max)
                throw new LimitReached(`live query limit reached (${max} per database, BLOBGRES_LIVE_MAX)`);
            const lq = { tenant, sql, params, rowMode, sink: undefined };
            const { stream, sink } = eventStream(() => {
                this.lives.delete(lq);
                this.sinks.delete(sink);
            });
            lq.sink = sink;
            const writes = this.writes;
            let first;
            this.opening++;
            try {
                first = await this.runLive(lq);
                lq.digest = await digestOf(first);
                // The reader can be gone by now.
                if (!sink.closed) {
                    this.lives.add(lq);
                    this.sinks.add(sink);
                }
            }
            catch (e) {
                sink.close();
                throw e;
            }
            finally {
                this.opening--;
            }
            sink.send("rows", first);
            // A commit between the first run and now would otherwise go unseen.
            if (this.writes !== writes)
                this.wrote();
            return stream;
        });
    }
    async runLive(q) {
        const serializers = await this.vectorParams(q.params, () => this.withFaults(q.tenant, vectorSerializers, { quiet: true }));
        return this.withFaults(q.tenant, (pg) => pg.transaction(async (tx) => {
            await tx.exec("SET TRANSACTION READ ONLY");
            return toResult(await tx.query(q.sql, q.params, { rowMode: q.rowMode, parsers: DRIVER_PARSERS, serializers }));
        }), { quiet: true });
    }
    /** Something was committed: rerun live queries after the debounce. */
    wrote(delayMs = Number(this.env.BLOBGRES_LIVE_DEBOUNCE_MS ?? 50)) {
        this.writes++;
        this.scheduleVacuum();
        if (!this.lives.size)
            return;
        this.liveDirty = true;
        if (this.liveRunning || this.liveTimer)
            return;
        this.liveTimer = setTimeout(() => void this.rerunLive(), delayMs);
    }
    async rerunLive() {
        this.liveTimer = null;
        if (this.liveRunning)
            return;
        this.liveRunning = true;
        let busy = false;
        try {
            while (this.liveDirty && !busy) {
                this.liveDirty = false;
                for (const q of [...this.lives]) {
                    if (q.sink.closed)
                        continue;
                    try {
                        const r = await this.runLive(q);
                        const d = await digestOf(r);
                        if (d !== q.digest && !q.sink.closed) {
                            q.digest = d;
                            q.sink.send("rows", r);
                        }
                    }
                    catch (e) {
                        // An exclusive pgwire lease holds the session: try again shortly.
                        if (e instanceof SessionBusy)
                            busy = true;
                        else
                            q.sink.close(errorOf(e));
                    }
                }
            }
        }
        finally {
            this.liveRunning = false;
            if (busy)
                this.liveDirty = true;
            if (this.liveDirty && this.lives.size && !this.liveTimer) {
                this.liveTimer = setTimeout(() => void this.rerunLive(), busy ? 1000 : 0);
            }
        }
    }
    endWire(s) {
        if (!s.release)
            return;
        s.release();
        s.release = null;
        this.active--;
    }
    /**
     * One lifecycle operation at a time, and none during a replication step. `session`: what it needs
     * from the Postgres session. "free": nothing, so an open transaction or an exclusive connection
     * doesn't hold it up. "closed": it closes Postgres, so not while a connection has it reserved.
     */
    maintain(fn, session = "free") {
        return this.guard(async () => {
            const busy = () => {
                if (session === "closed" && this.lease)
                    throw new SessionBusy();
            };
            busy();
            const release = await this.maintenance.acquire();
            try {
                busy();
                return await fn();
            }
            finally {
                release();
            }
        });
    }
    /** Like maintain, for operations that replace or delete the database: connections end first. */
    replace(message, fn) {
        return this.guard(async () => {
            let done;
            const release = await this.maintenance.acquire();
            const p = new Promise((r) => (done = r));
            this.replacing = p;
            let resume;
            try {
                this.endWires(message);
                resume = await this.lock.acquire();
                return await fn();
            }
            finally {
                this.replacing = null;
                done();
                resume?.();
                release();
            }
        });
    }
    async guard(fn) {
        try {
            return { ok: true, result: await fn() };
        }
        catch (e) {
            return { ok: false, error: errorOf(e) };
        }
    }
    /**
     * Create the database if there is none of this name. Returns once it accepts queries and, with
     * object storage, once its name is claimed there.
     */
    create(tenant) {
        return this.guard(async () => {
            let created = false;
            try {
                for (let attempt = 0;; attempt++) {
                    try {
                        await this.ensureStorage(tenant);
                        break;
                    }
                    catch (e) {
                        if (!(e instanceof UnknownDatabase) || attempt >= 10)
                            throw e;
                        created = this.creating = true;
                    }
                }
                if (created)
                    await this.withFaults(tenant, (pg) => pg.query("show server_version"), { quiet: true, owner: this.system });
            }
            finally {
                this.creating = false;
            }
            return { tenant, created };
        });
    }
    /** Is there a local copy of a database? Answers without waiting for anything that runs. */
    exists() {
        return !this.localIsEmpty();
    }
    /** Reads counters and file sizes only, so it answers while a transaction is open or a query runs. */
    status(tenant) {
        return this.guard(async () => {
            while (this.replacing)
                await this.replacing;
            await this.ensureStorage(tenant);
            const pg = this.pg;
            const fetch = this.tier?.stats;
            return {
                tenant,
                booted: !!pg,
                subscriptions: this.subscriptions,
                wasmHeapBytes: pg?.mod?.HEAPU8?.byteLength ?? null,
                cacheBytes: this.fs?.cacheBytes ?? null,
                bootMs: this.bootMs,
                databaseBytes: this.fs.isEmpty() ? null : this.fs.directoryBytes(DATABASE_DIR),
                storedBytes: this.fs.storedBytes(),
                fs: this.fs.stats,
                billedRows: this.host.storage.billing ? { ...this.host.storage.billing } : null,
                fenced: this.fencedReason ?? this.rep?.fenced ?? null,
                rejectedSettings: this.fs.getMeta("rejected_settings") ?? null,
                replication: this.rep ? { ...this.rep.status(), retryAt: this.retryAfter || null } : null,
                journal: this.journal
                    ? {
                        mode: this.journal.o.mode,
                        segment: this.journal.end.seg,
                        appends: this.journal.stats.appends,
                        bytes: this.journal.stats.bytes,
                        avgAppendMs: this.journal.stats.appends ? Math.round(this.journal.stats.ms / this.journal.stats.appends) : null,
                        backlog: this.jBacklog.length,
                    }
                    : null,
                tiering: this.rep && fetch
                    ? {
                        localMaxBytes: this.localMaxBytes,
                        remoteChunks: this.fs.remoteChunkCount(),
                        fetch: { ...fetch },
                        evictions: this.evictions,
                        evictedBytes: this.evictedBytes,
                    }
                    : null,
            };
        });
    }
    /**
     * Force replication now; waits until committed. `base` takes a new base snapshot; `detach` also
     * copies any data still owned by the database this one was forked from, so it owns everything.
     */
    replicate(tenant, opts = {}) {
        return this.maintain(async () => {
            await this.ensureStorage(tenant);
            if (!this.rep)
                throw new Error("replication is not configured (set BUCKET or S3_* bindings)");
            this.pg && (await this.pg.syncToFs());
            // A cut already in flight finishes first; the requested base comes after it.
            while (this.rep.status().shipping)
                await this.rep.step({ budgetMs: 25_000 });
            let r = await this.rep.step({ budgetMs: 25_000, forceBase: opts.base, detach: opts.detach });
            while (r.more && this.rep.status().shipping)
                r = await this.rep.step({ budgetMs: 25_000 });
            return this.rep.status();
        });
    }
    /**
     * Evict cold data now (admin/testing): commits pending changes, then drops up to `bytes`
     * (default: everything eligible) of committed chunks from local storage.
     */
    evict(tenant, opts = {}) {
        return this.maintain(async () => {
            await this.ensureStorage(tenant);
            if (!this.rep)
                throw new Error("tiering needs replication (set BUCKET or S3_* bindings)");
            this.pg && (await this.pg.syncToFs());
            for (let i = 0; this.rep.pending || this.rep.status().shipping; i++) {
                if (i > 10_000)
                    throw new Error("replication did not catch up; try again");
                await this.rep.step({ budgetMs: 25_000 });
            }
            // Not forever: an open transaction would hold up backups meanwhile.
            for (const t0 = Date.now(); this.active > 0; await new Promise((r) => setTimeout(r, 10))) {
                if (Date.now() - t0 > 10_000)
                    throw new SessionBusy("the database is in use (a transaction is open)");
            }
            return this.maybeEvict(opts.bytes ?? Number.MAX_SAFE_INTEGER);
        }, "closed");
    }
    collectGarbage(tenant, opts = {}) {
        return this.maintain(async () => {
            await this.ensureStorage(tenant);
            if (!this.rep)
                throw new Error("replication is not configured");
            return this.rep.collectGarbage(opts);
        });
    }
    /**
     * Fork this tenant into a new one (`to`), sharing data by reference. `at` picks a version from
     * history(); default is the current state, which is replicated first so the fork includes
     * every write acknowledged so far.
     */
    async fork(tenant, to, opts = {}) {
        // A checkpoint first: the fork then starts with (almost) no crash recovery to run, which
        // matters because the fork boots lazily and recovery would fault on cold pages. Not worth
        // waiting for when a transaction is open.
        if (opts.at === undefined && this.pg && !this.lease && !this.lock.busy && !this.fencedReason && !this.rep?.fenced) {
            await this.withFaults(tenant, (pg) => pg.exec("CHECKPOINT"), { owner: this.system, quiet: true })
                .catch((e) => console.warn(`[blobgres ${tenant}] checkpoint before fork failed`, String(e)));
        }
        return this.maintain(async () => {
            if (!TENANT_RE.test(tenant))
                throw new Error(`invalid tenant id "${tenant}"`);
            if (!TENANT_RE.test(to))
                throw new Error(`invalid tenant id "${to}"`);
            if (to === tenant)
                throw new ForkError("cannot fork a tenant onto itself", 400);
            const store = this.host.store;
            if (!store)
                throw new Error("forking needs replication (set BUCKET or S3_* bindings)");
            let atLeast;
            // On a cold journal host even the first base may still be entirely in the log.
            const prefix = prefixFor(this.env, tenant);
            if (!this.fs && this.localIsEmpty() && !(await this.known(prefix)))
                throw new UnknownDatabase(tenant);
            if (opts.at === undefined && (this.env.BLOBGRES_JOURNAL || this.fs || !this.localIsEmpty())) {
                await this.ensureStorage(tenant);
                const rep = this.rep;
                if (this.fencedReason ?? rep.fenced)
                    throw new FencedError(`database is fenced: ${this.fencedReason ?? rep.fenced}`);
                await this.pg?.syncToFs();
                // Wait for every write acknowledged before this call, not for writes that keep arriving.
                const target = this.fs.lastChangeVersion;
                for (let i = 0; rep.status().lastHi < target || rep.status().shipping; i++) {
                    if (i > 10_000)
                        throw new Error("replication did not catch up; try again");
                    await rep.step({ budgetMs: 25_000 });
                }
                atLeast = target;
            }
            // Databases claim their name in the bucket when they are created. One that hasn't (the bucket
            // was added later) is only known to its host.
            if (this.host.exists && !(await store.get(`${prefixFor(this.env, to)}/HEAD`)) && (await this.host.exists(to))) {
                throw new ForkError(`target ${to} already exists`);
            }
            const r = await forkDatabase(store, { fromPrefix: prefixFor(this.env, tenant), toPrefix: prefixFor(this.env, to), at: opts.at, atLeast, operationId: opts.operationId });
            return { tenant: to, from: tenant, version: r.hi };
        });
    }
    /** Versions of this tenant that can be forked from (point-in-time), oldest first. Reads HEAD only. */
    history(tenant) {
        return this.guard(async () => {
            if (!TENANT_RE.test(tenant))
                throw new Error(`invalid tenant id "${tenant}"`);
            const store = this.host.store;
            if (!store)
                throw new Error("history needs replication (set BUCKET or S3_* bindings)");
            const prefix = prefixFor(this.env, tenant);
            if (!this.fs && this.localIsEmpty() && !(await this.known(prefix)))
                throw new UnknownDatabase(tenant);
            const forks = (await livePins(store, prefix)).map((p) => p.child.split("/").pop());
            return { versions: await readHistory(store, prefix), forks };
        });
    }
    /** True when this object's storage holds no database (never used, or destroyed). */
    localIsEmpty() {
        try {
            const r = this.host.storage.sql.exec(`SELECT COUNT(*) AS c FROM fs_node`).toArray()[0];
            return !r || Number(r.c) <= 1;
        }
        catch {
            return true; // table does not exist yet
        }
    }
    /**
     * Permanently delete this tenant: local storage and every object under its bucket prefix.
     * `confirm` must equal the tenant id.
     */
    destroy(tenant, confirm) {
        const check = () => {
            if (confirm !== tenant)
                throw new Error(`refusing to destroy: pass confirm="${tenant}"`);
            if (!TENANT_RE.test(tenant))
                throw new Error(`invalid tenant id "${tenant}"`);
        };
        const forksOf = async () => this.host.store ? (await livePins(this.host.store, prefixFor(this.env, tenant))).map((p) => p.child.split("/").pop()) : [];
        const refuse = (forks) => new ForkError(`refusing to destroy: forks still read this database's data (${forks.join(", ")}). ` +
            `Destroy them, or detach each (client.detach() / POST /replicate { "detach": true }).`);
        // Refuse before connections are ended.
        return this.guard(async () => (check(), forksOf())).then((r) => {
            if (!r.ok)
                return r;
            if (r.result.length)
                return { ok: false, error: errorOf(refuse(r.result)) };
            return this.replace(`terminating connection: database "${tenant}" was deleted`, async () => {
                // Deliberately not ensureStorage(): that could restore the whole database just to delete it.
                let deleted = 0;
                const store = this.host.store;
                if (store) {
                    const base = prefixFor(this.env, tenant);
                    const prefix = `${base}/`;
                    const forks = await forksOf();
                    if (forks.length)
                        throw refuse(forks);
                    await this.closePg();
                    const headObj = await store.get(`${prefix}HEAD`);
                    // HEAD first: once it is gone the tenant no longer exists and no new fork can start from it.
                    if (headObj)
                        await store.delete([`${prefix}HEAD`]);
                    // A fork created between the check and the delete would point at data we are about to
                    // remove: put HEAD back and refuse.
                    const late = await forksOf();
                    if (late.length) {
                        if (headObj) {
                            const restored = await store.put(`${prefix}HEAD`, headObj.body, { ifNoneMatch: "*" });
                            if (restored && this.rep)
                                await this.rep.open();
                        }
                        throw refuse(late);
                    }
                    // If this database is itself a fork, release the pins it holds on its sources.
                    const pins = headObj ? (JSON.parse(new TextDecoder().decode(headObj.body)).parent?.pins ?? []) : [];
                    if (pins.length)
                        await store.delete(pins);
                    const js = this.host.journalStore ?? store;
                    const marker = `${prefix}j/COMMIT`;
                    if (this.env.BLOBGRES_JOURNAL && await js.get(marker)) {
                        await js.delete([marker]);
                        deleted++;
                    }
                    const keys = (await store.list(prefix)).map((o) => o.key);
                    await store.delete(keys);
                    deleted += keys.length + (headObj ? 1 : 0);
                    if (js !== store) {
                        const jkeys = (await js.list(`${prefix}j/`)).map((o) => o.key);
                        await js.delete(jkeys);
                        deleted += jkeys.length;
                    }
                }
                else {
                    await this.closePg();
                }
                await this.host.wipe();
                for (const sink of [...this.sinks])
                    sink.close({ message: "database destroyed" });
                this.tier = null;
                this.dropSerializers();
                this.pg = undefined;
                this.pgReady = undefined;
                this.fs = undefined;
                this.rep = null;
                this.journal = null;
                this.jBacklog = [];
                this.storageReady = undefined;
                this.fencedReason = null;
                this.wakeAt = this.shipDue = this.vacuumDue = 0;
                this.held = [];
                this.carried = null;
                this.http.settings = undefined;
                return { destroyed: tenant, objectsDeleted: deleted };
            });
        });
    }
    /**
     * Throw away local state and restore from object storage. Use after a fencing event to make
     * this object follow the copy in the bucket.
     */
    resetFromRemote(tenant) {
        return this.replace("terminating connection: the database is being reset from object storage", async () => {
            await this.ensureStorage(tenant);
            if (!this.rep)
                throw new Error("replication is not configured");
            if (!this.journal && !(await this.rep.remoteExists()))
                throw new Error("nothing to restore: no snapshot in object storage");
            await this.closePg().catch(() => { });
            this.held = [];
            try {
                if (this.journal) {
                    this.jBacklog = [];
                    this.fs.wipe();
                    this.fs.putMeta("tenant", tenant);
                    await this.recoverWithJournal(this.fs, tenant);
                }
                else {
                    await this.restoreFromRemote(this.fs, tenant);
                    await this.rep.open();
                }
                this.fencedReason = null;
                // Subscribers see the restored data now, not at the next write.
                this.wrote();
                return this.rep.status();
            }
            catch (e) {
                // A partial image must never be treated as a new tenant. Reopen from
                // persistent state on the next call, including after a process restart.
                this.storageReady = undefined;
                this.fs = undefined;
                this.rep = null;
                this.tier = null;
                this.journal = null;
                throw e;
            }
        });
    }
}
