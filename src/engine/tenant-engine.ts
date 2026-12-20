import { InvalidSqlRequest, KeyConflict, replayable, validateSql } from "../server/sql";
export { COPY_FROM_STDIN_MESSAGE, copiesFromStdin, replayable, sqlKeywords } from "../server/sql";
import { installTemplate } from "../fs/template";
import type { PGlite, Results } from "@electric-sql/pglite";
import { DOStorageFS, type JournalRecord } from "../fs/do-storage-fs";
import { createZstdCodec, type ChunkCodec } from "../fs/codec";
import type { SyncStorage } from "../fs/storage";
import { Fetcher } from "../tiering/fetcher";
import { Journal, UnknownCommit, type JournalMode } from "../journal/journal";
import { Replicator, FencedError, ForkError, forkDatabase, livePins, readHistory, type Head } from "../replication/replicator";
import type { BlobStore } from "../replication/blobstore";
import { DRIVER_PARSERS, TOUCHES_EXTENSIONS, hasArrayParam, vectorSerializers, type Serializers } from "../server/parsers";
import type { QueryResult, RpcResult, Statement, RowMode, TransactionOptions, TenantStatus } from "../types";
import { lastCommandTag, listenOps, messagesSql, quoteIdent, stripNotifications, validChannel, type ListenOp } from "./notify";
import { eventStream, type EventSink } from "./events";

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

const MB = 2 ** 20;
const SYNC = Uint8Array.of(0x53, 0, 0, 0, 4);

async function batchDigest(statements: Statement[], rowMode: RowMode) {
  const input = JSON.stringify([rowMode, statements.map(s => [s.sql, s.params ?? []])]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

/** A pgwire connection's hold on the database's one Postgres session. */
export interface WireSession {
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

/** Receives notifications on its channels: a pgwire connection or an HTTP stream. */
interface Subscriber {
  channels: Set<string>;
  notify(channel: string, payload: string, pid: number): void;
}

type Note = { channel: string; payload: string; pid: number };

interface LiveQuery {
  tenant: string;
  sql: string;
  params: unknown[];
  rowMode: RowMode;
  digest?: string;
  sink: EventSink;
}

/** Postgres restarted under a pgwire connection: its session (prepared statements, settings) is gone. */
export class SessionLostError extends Error {}

class LimitReached extends Error {
  readonly code = "53300";
}

async function digestOf(r: QueryResult) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([r.fields, r.rows])));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

class SessionBusy extends Error {
  readonly code = "53300";
  constructor() { super("tenant reserved by an exclusive pgwire connection"); }
}


/** A simple Query protocol message. */
export function simpleQuery(sql: string): Uint8Array {
  const body = new TextEncoder().encode(sql + "\0");
  const out = new Uint8Array(5 + body.length);
  out[0] = 0x51;
  new DataView(out.buffer).setUint32(1, 4 + body.length);
  out.set(body, 5);
  return out;
}

/** Protocol names can be longer than the 63 bytes accepted by SQL DEALLOCATE. */
function closeStatement(name: string) {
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
function hasError(out: Uint8Array): boolean {
  for (let i = 0; i + 5 <= out.length; ) {
    if (out[i] === 0x45) return true;
    i += 1 + (((out[i + 1] << 24) | (out[i + 2] << 16) | (out[i + 3] << 8) | out[i + 4]) >>> 0);
  }
  return false;
}

/** FIFO async lock. */
class Lock {
  private tail: Promise<void> = Promise.resolve();
  acquire(): Promise<() => void> {
    let release!: () => void;
    const next = new Promise<void>((r) => (release = r));
    const ready = this.tail.then(() => release);
    this.tail = this.tail.then(() => next);
    return ready;
  }
}

/** Status byte of the last ReadyForQuery ('Z') in a run of backend messages, if any. */
export function readyStatus(out: Uint8Array): "I" | "T" | "E" | undefined {
  let status: "I" | "T" | "E" | undefined;
  for (let i = 0; i + 5 <= out.length; ) {
    const len = ((out[i + 1] << 24) | (out[i + 2] << 16) | (out[i + 3] << 8) | out[i + 4]) >>> 0;
    if (out[i] === 0x5a && len === 5 && i + 5 < out.length) status = String.fromCharCode(out[i + 5]) as "I" | "T" | "E";
    i += 1 + len;
  }
  return status;
}

export const TENANT_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

export const prefixFor = (env: EngineEnv, tenant: string) => `${(env.BLOBGRES_PREFIX ?? "tenants").replace(/\/+$/, "")}/${tenant}`;

const errorOf = (e: any) => ({
  message: String(e?.message ?? e),
  // Only Postgres SQLSTATE codes (5 characters); other errors carry numeric or library codes.
  code: e instanceof UnknownCommit ? "OUTCOME_UNKNOWN" : typeof e?.code === "string" && /^[0-9A-Z]{5}$/.test(e.code) ? (e.code as string) : undefined,
  detail: e?.detail as string | undefined,
  hint: e?.hint as string | undefined,
  position: e?.position as string | undefined,
  fenced: !(e instanceof UnknownCommit) && (e instanceof FencedError || e?.name === "FencedError") || undefined,
  conflict: e instanceof SessionBusy || e instanceof LimitReached || e instanceof KeyConflict || ((e instanceof ForkError || e?.name === "ForkError") && e.status !== 400) || undefined,
  invalid: e instanceof InvalidSqlRequest || ((e instanceof ForkError || e?.name === "ForkError") && e.status === 400) || undefined,
});

/** LISTEN over HTTP would change the shared session's listens behind the engine's back. */
function refuseListen(sql: string) {
  if (listenOps(sql).length) {
    throw new InvalidSqlRequest("LISTEN and UNLISTEN need a pgwire connection or POST /v1/tenants/:id/listen");
  }
}

const toResult = (r: Results<any>): QueryResult => ({
  rows: r.rows,
  fields: r.fields.map((f) => ({ name: f.name, dataTypeID: f.dataTypeID })),
  affectedRows: r.affectedRows ?? 0,
});

/**
 * One Postgres database (one tenant). PGDATA lives in local SQLite storage; changes replicate to
 * object storage in the background, and with a journal every commit is durable there first.
 */
export class TenantEngine {
  constructor(
    private readonly host: EngineHost,
    private readonly env: EngineEnv,
  ) {}

  private fs?: DOStorageFS;
  private rep: Replicator | null = null;
  private pg?: PGlite;
  /** pgvector parameter serializers, read on the first array parameter. null: read again. */
  private serializers: Serializers | null = null;
  /** Bumped when extensions may have changed: a read that started earlier is not cached. */
  private serializersGen = 0;
  private storageReady?: Promise<void>;
  private pgReady?: Promise<PGlite>;
  private alarmSet = false;
  private retryAfter = 0;
  get booted() { return !!this.pg; }
  get replicationRetryAt() { return this.retryAfter; }
  private bootMs = 0;
  private fencedReason: string | null = null;
  private tier: Fetcher | null = null;
  private journal: Journal | null = null;
  /** Journal records taken but not yet appended (an append failed): sent before anything new. */
  private jBacklog: JournalRecord[] = [];
  private jBusy: Promise<void> | null = null;
  private jAgain: Promise<void> | null = null;
  /** Postgres operations in flight: eviction waits until none are. */
  private active = 0;
  /** One Postgres session: HTTP requests and pgwire cycles take turns; an open wire transaction keeps it. */
  private readonly lock = new Lock();
  private readonly maintenance = new Lock();
  private lastSizeCheck = 0;
  private evictions = 0;
  private evictedBytes = 0;
  /** Listening pgwire connections and HTTP streams. The session listens to their union. */
  private readonly subscribers = new Set<Subscriber>();
  /** HTTP streams (listen and live), ended when the tenant is destroyed. */
  private readonly sinks = new Set<EventSink>();
  /** Notifications from the running operation, delivered once its commit is durable. */
  private notes: Note[] = [];
  /** Pid of the connection whose operation is running (0: HTTP). */
  private sender = 0;
  private readonly lives = new Set<LiveQuery>();
  private liveTimer: ReturnType<typeof setTimeout> | null = null;
  private liveRunning = false;
  private liveDirty = false;
  /** Operations that wrote, counted. */
  private writes = 0;

  /** Open subscriptions (listening connections, HTTP streams): a host keeps the tenant open for these. */
  get subscriptions() {
    return this.subscribers.size + this.lives.size;
  }

  private get tiering(): boolean | undefined {
    const t = this.env.BLOBGRES_TIERING;
    return t === "on" ? true : t === "off" ? false : undefined;
  }

  private get localMaxBytes() {
    return Number(this.env.BLOBGRES_LOCAL_MAX_MB ?? 8192) * MB;
  }

  // ------------------------------------------------------------------ lifecycle

  /**
   * Open local storage, restoring from object storage when this object is empty.
   * Not wrapped in blockConcurrencyWhile (which resets the object after 30s): a multi-GB restore
   * can take longer. Concurrent callers share the same promise instead.
   */
  private ensureStorage(tenant: string): Promise<void> {
    if (!TENANT_RE.test(tenant)) return Promise.reject(new Error(`invalid tenant id "${tenant}"`));
    this.storageReady ??= (async () => {
      const storage = this.host.storage;
      // Before boot the heap is unknown: assume PGlite's 32MB minimum plus shared_buffers.
      const cacheBytes = this.cacheBudget(32 * MB + this.sharedBuffersMB() * MB);
      let codec: ChunkCodec | undefined;
      if ((this.env.BLOBGRES_COMPRESSION ?? "zstd") === "zstd") codec = await createZstdCodec(1, this.host.zstdWasm);
      // With a memory budget the cache shrinks as the heap grows; dirty chunks can't be dropped, so
      // keep their share small.
      const maxDirtyBytes = this.budgetMB() ? Math.min(cacheBytes / 2, 8 * MB) : cacheBytes / 2;
      const fs = new DOStorageFS(storage, { cacheBytes, maxDirtyBytes, codec, onFlush: () => this.scheduleReplication() });
      const bound = fs.getMeta("tenant");
      if (bound && bound !== tenant) throw new Error(`this object holds tenant "${bound}", not "${tenant}"`);
      if (!bound) fs.putMeta("tenant", tenant);
      const store = this.host.store;
      const interrupted = !!fs.getMeta("restore_pending");
      if (interrupted && !store) throw new Error("restore interrupted: reconnect the object store");
      const mode = this.env.BLOBGRES_JOURNAL as JournalMode | undefined;
      if (mode && !store) throw new Error("BLOBGRES_JOURNAL needs object storage");
      if (store) {
        const prefix = prefixFor(this.env, tenant);
        const log = (m: string, x?: Record<string, unknown>) => console.log(`[blobgres ${tenant}] ${m}`, x ?? "");
        this.journal = mode
          ? new Journal(this.host.journalStore ?? store, { prefix, mode, writerId: crypto.randomUUID(), log })
          : null;
        this.rep = new Replicator(fs, store, {
          prefix,
          packBytes: 2 * 2 ** 20,
          tiering: this.tiering,
          journalPosition: this.journal ? () => this.journal!.position : undefined,
          log,
        });
        this.tier = new Fetcher(fs, store);
        if (this.journal) {
          await this.recoverWithJournal(fs, tenant);
        } else if (interrupted || (fs.isEmpty() && await this.rep.remoteExists())) {
          // An empty object must know whether the bucket holds this tenant; if the bucket is
          // unreachable we fail rather than create a fresh database that would diverge.
          await this.restoreFromRemote(fs, tenant);
        }
        try {
          if (!this.journal) await this.rep.open();
        } catch (e) {
          if (e instanceof FencedError) this.fencedReason = e.message;
          // Otherwise (bucket briefly unreachable): keep serving from local storage, which is the
          // primary copy; the next replication step retries the claim.
          else console.error(`[blobgres ${tenant}] could not reach object storage at startup`, String(e));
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
      if (this.rep?.pending && !this.rep.fenced && !this.fencedReason) this.scheduleReplication();
    })().catch((e) => {
      this.storageReady = undefined;
      throw e;
    });
    return this.storageReady;
  }

  /**
   * With a commit journal, local storage is only a cache. Keep it if it is exactly where the
   * journal ends (this host wrote the last record: a restart, or a resumed VM). Otherwise rebuild:
   * restore the last snapshot, then replay the journal records it does not cover. Opening the
   * journal seals it, so a previous host can no longer acknowledge writes.
   */
  private async recoverWithJournal(fs: DOStorageFS, tenant: string) {
    const j = this.journal!;
    const rep = this.rep!;
    if (!fs.isEmpty()) {
      const raw = fs.getMeta("journal_at");
      const at = raw ? (JSON.parse(String(raw)) as { seg: number; size: number; id?: string }) : { seg: -1, size: 0 };
      await j.open(0, undefined, true);
      if (at.id && at.id === j.endBeforeSeal.id && j.endBeforeSeal.seg === at.seg && j.endBeforeSeal.size === at.size) {
        try {
          await rep.open();
          fs.putMeta("journal_at", JSON.stringify(j.end));
          fs.enableJournal();
          return;
        } catch (e) {
          if (!(e instanceof FencedError)) throw e;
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
      hi = rep.committed!.hi;
      from = rep.committed!.journal?.from ?? 0;
    }
    let replayed = 0;
    await j.open(from, (batch) => {
      const records = batch.filter((r) => r.ver > hi);
      if (!records.length) return;
      fs.applyJournal(records);
      replayed += records.length;
    });
    await rep.verifyClaim();
    if (replayed) {
      fs.putMeta("tenant", tenant);
      fs.putMeta("pg_ready", 1);
    }
    console.log(`[blobgres ${tenant}] recovered`, { snapshot: hi, replayed });
    fs.putMeta("journal_at", JSON.stringify(j.end));
    fs.enableJournal();
  }

  /**
   * Make everything flushed so far durable in the journal (group commit: concurrent callers
   * share appends). Without a journal, local storage is durable and this is a no-op.
   */
  private durable(o: { force?: boolean } = {}): Promise<void> {
    if (!this.journal || !this.fs) return Promise.resolve();
    // Nothing a client could have been told is committed (no WAL written, no failed append
    // waiting): skip the round trip. Read-only requests usually end here.
    if (!o.force && !this.jBacklog.length && !this.jBusy && !this.fs.journalNeedsAppend) return Promise.resolve();
    if (this.jBusy) {
      this.jAgain ??= this.jBusy
        .catch(() => {})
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
        if (rec) this.jBacklog.push(rec);
        while (this.jBacklog.length) {
          await j.append(this.jBacklog[0]);
          this.jBacklog.shift();
          fs.putMeta("journal_at", JSON.stringify(j.end));
        }
      } catch (e) {
        if (e instanceof FencedError) this.fencedReason = e.message;
        throw e;
      }
    };
    // Clear only after assigning: run() can finish synchronously (nothing to append), and a
    // `finally` inside it would then run before the assignment and leave jBusy set for good.
    const p = run();
    this.jBusy = p;
    const clear = () => {
      if (this.jBusy === p) this.jBusy = null;
    };
    p.then(clear, clear);
    return p;
  }

  /**
   * Restore into this (empty) object. Lazy when every cut in HEAD is indexed: only chunk locations
   * and the file table come down, plus the small non-relation files Postgres needs to boot.
   */
  private async restoreFromRemote(fs: DOStorageFS, tenant: string) {
    // Lazy only applies to indexed chains (written with tiering on); others restore eagerly.
    const lazy = this.tiering !== false && (this.env.BLOBGRES_LAZY_RESTORE ?? "on") !== "off";
    if (!await this.rep!.restore({ lazy, claimed: !!this.journal }))
      throw new Error("restore interrupted: missing remote base");
    if (lazy && this.tier) await this.tier.fetchAll({ filter: (f) => !f.evictable });
    fs.putMeta("tenant", tenant);
    fs.putMeta("pg_ready", 1);
  }

  private ensurePg(tenant: string): Promise<PGlite> {
    this.pgReady ??= (async () => {
      await this.ensureStorage(tenant);
      const t0 = Date.now();
      // Booting can read relation data that is only in object storage (crash recovery after a
      // lazy restore replays WAL into data pages): fetch what it faulted on and boot again.
      for (let attempt = 0; ; attempt++) {
        this.fs!.takeMisses();
        try {
          // blockConcurrencyWhile resets the whole object if its callback throws: hand the
          // error out as a value and throw it here, where the retry can handle it.
          const r = await this.host.exclusive(() =>
            this.bootPg().then((pg) => ({ pg, error: null }), (error) => ({ pg: null, error })),
          );
          if (r.error) throw r.error;
          const pg = r.pg!;
          this.bootMs = Date.now() - t0;
          this.fitCache(pg);
          // initdb or crash recovery wrote files: make them durable before serving.
          await this.durable({ force: true });
          if (!this.fs!.getMeta("pg_ready")) this.fs!.putMeta("pg_ready", 1);
          this.dropSerializers();
          pg.onNotification((channel, payload) => this.notes.push({ channel, payload, pid: this.sender }));
          // A new instance listens to nothing: take up the subscribers' channels again.
          await this.reconcileListens(pg, true);
          this.pg = pg;
          return pg;
        } catch (e: any) {
          // Drop our reference to the failed instance so its memory can be reclaimed before the
          // next attempt (a Durable Object has 128MB in all).
          this.fs!.releaseInstance();
          const misses = this.fs!.takeMisses();
          if (!misses.length || !this.tier || attempt >= 30) {
            console.error(`[blobgres ${tenant}] boot failed`, String(e?.message ?? e), String(e?.cause?.message ?? e?.cause ?? ""));
            throw e;
          }
          // Replay stops at the first unreadable page, so each round finds one fault. Relations
          // touched by recent WAL are the hot ones: fetch them whole (bounded).
          for (const m of misses) await this.tier.fetchFile(m.fid, 1024);
        }
      }
    })().catch((e) => {
      this.pgReady = undefined;
      throw e;
    });
    return this.pgReady;
  }

  private async bootPg(): Promise<PGlite> {
    const extra = (this.env.BLOBGRES_POSTGRESQL_CONF ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    // With a memory budget, a third goes to shared_buffers. Postgres keeps dirty pages there at 8KB
    // granularity; with 8MB, random writes to an index bigger than that (HNSW inserts, foreign-key
    // locks) evict a page per row and each eviction rewrites a 64KB chunk: 1,000 HNSW inserts at
    // 12k vectors went from 60s and 9,600 chunk writes to 4s and 170.
    const sb = this.sharedBuffersMB();
    if (sb) extra.unshift(`shared_buffers=${sb}MB`);
    return this.host.createPg(this.fs!, extra);
  }

  /**
   * Shut Postgres down and make every commit durable. The next call boots it again. Throws when
   * the journal append failed: those changes are only local, so keep this engine (the next
   * request retries the append) instead of discarding it.
   */
  close() {
    return this.host.exclusive(async () => {
      await this.closePg();
      if (this.journal && this.fs && (this.jBacklog.length || this.fs.journalNeedsAppend)) {
        throw new Error("journal append pending after close");
      }
    });
  }

  /** Shut Postgres down (it checkpoints); the next request boots it again. */
  private async closePg() {
    const pg = this.pg;
    this.pg = undefined;
    this.pgReady = undefined;
    if (pg) await pg.close().catch((e) => console.warn("[blobgres] close failed", String(e)));
    this.fs?.releaseInstance();
    await this.durable({ force: true }).catch((e) => console.warn("[blobgres] journal append after close failed", String(e)));
  }

  /**
   * Run a Postgres operation; when it faulted on chunks that live only in object storage, fetch
   * them and run it again. Each retry fetches more (readahead widens on sequential access), so a
   * cold scan converges in a few rounds.
   */
  private async withFaults<T>(tenant: string, fn: (pg: PGlite) => Promise<T>, o: { replay?: boolean; quiet?: boolean } = {}): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      this.active++;
      let notes: Note[] = [];
      try {
        // Lock first: a pgwire transaction may hold the session, and Postgres must not be swapped
        // between taking a reference to it and using it.
        const release = await this.lock.acquire();
        let v: T;
        try {
          if (this.lease) throw new SessionBusy();
          const pg = await this.writable(tenant);
          this.fs!.takeMisses();
          const flushes = this.fs!.stats.flushes;
          let completed = false;
          try {
            v = await fn(pg);
            completed = true;
          } finally {
            const idle = await this.ensureIdle(pg);
            if (!idle && completed) throw new InvalidSqlRequest("HTTP cannot leave a transaction open");
          }
          // PGlite skips its sync after the COMMIT of pg.transaction(): without this, a transaction
          // would sit in memory until the next query, and be lost if the object were evicted first.
          this.fs!.flush(true);
          this.fitCache(pg);
          // Live reruns are read-only: only other operations' writes schedule them.
          if (!o.quiet && this.fs!.stats.flushes !== flushes) this.wrote();
        } finally {
          notes = this.takeNotes();
          release();
        }
        // Acknowledge only once the commit is durable (a no-op without a journal).
        await this.durable();
        this.deliver(notes);
        return v;
      } catch (e) {
        this.deliver(notes);
        if (e instanceof FencedError) throw e;
        const misses = this.fs?.takeMisses() ?? [];
        if (!misses.length || !this.tier || attempt >= 200) throw e;
        await this.tier.fetchMisses(misses);
        if (o.replay === false) {
          // Not safe to resend blindly: part of it may have committed before the fault.
          throw new Error(
            `${String((e as any)?.message ?? e)} (cold data has now been fetched; statements before the failure that committed ` +
              `stay committed, so check before sending the request again)`,
          );
        }
      } finally {
        this.active--;
      }
    }
  }

  private budgetMB(): number | undefined {
    const mb = this.host.memoryBudgetMB ? this.host.memoryBudgetMB() : Number(this.env.BLOBGRES_MEMORY_MB);
    return mb && mb > 0 ? mb : undefined;
  }

  /** shared_buffers set from the memory budget at boot (0 without a budget or when the conf sets it). */
  private sharedBuffersMB(): number {
    const budget = this.budgetMB();
    if (!budget || /(^|,)\s*shared_buffers/.test(this.env.BLOBGRES_POSTGRESQL_CONF ?? "")) return 0;
    return Math.floor(budget / 3);
  }

  /** Resize the chunk cache to the current memory share (the host calls this when tenants open or close). */
  refitCache() {
    if (!this.fs || !this.budgetMB()) return;
    if (this.pg) this.fitCache(this.pg);
    else this.fs.setCacheBytes(this.cacheBudget(32 * MB + this.sharedBuffersMB() * MB));
  }

  /** Chunk cache size for a WASM heap of `heap` bytes. */
  private cacheBudget(heap: number): number {
    const cap = this.env.BLOBGRES_CACHE_MB ? Number(this.env.BLOBGRES_CACHE_MB) * MB : Infinity;
    const budget = this.budgetMB();
    if (!budget) return Number.isFinite(cap) ? cap : 16 * MB;
    return Math.min(cap, Math.max(16 * MB, budget * MB - heap));
  }

  private fitCache(pg: PGlite) {
    if (!this.budgetMB()) return;
    const heap = (pg as any)?.mod?.HEAPU8?.byteLength;
    if (!heap) return;
    const want = this.cacheBudget(heap);
    if (want !== this.fs!.cacheBytes) this.fs!.setCacheBytes(want);
  }

  private async writable(tenant: string) {
    await this.ensureStorage(tenant);
    const reason = this.fencedReason ?? this.rep?.fenced;
    if (reason) throw new FencedError(`database is fenced: ${reason}`);
    return this.ensurePg(tenant);
  }

  private scheduleReplication(delayMs?: number) {
    if (!this.rep || this.alarmSet) return;
    this.alarmSet = true;
    const delay = delayMs ?? Number(this.env.BLOBGRES_REPLICATION_DELAY_MS ?? 2000);
    this.host.schedule(delay);
  }

  /** The alarm: replicate, evict, prefetch. */
  async tick() {
    const release = await this.maintenance.acquire();
    try {
      await this.tickOnce();
    } finally {
      release();
    }
  }

  private async tickOnce() {
    this.alarmSet = false;
    this.retryAfter = 0;
    let tenant: unknown = this.fs?.getMeta("tenant");
    if (!tenant) {
      try {
        tenant = this.host.storage.sql.exec<{ v: unknown }>(`SELECT v FROM fs_meta WHERE k='tenant'`).toArray()[0]?.v;
      } catch {
        return; // nothing stored here (destroyed or never used): a stray alarm
      }
    }
    if (!tenant) return;
    await this.ensureStorage(String(tenant));
    if (!this.rep || this.rep.fenced) return;
    try {
      // Short slices: requests queued behind this alarm run between slices.
      const slice = Number(this.env.BLOBGRES_REPLICATION_SLICE_MS ?? 300);
      const r = await this.rep.step({ budgetMs: slice });
      // Snapshot committed: journal segments before its replay point are no longer needed.
      if (r.committed !== undefined && this.journal) {
        await this.journal.trim(this.rep.committed?.journal?.from ?? 0).catch((e) => console.warn("journal trim failed", String(e)));
      }
      if (!this.fs!.openCut) await this.maybeEvict();
      if (!r.more && !this.rep.pending && (this.env.BLOBGRES_PREFETCH ?? "off") === "on") await this.prefetch(slice);
      if (r.more || this.rep.pending) this.scheduleReplication(r.more ? 0 : undefined);
    } catch (e) {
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
  private async maybeEvict(force?: number) {
    const fs = this.fs;
    if (!fs || !this.rep || fs.openCut || (!fs.tiered && force === undefined)) return { freed: 0, chunks: 0 };
    if (force === undefined) {
      // Scan (billed per row read on Cloudflare) only when the bound says the watermark is near.
      if (fs.storedBytesAtMost() <= this.localMaxBytes) return { freed: 0, chunks: 0 };
      if (Date.now() - this.lastSizeCheck < 30_000) return { freed: 0, chunks: 0 };
      this.lastSizeCheck = Date.now();
      const local = fs.storedBytes();
      if (local <= this.localMaxBytes) return { freed: 0, chunks: 0 };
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
      } catch (e) {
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

  private async closeAndEvict(fs: DOStorageFS, rep: Replicator, bytes: number) {
    {
      // Postgres's shared buffers may hold pages of chunks we drop and write them back later
      // without reading first; close it so every later access goes through a read (and faults).
      await this.closePg();
      // Closing checkpoints, which writes pages; only committed chunks can go, so ship those first.
      const t0 = Date.now();
      while ((rep.pending || fs.openCut) && Date.now() - t0 < 15_000) await rep.step({ budgetMs: 5_000 });
      if (fs.openCut) return { freed: 0, chunks: 0 };
      return fs.evict(bytes);
    }
  }

  /** Pull remote data back while idle and under the watermark (after a lazy restore or fork). */
  private async prefetch(budgetMs: number) {
    const fs = this.fs;
    if (!fs?.tiered || !this.tier || fs.openCut) return;
    if (fs.storedBytesAtMost() > this.localMaxBytes / 2 && fs.storedBytes() > this.localMaxBytes / 2) return;
    const r = await this.tier.fetchAll({ budgetMs, maxBytes: 32 * MB });
    if (r.more) this.scheduleReplication(1000);
  }

  // ------------------------------------------------------------------ RPC API

  private async run<T>(fn: () => Promise<T>): Promise<RpcResult<T>> {
    try {
      if (this.lease) throw new SessionBusy();
      return { ok: true, result: await fn() };
    } catch (e) {
      return { ok: false, error: errorOf(e) };
    }
  }

  private dropSerializers() {
    this.serializers = null;
    this.serializersGen++;
  }

  /** Serializers for a statement's params, or undefined when none is an array. */
  private async vectorParams(params: unknown[], read: () => Promise<Serializers>): Promise<Serializers | undefined> {
    if (!hasArrayParam(params)) return undefined;
    if (this.serializers) return this.serializers;
    const gen = this.serializersGen;
    const serializers = await read();
    // Requests interleave: a CREATE/DROP EXTENSION may have finished while this read waited.
    if (gen === this.serializersGen) this.serializers = serializers;
    return serializers;
  }

  /** Sync reports the actual transaction state even on SQL errors. Keep the session lock until idle. */
  private async ensureIdle(pg: PGlite) {
    try {
      if (readyStatus(pg.execProtocolRawSync(SYNC)) === "I") return true;
      if (readyStatus(pg.execProtocolRawSync(simpleQuery("ROLLBACK"))) === "I") return false;
    } catch {
      // An unresponsive backend cannot be handed off to another request.
    }
    await this.closePg();
    throw new Error("lost Postgres session while checking transaction status");
  }

  query(tenant: string, sql: string, params: unknown[] = [], opts: { rowMode?: RowMode } = {}) {
    return this.run(async () => {
      validateSql(sql);
      refuseListen(sql);
      // Read in its own withFaults: a fault there must not replay the statement.
      const serializers = await this.vectorParams(params, () => this.withFaults(tenant, vectorSerializers));
      try {
        return await this.withFaults(tenant, async (pg) =>
          toResult(await pg.query(sql, params, { rowMode: opts.rowMode ?? "object", parsers: DRIVER_PARSERS, serializers })),
          { replay: replayable(sql) },
        );
      } finally {
        if (TOUCHES_EXTENSIONS.test(sql)) this.dropSerializers();
      }
    });
  }

  exec(tenant: string, sql: string) {
    return this.run(() => {
      validateSql(sql, true);
      refuseListen(sql);
      return this.withFaults(tenant, async (pg) => {
        try {
          return (await pg.exec(sql, { parsers: DRIVER_PARSERS })).map(toResult);
        } finally {
          if (TOUCHES_EXTENSIONS.test(sql)) this.dropSerializers();
        }
      }, { replay: replayable(sql) });
    });
  }

  transaction(tenant: string, statements: Statement[], opts: TransactionOptions = {}) {
    return this.run(async () => {
      const { idempotencyKey: key, rowMode = "object" } = opts;
      if (key !== undefined && (typeof key !== "string" || !key.trim() || key.length > 256 || key.includes("\0"))) {
        throw new InvalidSqlRequest("idempotencyKey must be a nonempty string up to 256 characters");
      }
      if (rowMode !== "object" && rowMode !== "array") throw new InvalidSqlRequest("invalid rowMode");
      for (const s of statements) (validateSql(s.sql), refuseListen(s.sql));
      const digest = key && await batchDigest(statements, rowMode);
      return this.withFaults(tenant, async (pg) => {
        try {
          return await pg.transaction(async (tx) => {
            if (key) {
              await tx.exec(`CREATE SCHEMA IF NOT EXISTS blobgres_internal;
                CREATE TABLE IF NOT EXISTS blobgres_internal.transactions (
                  request_key text PRIMARY KEY, digest text NOT NULL, result text NOT NULL
                )`);
              const { rows } = await tx.query<{digest: string; result: string}>(
                "SELECT digest, result FROM blobgres_internal.transactions WHERE request_key = $1", [key]);
              if (rows.length) {
                if (rows[0].digest !== digest) throw new KeyConflict("idempotencyKey already used for a different batch");
                return JSON.parse(rows[0].result) as QueryResult[];
              }
            }
            const out: QueryResult[] = [];
            for (const s of statements) {
              const params = s.params ?? [];
              // Read inside the transaction: an earlier statement in it may have created the types.
              const serializers = await this.vectorParams(params, () => vectorSerializers(tx));
              out.push(toResult(await tx.query(s.sql, params, { rowMode, parsers: DRIVER_PARSERS, serializers })));
              if (TOUCHES_EXTENSIONS.test(s.sql)) this.dropSerializers();
            }
            if (key) {
              await tx.query("INSERT INTO blobgres_internal.transactions(request_key, digest, result) VALUES ($1, $2, $3)",
                [key, digest, JSON.stringify(out)]);
            }
            return out;
          });
        } finally {
          // A rollback discards types read inside the transaction.
          if (statements.some((s) => TOUCHES_EXTENSIONS.test(s.sql))) this.dropSerializers();
        }
      });
    });
  }

  private lease?: WireSession;

  /** Reserve before awaiting, then drain calls already inside the maintenance and SQL locks. */
  async wireLease(tenant: string, s: WireSession, sql: string): Promise<RpcResult<QueryResult>> {
    if (this.lease) return { ok: false, error: errorOf(new SessionBusy()) };
    this.lease = s;
    const release = await this.maintenance.acquire();
    const resume = await this.lock.acquire();
    this.active++;
    try {
      if (this.pg) await this.closePg();
      const pg = await this.writable(tenant);
      s.pg = pg;
      return { ok: true, result: toResult(await pg.query(sql)) };
    } catch (e) {
      this.lease = undefined;
      this.active--;
      return { ok: false, error: errorOf(e) };
    } finally {
      resume();
      release();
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
  async wire(tenant: string, s: WireSession, bytes: Uint8Array, o: { replay: boolean; named: string[]; stateful?: boolean }): Promise<Uint8Array> {
    for (let attempt = 0; ; attempt++) {
      if (this.lease && this.lease !== s) throw new SessionBusy();
      if (this.lease === s && s.pg !== this.pg) throw new SessionLostError("Postgres restarted. Reconnect to reserve a new session.");
      const inTransaction = !!s.release;
      if (!s.release) {
        s.release = await this.lock.acquire();
        this.active++;
      }
      let pg: PGlite;
      try {
        pg = await this.writable(tenant);
      } catch (e) {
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
      const ops = s.notify && /listen/i.test(text) ? messagesSql(bytes).flatMap(listenOps) : [];
      this.fs!.takeMisses();
      const flushes = this.fs!.stats.flushes;
      // A throw leaves the session in an unknown state: keep the lock; the connection is closed
      // and wireClose rolls back.
      this.sender = s.pid ?? 0;
      let out: Uint8Array;
      try {
        out = await pg.execProtocolRaw(bytes);
      } finally {
        this.sender = 0;
      }
      this.fs!.flush(true);
      this.fitCache(pg);
      const ready = readyStatus(out);
      if (ready) s.status = ready;
      const failed = hasError(out);
      const misses = failed ? this.fs!.takeMisses() : [];
      if (misses.length && ready === "I" && o.named.length) {
        for (const n of o.named) await pg.execProtocolRaw(closeStatement(n)).catch(() => {});
      }
      if (ops.length) (s.listenPending ??= []).push(...ops);
      if (failed) s.listenFailed = true;
      if (ready === "I") {
        const pending = s.listenPending;
        const committed = !s.listenFailed && lastCommandTag(out) !== "ROLLBACK";
        s.listenPending = undefined;
        s.listenFailed = false;
        if (pending) {
          if (committed) this.applyListens(Object.assign(s, { channels: s.channels ?? new Set<string>() }) as WireSession & Subscriber, pending);
          // The cycle changed the session's listens directly; put back what others listen to.
          await this.reconcileListens(pg).catch((e) => console.warn("[blobgres] LISTEN reconcile failed", String(e)));
        }
      }
      const notes = this.takeNotes();
      if (this.fs!.stats.flushes !== flushes) this.wrote();
      if (ready === "I") this.endWire(s);
      if (TOUCHES_EXTENSIONS.test(text)) this.dropSerializers();
      try {
        await this.durable();
      } finally {
        this.deliver(notes);
      }
      if (misses.length && this.tier && attempt < 200) {
        await this.tier.fetchMisses(misses);
        if (o.replay && before === "I" && ready === "I") continue;
      }
      return stripNotifications(out);
    }
  }

  /**
   * A pgwire connection closed: end whatever it left open (an unfinished extended-protocol
   * cycle, a transaction), drop its named statements, and free the session.
   */
  async wireClose(tenant: string, s: WireSession, statements: string[]) {
    this.subscribers.delete(s as WireSession & Subscriber);
    s.channels?.clear();
    if (this.lease === s) {
      try {
        // Closing the backend also removes session settings, prepared statements, locks,
        // temporary objects and any other state a SQL-level reset could leave behind.
        if (s.pg === this.pg) {
          if (s.release) await this.pg?.execProtocolRaw(CLOSE_CYCLE).catch(() => {});
          await this.closePg();
        }
      } finally {
        this.endWire(s);
        this.active--;
        this.lease = undefined;
      }
      return;
    }
    if (!s.release && (!statements.length || !s.pg || s.pg !== this.pg)) return;
    if (!s.release) {
      s.release = await this.lock.acquire();
      this.active++;
    }
    try {
      const pg = await this.writable(tenant);
      // Statements prepared in an instance that has since stopped are already gone.
      if (s.pg !== pg) statements = [];
      // Executing a portal that doesn't exist errors, so the Sync after it aborts an implicit
      // transaction left by a Flush without its Sync; an explicit one then needs ROLLBACK.
      const ready = readyStatus(await pg.execProtocolRaw(CLOSE_CYCLE).catch(() => new Uint8Array()));
      if (ready !== "I") await pg.execProtocolRaw(simpleQuery("ROLLBACK")).catch(() => {});
      for (const n of statements) await pg.execProtocolRaw(closeStatement(n)).catch(() => {});
      this.fs!.flush(true);
      s.status = "I";
    } finally {
      this.endWire(s);
    }
  }

  // ------------------------------------------------------------------ LISTEN/NOTIFY, live queries

  private takeNotes() {
    const n = this.notes;
    this.notes = [];
    return n;
  }

  private deliver(notes: Note[]) {
    for (const n of notes) {
      for (const sub of this.subscribers) {
        if (!sub.channels.has(n.channel)) continue;
        try {
          sub.notify(n.channel, n.payload, n.pid);
        } catch (e) {
          console.warn("[blobgres] notification delivery failed", String(e));
        }
      }
    }
  }

  private applyListens(sub: Subscriber, ops: ListenOp[]) {
    for (const op of ops) {
      if (op.op === "listen") sub.channels.add(op.channel);
      else if (op.op === "unlisten") sub.channels.delete(op.channel);
      else sub.channels.clear();
    }
    if (sub.channels.size) this.subscribers.add(sub);
    else this.subscribers.delete(sub);
  }

  /** Make the session listen to exactly the subscribers' channels. Call with the session lock held. */
  private async reconcileListens(pg: PGlite, fresh = false) {
    const want = new Set<string>();
    for (const sub of this.subscribers) for (const c of sub.channels) want.add(c);
    if (fresh && !want.size) return;
    const have = fresh
      ? new Set<string>()
      : new Set((await pg.query<{ c: string }>("select pg_listening_channels() c")).rows.map((r) => r.c));
    const sql = [
      ...[...want].filter((c) => !have.has(c)).map((c) => `LISTEN ${quoteIdent(c)}`),
      ...[...have].filter((c) => !want.has(c)).map((c) => `UNLISTEN ${quoteIdent(c)}`),
    ];
    if (sql.length) await pg.exec(sql.join(";"));
  }

  /**
   * Stream notifications on `channels` as server-sent events. `ready` is sent once the session
   * listens, so a NOTIFY sent after it arrives.
   */
  listen(tenant: string, channels: string[]): Promise<RpcResult<ReadableStream<Uint8Array>>> {
    return this.run(async () => {
      if (!Array.isArray(channels) || !channels.length || channels.length > 100 || !channels.every(validChannel)) {
        throw new InvalidSqlRequest('"channels" must be 1 to 100 channel names of at most 63 bytes');
      }
      const sub: Subscriber = { channels: new Set(channels), notify: (channel, payload) => sink.send("notification", { channel, payload }) };
      const { stream, sink } = eventStream(() => {
        this.subscribers.delete(sub);
        this.sinks.delete(sink);
      });
      this.sinks.add(sink);
      try {
        await this.withFaults(tenant, async (pg) => {
          if (sink.closed) return;
          this.subscribers.add(sub);
          await this.reconcileListens(pg);
        }, { quiet: true });
      } catch (e) {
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
  live(tenant: string, q: { sql: string; params?: unknown[]; rowMode?: RowMode }): Promise<RpcResult<ReadableStream<Uint8Array>>> {
    return this.run(async () => {
      const { sql, params = [], rowMode = "object" } = q ?? ({} as typeof q);
      validateSql(sql);
      refuseListen(sql);
      if (!Array.isArray(params)) throw new InvalidSqlRequest("Expected an array of parameters");
      if (rowMode !== "object" && rowMode !== "array") throw new InvalidSqlRequest("invalid rowMode");
      const max = Number(this.env.BLOBGRES_LIVE_MAX ?? 100);
      if (this.lives.size >= max) throw new LimitReached(`live query limit reached (${max} per database, BLOBGRES_LIVE_MAX)`);
      const lq: LiveQuery = { tenant, sql, params, rowMode, sink: undefined as unknown as EventSink };
      const { stream, sink } = eventStream(() => {
        this.lives.delete(lq);
        this.sinks.delete(sink);
      });
      lq.sink = sink;
      const writes = this.writes;
      let first: QueryResult;
      try {
        first = await this.runLive(lq);
      } catch (e) {
        sink.close();
        throw e;
      }
      lq.digest = await digestOf(first);
      this.lives.add(lq);
      this.sinks.add(sink);
      sink.send("rows", first);
      // A commit between the first run and now would otherwise go unseen.
      if (this.writes !== writes) this.wrote();
      return stream;
    });
  }

  private async runLive(q: LiveQuery): Promise<QueryResult> {
    const serializers = await this.vectorParams(q.params, () => this.withFaults(q.tenant, vectorSerializers, { quiet: true }));
    return this.withFaults(q.tenant, (pg) =>
      pg.transaction(async (tx) => {
        await tx.exec("SET TRANSACTION READ ONLY");
        return toResult(await tx.query(q.sql, q.params, { rowMode: q.rowMode, parsers: DRIVER_PARSERS, serializers }));
      }),
      { quiet: true },
    );
  }

  /** Something was committed: rerun live queries after the debounce. */
  private wrote(delayMs = Number(this.env.BLOBGRES_LIVE_DEBOUNCE_MS ?? 50)) {
    this.writes++;
    if (!this.lives.size) return;
    this.liveDirty = true;
    if (this.liveRunning || this.liveTimer) return;
    this.liveTimer = setTimeout(() => void this.rerunLive(), delayMs);
  }

  private async rerunLive() {
    this.liveTimer = null;
    if (this.liveRunning) return;
    this.liveRunning = true;
    let busy = false;
    try {
      while (this.liveDirty && !busy) {
        this.liveDirty = false;
        for (const q of [...this.lives]) {
          if (q.sink.closed) continue;
          try {
            const r = await this.runLive(q);
            const d = await digestOf(r);
            if (d !== q.digest && !q.sink.closed) {
              q.digest = d;
              q.sink.send("rows", r);
            }
          } catch (e) {
            // An exclusive pgwire lease holds the session: try again shortly.
            if (e instanceof SessionBusy) busy = true;
            else q.sink.close(errorOf(e));
          }
        }
      }
    } finally {
      this.liveRunning = false;
      if (busy) this.liveDirty = true;
      if (this.liveDirty && this.lives.size && !this.liveTimer) {
        this.liveTimer = setTimeout(() => void this.rerunLive(), busy ? 1000 : 0);
      }
    }
  }

  private endWire(s: WireSession) {
    if (!s.release) return;
    s.release();
    s.release = null;
    this.active--;
  }

  /** Keep destructive lifecycle changes out of replication steps and active sessions. */
  private maintain<T>(fn: () => Promise<T>, stopQueries = false) {
    return this.run(async () => {
      const release = await this.maintenance.acquire();
      const resume = stopQueries ? await this.lock.acquire() : undefined;
      try {
        if (this.lease) throw new SessionBusy();
        return await fn();
      } finally {
        resume?.();
        release();
      }
    });
  }

  status(tenant: string) {
    return this.maintain(async (): Promise<TenantStatus> => {
      await this.ensureStorage(tenant);
      const pg = this.pg;
      let dbSize: number | null = null;
      if (pg) {
        const release = await this.lock.acquire();
        try {
          dbSize = Number((await pg.query<{ s: string }>(`select pg_database_size(current_database())::text s`)).rows[0].s);
        } finally {
          release();
        }
      }
      const fetch = this.tier?.stats;
      return {
        tenant,
        booted: !!pg,
        subscriptions: this.subscriptions,
        wasmHeapBytes: (pg as any)?.mod?.HEAPU8?.byteLength ?? null,
        cacheBytes: this.fs?.cacheBytes ?? null,
        bootMs: this.bootMs,
        databaseBytes: dbSize,
        storedBytes: this.fs!.storedBytes(),
        fs: this.fs!.stats,
        billedRows: this.host.storage.billing ? { ...this.host.storage.billing } : null,
        fenced: this.fencedReason ?? this.rep?.fenced ?? null,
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
              remoteChunks: this.fs!.remoteChunkCount(),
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
  replicate(tenant: string, opts: { base?: boolean; detach?: boolean } = {}) {
    return this.maintain(async () => {
      await this.ensureStorage(tenant);
      if (!this.rep) throw new Error("replication is not configured (set BUCKET or S3_* bindings)");
      this.pg && (await this.pg.syncToFs());
      // A cut already in flight finishes first; the requested base comes after it.
      while (this.rep.status().shipping) await this.rep.step({ budgetMs: 25_000 });
      let r = await this.rep.step({ budgetMs: 25_000, forceBase: opts.base, detach: opts.detach });
      while (r.more && this.rep.status().shipping) r = await this.rep.step({ budgetMs: 25_000 });
      return this.rep.status();
    });
  }

  /**
   * Evict cold data now (admin/testing): commits pending changes, then drops up to `bytes`
   * (default: everything eligible) of committed chunks from local storage.
   */
  evict(tenant: string, opts: { bytes?: number } = {}) {
    return this.maintain(async () => {
      await this.ensureStorage(tenant);
      if (!this.rep) throw new Error("tiering needs replication (set BUCKET or S3_* bindings)");
      this.pg && (await this.pg.syncToFs());
      for (let i = 0; this.rep.pending || this.rep.status().shipping; i++) {
        if (i > 10_000) throw new Error("replication did not catch up; try again");
        await this.rep.step({ budgetMs: 25_000 });
      }
      while (this.active > 0) await new Promise((r) => setTimeout(r, 10));
      return this.maybeEvict(opts.bytes ?? Number.MAX_SAFE_INTEGER);
    });
  }

  collectGarbage(tenant: string, opts: { minAgeMs?: number } = {}) {
    return this.maintain(async () => {
      await this.ensureStorage(tenant);
      if (!this.rep) throw new Error("replication is not configured");
      return this.rep.collectGarbage(opts);
    });
  }

  /**
   * Fork this tenant into a new one (`to`), sharing data by reference. `at` picks a version from
   * history(); default is the current state, which is replicated first so the fork includes
   * every write acknowledged so far.
   */
  fork(tenant: string, to: string, opts: { at?: number; operationId?: string } = {}) {
    return this.maintain(async () => {
      if (!TENANT_RE.test(tenant)) throw new Error(`invalid tenant id "${tenant}"`);
      if (!TENANT_RE.test(to)) throw new Error(`invalid tenant id "${to}"`);
      if (to === tenant) throw new ForkError("cannot fork a tenant onto itself", 400);
      const store = this.host.store;
      if (!store) throw new Error("forking needs replication (set BUCKET or S3_* bindings)");
      let atLeast: number | undefined;
      // On a cold journal host even the first base may still be entirely in the log.
      if (opts.at === undefined && (this.env.BLOBGRES_JOURNAL || this.fs || !this.localIsEmpty())) {
        await this.ensureStorage(tenant);
        const rep = this.rep!;
        if (this.fencedReason ?? rep.fenced) throw new FencedError(`database is fenced: ${this.fencedReason ?? rep.fenced}`);
        // A checkpoint first: the fork then starts with (almost) no crash recovery to run, which
        // matters because the fork boots lazily and recovery would fault on cold pages.
        if (this.pg) await this.withFaults(tenant, (pg) => pg.exec("CHECKPOINT"));
        await this.pg?.syncToFs();
        // Wait for every write acknowledged before this call, not for writes that keep arriving.
        const target = this.fs!.lastChangeVersion;
        for (let i = 0; rep.status().lastHi < target || rep.status().shipping; i++) {
          if (i > 10_000) throw new Error("replication did not catch up; try again");
          await rep.step({ budgetMs: 25_000 });
        }
        atLeast = target;
      }
      const r = await forkDatabase(store, { fromPrefix: prefixFor(this.env, tenant), toPrefix: prefixFor(this.env, to), at: opts.at, atLeast, operationId: opts.operationId });
      return { tenant: to, from: tenant, version: r.hi };
    });
  }

  /** Versions of this tenant that can be forked from (point-in-time), oldest first. Reads HEAD only. */
  history(tenant: string) {
    return this.maintain(async () => {
      if (!TENANT_RE.test(tenant)) throw new Error(`invalid tenant id "${tenant}"`);
      const store = this.host.store;
      if (!store) throw new Error("history needs replication (set BUCKET or S3_* bindings)");
      const prefix = prefixFor(this.env, tenant);
      const forks = (await livePins(store, prefix)).map((p) => p.child.split("/").pop()!);
      return { versions: await readHistory(store, prefix), forks };
    });
  }

  /** True when this object's storage holds no database (never used, or destroyed). */
  private localIsEmpty(): boolean {
    try {
      const r = this.host.storage.sql.exec<{ c: number }>(`SELECT COUNT(*) AS c FROM fs_node`).toArray()[0];
      return !r || Number(r.c) <= 1;
    } catch {
      return true; // table does not exist yet
    }
  }

  /**
   * Permanently delete this tenant: local storage and every object under its bucket prefix.
   * `confirm` must equal the tenant id.
   */
  destroy(tenant: string, confirm: string) {
    return this.maintain(async () => {
      if (confirm !== tenant) throw new Error(`refusing to destroy: pass confirm="${tenant}"`);
      if (!TENANT_RE.test(tenant)) throw new Error(`invalid tenant id "${tenant}"`);
      // Deliberately not ensureStorage(): that could restore the whole database just to delete it.

      let deleted = 0;
      const store = this.host.store;
      if (store) {
        const base = prefixFor(this.env, tenant);
        const prefix = `${base}/`;
        const refuse = (forks: string[]) =>
          new ForkError(
            `refusing to destroy: forks still read this database's data (${forks.join(", ")}). ` +
              `Destroy them, or detach each (client.detach() / POST /replicate { "detach": true }).`,
          );
        const forks = (await livePins(store, base)).map((p) => p.child.split("/").pop()!);
        if (forks.length) throw refuse(forks);
        await this.closePg();
        const headObj = await store.get(`${prefix}HEAD`);
        // HEAD first: once it is gone the tenant no longer exists and no new fork can start from it.
        if (headObj) await store.delete([`${prefix}HEAD`]);
        // A fork created between the check and the delete would point at data we are about to
        // remove: put HEAD back and refuse.
        const late = (await livePins(store, base)).map((p) => p.child.split("/").pop()!);
        if (late.length) {
          if (headObj) {
            const restored = await store.put(`${prefix}HEAD`, headObj.body, { ifNoneMatch: "*" });
            if (restored && this.rep) await this.rep.open();
          }
          throw refuse(late);
        }
        // If this database is itself a fork, release the pins it holds on its sources.
        const pins = headObj ? ((JSON.parse(new TextDecoder().decode(headObj.body)) as Head).parent?.pins ?? []) : [];
        if (pins.length) await store.delete(pins);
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
      } else {
        await this.closePg();
      }
      await this.host.wipe();
      for (const sink of [...this.sinks]) sink.close({ message: "database destroyed" });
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
      this.alarmSet = false;
      return { destroyed: tenant, objectsDeleted: deleted };
    }, true);
  }

  /**
   * Throw away local state and restore from object storage. Use after a fencing event to make
   * this object follow the copy in the bucket.
   */
  resetFromRemote(tenant: string) {
    return this.maintain(async () => {
      await this.ensureStorage(tenant);
      if (!this.rep) throw new Error("replication is not configured");
      await this.closePg().catch(() => {});
      if (!this.journal && !(await this.rep.remoteExists())) throw new Error("nothing to restore: no HEAD in object storage");
      try {
        if (this.journal) {
          this.jBacklog = [];
          this.fs!.wipe();
          this.fs!.putMeta("tenant", tenant);
          await this.recoverWithJournal(this.fs!, tenant);
        } else {
          await this.restoreFromRemote(this.fs!, tenant);
          await this.rep.open();
        }
        this.fencedReason = null;
        return this.rep.status();
      } catch (e) {
        // A partial image must never be treated as a new tenant. Reopen from
        // persistent state on the next call, including after a process restart.
        this.storageReady = undefined;
        this.fs = undefined;
        this.rep = null;
        this.tier = null;
        this.journal = null;
        throw e;
      }
    }, true);
  }
}
