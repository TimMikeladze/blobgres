import { BaseFilesystem, type FsStats } from "@electric-sql/pglite/basefs";
import { type SyncStorage } from "./storage.js";
import { type ChunkCodec } from "./codec.js";
/**
 * A PGlite filesystem that keeps PGDATA in SQLite (Cloudflare Durable Object storage),
 * so databases can be far larger than the isolate's memory.
 *
 * Layout
 *   fs_node(path, fid, mode, size, mtime)   one row per file/dir, paths relative to PGDATA
 *   fs_chunk(fid, idx, ver, data)           64KB chunks of file content, keyed by stable file id
 *   fs_cow(fid, idx, ver, data)             copy-on-write saves while a replication cut is shipping
 *   fs_meta(k, v)                           counters + replication state
 *
 * Durability & ordering
 *   Writes land in an in-memory chunk cache. `flush()` writes dirty chunks and nodes in one
 *   SQLite transaction, so storage always holds a crash-consistent image of PGDATA. The sync
 *   after each query persists WAL and may leave data-file chunks dirty (deferDataWrites):
 *   storage then holds WAL that is ahead of the data pages, which is exactly what Postgres
 *   recovers from (WAL before data is preserved; pages are never torn because a page never
 *   spans chunks). Metadata operations (unlink/rename/truncate) and cuts flush everything
 *   first, so on-disk state follows program order.
 *
 * Billing (Cloudflare charges per SQLite row written, index entries included)
 *   A commit writes one row: the WAL chunk. No secondary index on fs_chunk, mtime-only node
 *   changes stay in memory, and data pages written back by Postgres coalesce in the cache.
 *
 * Replication cuts
 *   Every chunk row carries `ver`, the value of a counter at the time it was flushed.
 *   `beginCut()` flushes, then bumps the counter: chunks with ver in (lo, hi] form a consistent
 *   delta. While a cut is open, any chunk in that range that is about to be overwritten or
 *   deleted is first copied to fs_cow, so the cut can be streamed out across many awaits.
 *   There is no index on ver: incremental cuts read the chunks noted as written since the last
 *   cut (`written`); the first cut after load or a restore scans fs_chunk instead.
 */
export declare const CHUNK_SIZE: number;
export interface FsNode {
    path: string;
    fid: number;
    mode: number;
    size: number;
    mtime: number;
}
export interface CutInfo {
    lo: number;
    hi: number;
    nodes: FsNode[];
}
export interface CutChunk {
    fid: number;
    idx: number;
    ver: number;
    data: Uint8Array;
}
export interface DOStorageFSOptions {
    /** Max bytes of chunk cache (clean + dirty). Default 16MB. */
    cacheBytes?: number;
    /** Flush mid-query once this many bytes are dirty. Default 8MB. */
    maxDirtyBytes?: number;
    /** Called after every flush that persisted changes. */
    onFlush?: () => void;
    /**
     * Let the sync after each query persist only WAL (default true). Data pages wait, coalescing
     * repeated write-backs of the same chunk, until a checkpoint completes, the dirty limit is hit,
     * or a metadata operation or replication cut flushes everything. Safe because Postgres writes
     * WAL before the pages it covers and redoes them from the last checkpoint after a crash.
     */
    deferDataWrites?: boolean;
    /** Compress chunks at rest (e.g. createZstdCodec()). Can be added to an existing database. */
    codec?: ChunkCodec;
    debug?: boolean;
}
/** A chunk location moved to a new file id by truncate(), carried by the journal. */
export interface JournalLoc {
    fid: number;
    idx: number;
    ver: number;
    key: string;
    off: number;
    len: number;
    fmt: number;
}
/** One journal record: the state of everything that changed since the previous record. */
export interface JournalRecord {
    /** Filesystem version when taken. Records with ver <= a snapshot's hi are covered by it. */
    ver: number;
    /** Chunk format of `chunks`. */
    fmt: number;
    nextFid: number;
    chunks: CutChunk[];
    nodes: FsNode[];
    deleted: string[];
    locs: JournalLoc[];
}
/** Where a committed chunk lives in object storage. */
export interface RemoteLoc {
    fid: number;
    idx: number;
    ver: number;
    key: string;
    off: number;
    len: number;
    fmt: number;
}
/** Index rows: 7 u32 per chunk (fid, idx, ver, pack, off, len, fmt), pack indexes into `packs`. */
export type { IndexRows } from "../replication/pack.js";
import type { IndexRows } from "../replication/pack.js";
export declare class DOStorageFS extends BaseFilesystem {
    readonly storage: SyncStorage;
    private nodes;
    private children;
    private fds;
    private nextFd;
    private cache;
    private fidIndex;
    private dirtyNodes;
    private dirtyCount;
    private nextFid;
    private ver;
    private cut;
    /** Version at which the last persisted change happened (chunks or nodes). */
    private changedVer;
    private cowSaved;
    private cacheLimit;
    private readonly dirtyLimit;
    private readonly deferData;
    /**
     * pg_control was written: a checkpoint finished. pg_control is a deferred file itself, so it
     * can never persist ahead of the pages the checkpoint covers; flushing everything at the next
     * sync just makes the checkpoint count promptly, so crash recovery replays less WAL.
     */
    private barrierDirty;
    /**
     * Chunk rows written since cuts started being tracked (chunk key -> ver), so an
     * incremental cut reads exactly those instead of scanning fs_chunk: there is no index on ver,
     * and Cloudflare bills every row a scan reads. Complete for versions above `trackedFrom`.
     * Off (Infinity) until a cut has scanned once: chunks written before this instance started,
     * bulk restores and overflow are only found by scanning.
     */
    private written;
    /** Chunk bytes written to fs_chunk so far (monotonic), for storedBytesAtMost(). */
    private writtenBytes;
    private measured;
    private trackedFrom;
    /** The open cut's live chunks in (fid, idx) order, when tracking covered it. */
    private cutKeys;
    private readonly onFlush?;
    readonly codec?: ChunkCodec;
    private misses;
    /** Last access tick per 4MB window, for eviction order (in memory; unknown = coldest). */
    private windowTick;
    private tick;
    /** True when some chunk may live only in object storage (fs_loc rows without local data). */
    private hasLocs;
    /** Changes since the last takeJournal() (only tracked when journaling is on). */
    private journaling;
    private jChunks;
    private jNodes;
    private jLocs;
    /** WAL was written since the last takeJournal(): a commit may be waiting to become durable. */
    private jWal;
    /** Stored chunk format: 1 = raw (legacy), 2 = tagged (raw or compressed). */
    private fmt;
    stats: {
        flushes: number;
        chunkReads: number;
        chunkWrites: number;
        cacheHits: number;
    };
    constructor(storage: SyncStorage, opts?: DOStorageFSOptions);
    private load;
    /** True when PGDATA has never been initialized here. */
    isEmpty(): boolean;
    private addNode;
    private dropNode;
    /** Record that storage changed at the current version (cheap: one meta write per cut). */
    private noteChange;
    /** Highest version that holds persisted changes. */
    get lastChangeVersion(): number;
    private persistNode;
    private setMeta;
    getMeta(k: string): unknown;
    putMeta(k: string, v: unknown): void;
    private resolve;
    private file;
    /** A node removed from the tree while still open: its writes are discarded on flush. */
    private isLive;
    /** transactionSync that tolerates re-entry (flushes can happen inside other operations). */
    private txDepth;
    private tx;
    private touch;
    private chunk;
    /** Cache entry for a chunk about to be fully overwritten: no storage read. */
    private blankChunk;
    /** Remote-only, not cached: reading it would fault. */
    private remoteOnly;
    /** Chunk content (cache or storage) without inserting into the cache. */
    private readChunkRaw;
    /** A chunk with no local row is either sparse (zeros) or lives only in object storage. */
    private isRemote;
    /**
     * Fault: the chunk is in object storage only. Record it and fail the read with EIO; Postgres
     * turns that into an ordinary ERROR, the caller fetches takeMisses() and retries the statement.
     */
    private checkRemote;
    /** Chunks that reads faulted on since the last call. */
    takeMisses(): {
        fid: number;
        idx: number;
        size: number;
    }[];
    /**
     * Forget the PGlite instance that used this filesystem (after close, or after a failed boot):
     * the base class keeps a reference to it, which would keep its wasm memory alive.
     */
    releaseInstance(): void;
    /**
     * Track every change so it can be shipped to a durable journal after each flush (for hosts
     * whose local storage is not durable). Changes before this call are not tracked.
     */
    enableJournal(): void;
    get journalPending(): boolean;
    /**
     * Does acknowledging the current request need a journal append? Only if WAL was written: every
     * commit writes WAL, and WAL is what makes it recoverable. Other changes (pages written back
     * after reads set hint bits, checkpoints) can wait for the next append, which takes everything
     * pending, so the journal always holds a consistent state.
     */
    get journalNeedsAppend(): boolean;
    /**
     * Everything that changed since the last call, as current state (chunk rows, node rows or their
     * deletion, moved remote locations), or null. Call right after flush(): the record then makes
     * the flushed state durable once it is in the journal. Applying records in order on top of an
     * older state reproduces this one (chunks: highest version wins; nodes: last record wins).
     */
    takeJournal(): JournalRecord | null;
    /**
     * Replay journal records (in order) on top of the current state, e.g. after restoring the last
     * snapshot from object storage. Returns how many were applied.
     */
    applyJournal(records: JournalRecord[]): number;
    /** Run `fn` atomically (re-entrant). Used by the replicator to pair storage and state updates. */
    atomic<T>(fn: () => T): T;
    /** Some chunk may live only in object storage. */
    get tiered(): boolean;
    private packId;
    /** Record where the chunks of a just-uploaded pack live (pending until the cut commits). */
    addShipLocs(key: string, bytes: number, fmt: number, locs: {
        fid: number;
        idx: number;
        ver: number;
        off: number;
        len: number;
    }[]): void;
    /** Distinct pack keys referenced (not re-shipped) by the open base cut. */
    cutRefPacks(): {
        key: string;
        bytes: number;
    }[];
    /**
     * The location index for the open cut: chunks shipped in it, plus (for a base) chunks it refers
     * to in older packs. `remap` renames pack keys (packs copied during a detach).
     */
    cutIndex(remap?: Record<string, string>): IndexRows;
    /**
     * The open cut committed: its chunk locations become authoritative. A base replaces the whole
     * table (it was built from a snapshot of it); a delta adds to it.
     */
    commitLocs(kind: "base" | "delta", hi: number, remap?: Record<string, string>): void;
    /**
     * Restore chunk locations from an index (lazy restore). Highest version per chunk wins, so
     * indexes may be applied in any order. Caller wraps in a transaction.
     */
    restoreLocs(ix: IndexRows): void;
    /** Remote-only chunks of one file in [from, to], in index order. */
    remoteLocs(fid: number, from: number, to: number, limit?: number): RemoteLoc[];
    /** Files that have remote-only chunks: fid, path, size, and how many chunks are remote. */
    remoteFiles(): {
        fid: number;
        path: string;
        size: number;
        chunks: number;
        evictable: boolean;
    }[];
    /**
     * Install fetched chunks (stored form). A chunk is installed only if its location is still the
     * current one and no local copy appeared meanwhile; returns how many were installed.
     */
    installRemote(chunks: {
        fid: number;
        idx: number;
        ver: number;
        fmt: number;
        data: Uint8Array;
    }[]): number;
    private evictable;
    /**
     * Drop local copies of committed chunks, coldest 4MB windows first, until about `bytes` have
     * been freed. Only relation data files are eligible, never a file's last chunk (relations grow
     * by writing into it), and only chunks whose current version is in object storage.
     *
     * Call only when nothing above this layer caches file pages (Postgres closed: its shared
     * buffers could otherwise write back a page into an evicted chunk) and no cut is open.
     */
    evict(bytes: number): {
        freed: number;
        chunks: number;
    };
    /** Packs holding chunks that have no local copy, and how many chunks each. */
    remoteOnlyPacks(): {
        key: string;
        chunks: number;
    }[];
    /**
     * Forget where locally stored chunks live in object storage (it no longer holds them): the next
     * base ships them again. Locations of remote-only chunks stay; all-zero chunks need none.
     */
    dropStoredLocs(): void;
    /** Bytes under a directory of PGDATA, from the file table. */
    directoryBytes(dir: string): number;
    /** A small file's bytes, or null when there is none. */
    readSmall(path: string): Uint8Array | null;
    /** Remote-only chunk count (status). */
    remoteChunkCount(): number;
    private decodeInto;
    /** Stored form of a chunk's logical bytes. */
    private encode;
    get chunkFormat(): number;
    private markDirty;
    /** Resize the chunk cache, dropping entries (flushing dirty ones first if needed) to fit. */
    setCacheBytes(bytes: number): void;
    get cacheBytes(): number;
    private evictCache;
    private dropCachedFile;
    private cowChunk;
    private cowFile;
    private noteWritten;
    /** Rows were written without being noted (restores): the next cut scans. */
    private untrack;
    /**
     * Persist dirty chunks and nodes in one transaction. `sync` is the durability point after a
     * query: it may leave data-file chunks dirty (see deferDataWrites), never WAL.
     */
    flush(sync?: boolean): void;
    /** Version that the next flush will stamp. Everything below it is in storage. */
    get version(): number;
    get openCut(): {
        lo: number;
        hi: number;
    } | null;
    /**
     * Freeze a consistent cut of everything flushed since `lo` (exclusive).
     * Returns the node table as of the cut. Chunks are read with `readCut`.
     */
    beginCut(lo: number, opts?: {
        refs?: boolean;
        minLiveRatio?: number;
    }): CutInfo;
    /** Resume a cut after a restart (cut state is persisted). */
    resumeCut(): {
        lo: number;
        hi: number;
    } | null;
    listNodes(): FsNode[];
    /**
     * Read chunks of the open cut in (fid, idx) order after `after`, up to `maxBytes`.
     * Phase 0 reads live chunks, phase 1 reads copy-on-write saves. Returns a cursor to continue.
     */
    readCut(cursor: {
        phase: 0 | 1;
        fid: number;
        idx: number;
    }, maxBytes: number): {
        chunks: CutChunk[];
        next: typeof cursor | null;
    };
    endCut(): void;
    /** Bytes stored (approximate): chunk payloads. */
    storedBytes(): number;
    /**
     * An upper bound on storedBytes() without scanning fs_chunk (a scan reads, and on Cloudflare
     * bills, every row): the last measurement plus every chunk byte written since.
     */
    storedBytesAtMost(): number;
    /**
     * Apply restored chunks: keeps the highest version per (fid, idx). Caller wraps in a transaction.
     * `fmt` is the chunk format the chunks were shipped in; they are converted if it differs.
     */
    restoreChunks(chunks: CutChunk[], fmt?: number, o?: {
        replaceEqual?: boolean;
    }): void;
    /** Replace the node table with a restored one and drop chunks that do not belong to it. */
    restoreNodes(nodes: FsNode[], ver: number): void;
    /** Erase everything (used before a restore into a non-empty store). */
    wipe(): void;
    syncToFs(_relaxedDurability?: boolean): Promise<void>;
    closeFs(): Promise<void>;
    chmod(path: string, mode: number): void;
    close(fd: number): void;
    fstat(fd: number): FsStats;
    lstat(path: string): FsStats;
    private stat;
    mkdir(path: string, options?: {
        recursive?: boolean;
        mode?: number;
    }): void;
    open(path: string, _flags?: string, _mode?: number): number;
    readdir(path: string): string[];
    read(fd: number, buffer: Uint8Array, offset: number, length: number, position: number): number;
    write(fd: number, buffer: Uint8Array, offset: number, length: number, position: number): number;
    rename(oldPath: string, newPath: string): void;
    rmdir(path: string): void;
    private removeFile;
    truncate(path: string, len?: number): void;
    unlink(path: string): void;
    utimes(path: string, _atime: number, mtime: number): void;
    writeFile(path: string, data: string | Uint8Array, options?: {
        encoding?: string;
        mode?: number;
        flag?: string;
    }): void;
}
