import { type SessionOwner } from "./session.js";
export { COPY_FROM_STDIN_MESSAGE, copiesFromStdin, replayable, sqlKeywords } from "../server/sql.js";
import type { PGlite } from "@electric-sql/pglite";
import { DOStorageFS } from "../fs/do-storage-fs.js";
import type { SyncStorage } from "../fs/storage.js";
import type { BlobStore } from "../replication/blobstore.js";
import type { QueryResult, RpcResult, Statement, RowMode, TransactionOptions, TenantStatus } from "../types.js";
import { type ListenOp } from "./notify.js";
/**
 * Everything the engine needs from the platform it runs on. Cloudflare: a Durable Object.
 * Node/Bun: a process with a local SQLite file, timers and a mutex.
 */
export interface EngineHost {
    /** Local storage (synchronous SQLite). Durable on Cloudflare; may be ephemeral with a journal. */
    storage: SyncStorage;
    /** Object storage for packs, indexes and HEAD (R2/S3), or null for local-only databases. */
    store: BlobStore | null;
    /** Object storage for the commit journal (S3 Express One Zone in append mode), when used. */
    journalStore?: BlobStore | null;
    /**
     * Does this host already have a database called `tenant` that object storage may not know about?
     * Asked before a fork takes that name.
     */
    exists?(tenant: string): boolean | Promise<boolean>;
    /**
     * Lets timeouts and cancel requests interrupt running SQL (src/wasm/interrupts.ts). `begin` names
     * the connection whose SQL runs until `end`; Postgres is left alone outside of that.
     */
    interrupts?: {
        begin(pid: number): void;
        end(): void;
    };
    /** Run `fn` with no other request interleaving (Durable Object blockConcurrencyWhile). Must not reject. */
    exclusive<T>(fn: () => Promise<T>): Promise<T>;
    /** Call engine.tick() after `delayMs` (an alarm). Repeated calls before it fires may coalesce. */
    schedule(delayMs: number): void;
    /** Erase all local state (storage and pending alarms). */
    wipe(): Promise<void>;
    /** Boot PGlite on `fs` with these extra postgresql.conf lines. */
    createPg(fs: DOStorageFS, postgresqlconf: string[]): Promise<PGlite>;
    /** zstd wasm bytes, for runtimes that cannot fetch or compile it themselves. */
    zstdWasm?: Uint8Array;
    /**
     * An initialized PGDATA (src/fs/template.ts) copied into new databases instead of running
     * initdb, which needs more memory than a Durable Object has. Used only with zstd compression
     * and without a commit journal (template chunks aren't journaled).
     */
    template?: Uint8Array;
    /**
     * This tenant's current share of memory in MB, in place of BLOBGRES_MEMORY_MB. A host running
     * many tenants in one process divides its budget by the tenants open (src/node/host.ts).
     */
    memoryBudgetMB?: () => number | undefined;
}
/** Settings, read from Worker vars or process environment variables. */
export interface EngineEnv {
    /**
     * "1": the first request to an unknown database creates it. Default: it fails with 3D000 (404),
     * and databases are created with POST /v1/tenants/:id/create.
     */
    BLOBGRES_AUTO_CREATE?: string;
    /** "off": don't vacuum and analyze tables in the background. */
    BLOBGRES_AUTOVACUUM?: string;
    /** How long after a write to look for tables that need vacuuming. Default 5000ms. */
    BLOBGRES_AUTOVACUUM_DELAY_MS?: string;
    /** Reserve a fresh Postgres session per pgwire connection. Default shared. */
    BLOBGRES_PGWIRE_SESSION?: string;
    /** Idle timeout for an exclusive connection, in milliseconds. Default 30000. */
    BLOBGRES_PGWIRE_LEASE_IDLE_MS?: string;
    /** Shared secret for the HTTP API (Authorization: Bearer ...). */
    BLOBGRES_TOKEN?: string;
    /** Key prefix under which tenants live. Default "tenants". */
    BLOBGRES_PREFIX?: string;
    /** Batch window before shipping changes to object storage. Default 2000ms. */
    BLOBGRES_REPLICATION_DELAY_MS?: string;
    /** Comma-separated extensions to load at boot (must be bundled). Default: all bundled. */
    BLOBGRES_EXTENSIONS?: string;
    /** Extra postgresql.conf lines, comma-separated. */
    BLOBGRES_POSTGRESQL_CONF?: string;
    /** Chunk cache size in MB. Default 16, or sized from BLOBGRES_MEMORY_MB when that is set. */
    BLOBGRES_CACHE_MB?: string;
    /**
     * Memory for Postgres's WASM heap plus the chunk cache, in MB. When set, the cache gets what
     * the heap leaves (at least 16MB, at most BLOBGRES_CACHE_MB if that is set), re-checked after
     * every request: the heap grows during big sorts and index builds and never shrinks. A third
     * goes to shared_buffers unless BLOBGRES_POSTGRESQL_CONF sets it.
     * Default 96 on Cloudflare (128MB per isolate). On the Bun host it is the whole process's
     * budget, split evenly between the tenants open at the time.
     */
    BLOBGRES_MEMORY_MB?: string;
    /**
     * Compression of chunks at rest: "zstd" (default) or "none". Measured ~4x smaller on typical row
     * data with no query slowdown. Safe to change at any time: every chunk records its own encoding.
     */
    BLOBGRES_COMPRESSION?: string;
    /**
     * Max time one replication alarm may run. A Durable Object does not serve requests while an
     * alarm handler runs, so this bounds query stalls during large ships. Default 300ms.
     */
    BLOBGRES_REPLICATION_SLICE_MS?: string;
    /**
     * Tiering: "on", "off", or unset (on when BLOBGRES_COMPRESSION is zstd, the default). When on,
     * object storage holds every chunk and this object's storage only the working set: cold chunks
     * are evicted past BLOBGRES_LOCAL_MAX_MB and fetched back on first read. Restores and forks
     * become lazy.
     */
    BLOBGRES_TIERING?: string;
    /** Local storage high watermark in MB. Eviction brings it down to 75%. Default 8192. */
    BLOBGRES_LOCAL_MAX_MB?: string;
    /** Restore lazily (indexes only, data on first read): "on" (default) or "off". */
    BLOBGRES_LAZY_RESTORE?: string;
    /** After a lazy restore, keep pulling data in the background while idle: "on" or "off" (default). */
    BLOBGRES_PREFETCH?: string;
    /**
     * Commit journal for hosts without durable local storage: "append" (S3 Express One Zone),
     * "objects" (any S3), or unset (none; local storage is durable, as on Cloudflare).
     */
    BLOBGRES_JOURNAL?: string;
    /** Wait this long after a write before rerunning live queries. Default 50ms. */
    BLOBGRES_LIVE_DEBOUNCE_MS?: string;
    /** Live queries per tenant. Default 100. */
    BLOBGRES_LIVE_MAX?: string;
}
/** A pgwire connection's hold on the database's one Postgres session. */
export interface WireSession extends SessionOwner {
    /** BackendKeyData: what a cancel request for this connection must present. */
    secret?: number;
    /** Ends the connection with a FATAL error (its database was deleted, the host shuts down). */
    terminate?: (message: string, code: string) => void;
    /** Set once terminated: nothing more runs for this connection. */
    ended?: string;
    /** idle_in_transaction_session_timeout and idle_session_timeout in ms, 0 for none: the connection's own timers enforce them. */
    idle?: {
        transaction: number;
        session: number;
    };
    /** The open transaction, or a prepared statement, may change settings. */
    touched?: "transaction" | "statement";
    /** Set while this connection holds the session lock (a transaction is open). */
    release: (() => void) | null;
    /** Transaction status from the last ReadyForQuery: I idle, T in a transaction, E failed transaction. */
    status: "I" | "T" | "E";
    /** The Postgres instance the connection's session lives in; a different one means it restarted. */
    pg?: unknown;
    /** BackendKeyData pid: the sender pid of notifications this connection commits. */
    pid?: number;
    /** Delivers a notification on one of `channels`. Set by connections that can receive them. */
    notify?: (channel: string, payload: string, pid: number) => void;
    /** Channels this connection listens to (committed LISTENs). */
    channels?: Set<string>;
    /** LISTEN/UNLISTEN run in the current transaction, applied when it commits. */
    listenPending?: ListenOp[];
    /** The current transaction hit an error: its pending LISTENs are dropped. */
    listenFailed?: boolean;
}
/** Postgres restarted under a pgwire connection: its session (prepared statements, settings) is gone. */
export declare class SessionLostError extends Error {
}
/** No database of this name, and requests don't create one. */
export declare class UnknownDatabase extends Error {
    readonly code = "3D000";
    constructor(tenant: string);
}
/** A simple Query protocol message. */
export declare function simpleQuery(sql: string): Uint8Array;
/** Status byte of the last ReadyForQuery ('Z') in a run of backend messages, if any. */
export declare function readyStatus(out: Uint8Array): "I" | "T" | "E" | undefined;
export declare const TENANT_RE: RegExp;
export declare const prefixFor: (env: EngineEnv, tenant: string) => string;
/**
 * One Postgres database (one tenant). PGDATA lives in local SQLite storage; changes replicate to
 * object storage in the background, and with a journal every commit is durable there first.
 */
export declare class TenantEngine {
    private readonly host;
    private readonly env;
    constructor(host: EngineHost, env: EngineEnv);
    private fs?;
    private rep;
    private pg?;
    /** pgvector parameter serializers, read on the first array parameter. null: read again. */
    private serializers;
    /** Bumped when extensions may have changed: a read that started earlier is not cached. */
    private serializersGen;
    private storageReady?;
    private pgReady?;
    /** When the next tick is due (0: none scheduled), and what for. */
    private wakeAt;
    private shipDue;
    private vacuumDue;
    private retryAfter;
    /** Creating a database on request: an unknown one is not an error. */
    private creating;
    /** A destroy or reset is replacing the database. */
    private replacing;
    get booted(): boolean;
    /** Changes are waiting to be shipped (a host about to close the database ships them first). */
    get shipping(): boolean;
    get replicationRetryAt(): number;
    private bootMs;
    private fencedReason;
    private tier;
    private journal;
    /** Journal records taken but not yet appended (an append failed): sent before anything new. */
    private jBacklog;
    private jBusy;
    private jAgain;
    /** Postgres operations in flight: eviction waits until none are. */
    private active;
    /** One Postgres session: HTTP requests and pgwire cycles take turns; an open wire transaction keeps it. */
    private readonly lock;
    private readonly maintenance;
    private lastSizeCheck;
    private evictions;
    private evictedBytes;
    /** Listening pgwire connections and HTTP streams. The session listens to their union. */
    private readonly subscribers;
    /** HTTP streams (listen and live), ended when the tenant is destroyed. */
    private readonly sinks;
    /** Notifications from the running operation, delivered once its commit is durable. */
    private notes;
    /** Notifications of commits whose journal append failed: delivered if a later one succeeds. */
    private held;
    /** Open pgwire connections. */
    private readonly wires;
    private readonly settings;
    /** HTTP requests share their settings; the engine's own work runs with none. */
    private readonly http;
    private readonly system;
    /** What ended the session of the current Postgres instance. */
    private fatal;
    /** Dead-row counts from before this Postgres instance started. */
    private carried;
    private vacuumRetry;
    private vacuumChecked;
    /** Pid of the connection whose operation is running (0: HTTP). */
    private sender;
    private readonly lives;
    /** Live queries running for the first time: they count towards the limit. */
    private opening;
    private liveTimer;
    private liveRunning;
    private liveDirty;
    /** Operations that wrote, counted. */
    private writes;
    /** Open subscriptions (listening connections, HTTP streams): a host keeps the tenant open for these. */
    get subscriptions(): number;
    private get tiering();
    private get localMaxBytes();
    /**
     * Open local storage, restoring from object storage when this object is empty.
     * Not wrapped in blockConcurrencyWhile (which resets the object after 30s): a multi-GB restore
     * can take longer. Concurrent callers share the same promise instead.
     */
    private ensureStorage;
    private openStorage;
    /** Does object storage hold this database (its HEAD, or its commit journal)? */
    private known;
    /**
     * With a commit journal, local storage is only a cache. Keep it if it is exactly where the
     * journal ends (this host wrote the last record: a restart, or a resumed VM). Otherwise rebuild:
     * restore the last snapshot, then replay the journal records it does not cover. Opening the
     * journal seals it, so a previous host can no longer acknowledge writes.
     */
    private recoverWithJournal;
    /** Local storage is where the journal ends: record that, and journal every change from here on. */
    private journaled;
    /** Which buckets the journal and snapshots go to, or null when a store can't tell. */
    private storeId;
    private shipAll;
    /**
     * This disk holds a database whose journal is not in the bucket: the host was pointed at another
     * bucket, or journaling was just turned on. Local storage is then the only copy, so keep it: open
     * a journal and ship a complete snapshot before serving. Returns false when the bucket is where
     * this copy came from, or another host has written there: the bucket wins, as usual.
     */
    private adoptStore;
    /**
     * Make everything flushed so far durable in the journal (group commit: concurrent callers
     * share appends). Without a journal, local storage is durable and this is a no-op.
     */
    private durable;
    /**
     * Restore into this (empty) object. Lazy when every cut in HEAD is indexed: only chunk locations
     * and the file table come down, plus the small non-relation files Postgres needs to boot.
     */
    private restoreFromRemote;
    private ensurePg;
    private bootPg;
    /**
     * Shut Postgres down and make every commit durable. The next call boots it again. Throws when
     * the journal append failed: those changes are only local, so keep this engine (the next
     * request retries the append) instead of discarding it.
     */
    close(): Promise<void>;
    private closeNow;
    /** The host is stopping: end connections and streams, so that close() has nothing to wait for. */
    disconnect(message?: string): void;
    /** Shut Postgres down (it checkpoints); the next request boots it again. */
    /**
     * Postgres ended its session with a FATAL error (transaction_timeout does): the instance can't
     * go on, and the next request starts another, which recovers from the WAL as after a crash.
     */
    private abandonPg;
    private closePg;
    /** A new ALTER SYSTEM: whoever ran it has seen to the settings that were set aside. */
    private settingsReviewed;
    /**
     * Run a Postgres operation; when it faulted on chunks that live only in object storage, fetch
     * them and run it again. Each retry fetches more (readahead widens on sequential access), so a
     * cold scan converges in a few rounds.
     */
    private withFaults;
    /** Make commits durable, then deliver their notifications: nobody hears of a commit that failed. */
    private settle;
    private budgetMB;
    /** shared_buffers set from the memory budget at boot (0 without a budget or when the conf sets it). */
    private sharedBuffersMB;
    /** Resize the chunk cache to the current memory share (the host calls this when tenants open or close). */
    refitCache(): void;
    /** Chunk cache size for a WASM heap of `heap` bytes. */
    private cacheBudget;
    private fitCache;
    private writable;
    /** Ask for a tick in `ms`, unless one comes sooner. */
    private wake;
    private scheduleReplication;
    private scheduleVacuum;
    /** The alarm: replicate, evict, prefetch, vacuum. */
    tick(): Promise<void>;
    /**
     * Vacuum and analyze the tables that need it, one statement per turn of the session so that
     * requests run in between. Also called by a host before it closes an idle database.
     */
    autovacuum(o?: {
        closing?: boolean;
    }): Promise<void>;
    private tickOnce;
    /** Past the high watermark, drop cold committed chunks down to 75% of it. */
    private maybeEvict;
    private closeAndEvict;
    /** Pull remote data back while idle and under the watermark (after a lazy restore or fork). */
    private prefetch;
    private run;
    private dropSerializers;
    /** Serializers for a statement's params: pgvector's types only when one is an array. */
    private vectorParams;
    /** Sync reports the actual transaction state even on SQL errors. Keep the session lock until idle. */
    private ensureIdle;
    query(tenant: string, sql: string, params?: unknown[], opts?: {
        rowMode?: RowMode;
    }): Promise<RpcResult<QueryResult<any>>>;
    exec(tenant: string, sql: string): Promise<RpcResult<{
        rows: any[];
        fields: import("../index.js").Field[];
        affectedRows: number;
    }[]>>;
    transaction(tenant: string, statements: Statement[], opts?: TransactionOptions): Promise<RpcResult<QueryResult<any>[]>>;
    private lease?;
    /**
     * Attach a pgwire connection: open the database, apply the settings from its startup packet, and
     * return the parameters clients are told. `exclusive` reserves the database for it, with a
     * fresh Postgres session, until wireClose.
     */
    wireStart(tenant: string, s: WireSession, o?: {
        settings?: Record<string, string>;
        exclusive?: boolean;
    }): Promise<RpcResult<Record<string, string>>>;
    /** End every pgwire connection, as Postgres does when its database is dropped or the server stops. */
    private endWires;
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
    wire(tenant: string, s: WireSession, bytes: Uint8Array, o: {
        replay: boolean;
        named: string[];
        stateful?: boolean;
    }): Promise<Uint8Array>;
    /**
     * A pgwire connection closed: end whatever it left open (an unfinished extended-protocol
     * cycle, a transaction), drop its named statements, and free the session.
     */
    wireClose(tenant: string, s: WireSession, statements: string[]): Promise<void>;
    private takeNotes;
    private deliver;
    private applyListens;
    /** Make the session listen to exactly the subscribers' channels. Call with the session lock held. */
    private reconcileListens;
    /**
     * Stream notifications on `channels` as server-sent events. `ready` is sent once the session
     * listens, so a NOTIFY sent after it arrives.
     */
    listen(tenant: string, channels: string[]): Promise<RpcResult<ReadableStream<Uint8Array>>>;
    /**
     * Stream a query's result as server-sent events: now, and again after every write that changes
     * it. Each run is a READ ONLY transaction.
     */
    live(tenant: string, q: {
        sql: string;
        params?: unknown[];
        rowMode?: RowMode;
    }): Promise<RpcResult<ReadableStream<Uint8Array>>>;
    private runLive;
    /** Something was committed: rerun live queries after the debounce. */
    private wrote;
    private rerunLive;
    private endWire;
    /**
     * One lifecycle operation at a time, and none during a replication step. `session`: what it needs
     * from the Postgres session. "free": nothing, so an open transaction or an exclusive connection
     * doesn't hold it up. "closed": it closes Postgres, so not while a connection has it reserved.
     */
    private maintain;
    /** Like maintain, for operations that replace or delete the database: connections end first. */
    private replace;
    private guard;
    /**
     * Create the database if there is none of this name. Returns once it accepts queries and, with
     * object storage, once its name is claimed there.
     */
    create(tenant: string): Promise<RpcResult<{
        tenant: string;
        created: boolean;
    }>>;
    /** Is there a local copy of a database? Answers without waiting for anything that runs. */
    exists(): boolean;
    /** Reads counters and file sizes only, so it answers while a transaction is open or a query runs. */
    status(tenant: string): Promise<RpcResult<TenantStatus>>;
    /**
     * Force replication now; waits until committed. `base` takes a new base snapshot; `detach` also
     * copies any data still owned by the database this one was forked from, so it owns everything.
     */
    replicate(tenant: string, opts?: {
        base?: boolean;
        detach?: boolean;
    }): Promise<RpcResult<{
        lastHi: number;
        localVersion: number;
        pending: boolean;
        shipping: {
            kind: "base" | "delta";
            packs: number;
            bytes: number;
        } | null;
        fenced: string | null;
        epoch: number | null;
        deltas: number;
        baseBytes: number;
        deltaBytes: number;
        lastShipAt: number | null;
        lastError: string | null;
    }>>;
    /**
     * Evict cold data now (admin/testing): commits pending changes, then drops up to `bytes`
     * (default: everything eligible) of committed chunks from local storage.
     */
    evict(tenant: string, opts?: {
        bytes?: number;
    }): Promise<RpcResult<{
        freed: number;
        chunks: number;
    }>>;
    collectGarbage(tenant: string, opts?: {
        minAgeMs?: number;
    }): Promise<RpcResult<{
        deleted: number;
    }>>;
    /**
     * Fork this tenant into a new one (`to`), sharing data by reference. `at` picks a version from
     * history(); default is the current state, which is replicated first so the fork includes
     * every write acknowledged so far.
     */
    fork(tenant: string, to: string, opts?: {
        at?: number;
        operationId?: string;
    }): Promise<RpcResult<{
        tenant: string;
        from: string;
        version: number;
    }>>;
    /** Versions of this tenant that can be forked from (point-in-time), oldest first. Reads HEAD only. */
    history(tenant: string): Promise<RpcResult<{
        versions: import("../index.js").HistoryPoint[];
        forks: string[];
    }>>;
    /** True when this object's storage holds no database (never used, or destroyed). */
    private localIsEmpty;
    /**
     * Permanently delete this tenant: local storage and every object under its bucket prefix.
     * `confirm` must equal the tenant id.
     */
    destroy(tenant: string, confirm: string): Promise<RpcResult<{
        destroyed: string;
        objectsDeleted: number;
    }>>;
    /**
     * Throw away local state and restore from object storage. Use after a fencing event to make
     * this object follow the copy in the bucket.
     */
    resetFromRemote(tenant: string): Promise<RpcResult<{
        lastHi: number;
        localVersion: number;
        pending: boolean;
        shipping: {
            kind: "base" | "delta";
            packs: number;
            bytes: number;
        } | null;
        fenced: string | null;
        epoch: number | null;
        deltas: number;
        baseBytes: number;
        deltaBytes: number;
        lastShipAt: number | null;
        lastError: string | null;
    }>>;
}
