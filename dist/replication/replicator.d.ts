import type { DOStorageFS } from "../fs/do-storage-fs.js";
import { type BlobStore } from "./blobstore.js";
/**
 * Replicates a DOStorageFS to object storage as a chain of immutable packs.
 *
 *   <prefix>/HEAD                       the single commit point (JSON), written with If-Match
 *   <prefix>/b/<hi>/<n>.pack           base snapshot packs (consistent cut at version hi)
 *   <prefix>/d/<hi>/<n>.pack           delta packs: chunks with version in (lo, hi]
 *   <prefix>/n/<hi>.json.gz            node table (paths, sizes) as of cut hi
 *   <prefix>/i/<hi>.idx                where each chunk of a cut lives (pack, byte range)
 *   <prefix>/c/<hi>/<n>.pack           packs copied from a parent when a fork detaches
 *
 * Tiering: packs are written uncompressed (chunks are already compressed) so any chunk can be
 * read with a range request, and every commit uploads a location index. A base then *refers* to
 * chunks that are already in object storage instead of uploading them again, a restore can be
 * lazy (indexes + node table only), and local storage can drop cold chunks and fetch them back.
 *
 * A restore applies base + deltas keeping the highest version per chunk, then installs the
 * newest node table. Every cut is crash-consistent, so Postgres simply runs crash recovery.
 *
 * Fencing: opening a replicator bumps HEAD.epoch with a conditional write; every commit is
 * conditional on the HEAD etag. A second writer (or a zombie) can never commit.
 *
 * Forks: a fork is a new prefix whose HEAD points at the parent's packs (no copying). The parent
 * keeps those packs alive via a pin object, <parent>/pins/<child>-<attempt>.json, which every deletion
 * honors. A fork's own commits go under its own prefix; its first rebase drops the pin.
 */
export interface Head {
    v: 1;
    epoch: number;
    writer: string;
    hi: number;
    nodes: string;
    base: {
        hi: number;
        packs: string[];
        bytes: number;
        nodes?: string;
        at?: string;
        index?: string;
    } | null;
    deltas: {
        lo: number;
        hi: number;
        packs: string[];
        bytes: number;
        nodes?: string;
        at?: string;
        index?: string;
    }[];
    deltaBytes: number;
    updatedAt: string;
    /** Set on a fork until its first rebase: where its inherited packs live, and its pin. */
    parent?: {
        prefix: string;
        hi: number;
        pins: string[];
    } | null;
    /** With a commit journal: replay records from this segment on (records with ver > hi). */
    journal?: {
        from: number;
    } | null;
    pendingFork?: string;
    fork?: {
        operationId: string;
        from: string;
        at?: number;
        hi: number;
    };
}
/** A version that can be forked from: the base or any delta still in HEAD. */
export interface HistoryPoint {
    hi: number;
    kind: "base" | "delta";
    at: string | null;
}
export interface ReplicatorOptions {
    /** Key prefix for this database, e.g. `tenants/acme`. */
    prefix: string;
    /** Uncompressed bytes per pack. Default 8MB. */
    packBytes?: number;
    /** Take a new base once deltas exceed max(minBaseInterval, ratio * base). */
    rebaseRatio?: number;
    minRebaseBytes?: number;
    maxDeltas?: number;
    writerId?: string;
    /** Parallel pack downloads during restore. Default 6. */
    restoreConcurrency?: number;
    /**
     * Write range-readable packs plus location indexes, so bases refer to existing data, restores
     * and forks can be lazy, and local storage can evict cold chunks. Default: on when chunks are
     * compressed at rest (tiered packs are not gzipped, so uncompressed chunks would ship ~8x larger).
     */
    tiering?: boolean;
    /**
     * With a commit journal: its current position (segment). Read when a cut starts and recorded
     * in HEAD, so a restore knows where replay starts and the journal can be trimmed behind it.
     */
    journalPosition?: () => number;
    log?: (msg: string, extra?: Record<string, unknown>) => void;
}
export declare class FencedError extends Error {
    constructor(msg: string);
}
export declare class Replicator {
    readonly fs: DOStorageFS;
    readonly store: BlobStore;
    readonly opts: Required<Omit<ReplicatorOptions, "log" | "tiering" | "journalPosition">> & Pick<ReplicatorOptions, "log" | "tiering" | "journalPosition">;
    private head;
    private etag;
    private state;
    private opened;
    lastError: string | null;
    lastShipAt: number | null;
    constructor(fs: DOStorageFS, store: BlobStore, opts: ReplicatorOptions);
    private key;
    private save;
    private log;
    get fenced(): string | null;
    /** True when flushed changes exist that are not yet committed to object storage. */
    get pending(): boolean;
    status(): {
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
    };
    /**
     * Conditional HEAD write. A "precondition failed" can be a false negative when a retried request
     * already succeeded (lost response), so on failure re-read HEAD and accept it if it is ours.
     */
    private putHead;
    private readHead;
    /** The database's HEAD in object storage: absent, a claim marker without data yet, or a snapshot. */
    remoteState(): Promise<"none" | "claimed" | "data">;
    /** Does object storage already hold this database? */
    remoteExists(): Promise<boolean>;
    /**
     * Take the database over *before* restoring it (hosts with a commit journal): bump HEAD's epoch,
     * or create an empty HEAD if no snapshot exists yet. From then on the previous owner can no
     * longer commit snapshots. That matters because each host numbers versions on its own: a late
     * snapshot from the old owner could otherwise carry versions above the new owner's journal
     * records, and recovery would skip those records as covered. Resets local replication state:
     * call it right before restoring into empty local storage.
     */
    claim(): Promise<Head>;
    /**
     * Restore the database from object storage into the (wiped) local store.
     * Call before PGlite boots. Returns false when there is nothing to restore.
     */
    restore(o?: {
        lazy?: boolean;
        claimed?: boolean;
    }): Promise<boolean>;
    /** The committed HEAD as last seen by this replicator (after open/restore/commit). */
    get committed(): Head | null;
    verifyClaim(): Promise<void>;
    /** Every cut in HEAD has a location index: the database can be restored lazily. */
    static indexed(head: Head): boolean;
    /**
     * Restore from location indexes: chunk locations and the node table, no chunk data. With
     * `lazy`, chunks are fetched on first read; otherwise everything is fetched now.
     */
    private restoreIndexed;
    /**
     * Claim the database for this writer: verify local state matches HEAD and bump the epoch.
     * After this, any older writer's commit fails.
     */
    open(retries?: number): Promise<void>;
    /** An empty HEAD: this name is taken, no snapshot yet. */
    private marker;
    /**
     * The bucket has no trace of this database: drop what local storage recorded about it, so the
     * next cut is a complete base instead of one that refers to packs that are not there. Chunks
     * that exist only as such references can't be shipped; if their packs are missing, say so
     * rather than publish a backup that can't be restored.
     */
    private forgetStore;
    /** Stop for good: record why, close any open cut (no more copy-on-write cost), throw. */
    private fence;
    private finishCommitLocally;
    private chooseKind;
    /**
     * Ship (or continue shipping) one cut. Stops early when `budgetMs` is exceeded and returns
     * `{ more: true }`; call again (e.g. from a Durable Object alarm) to continue.
     */
    step(o?: {
        budgetMs?: number;
        forceBase?: boolean;
        detach?: boolean;
    }): Promise<{
        more: boolean;
        committed?: number;
    }>;
    private stepChain;
    private stepOnce;
    /**
     * Tiered cuts: copy foreign packs (detach), then upload the location index. Returns false when
     * the time budget ran out (progress is saved; call step() again).
     */
    private finishIndex;
    private commit;
    /** Every object a HEAD refers to (excluding HEAD itself). */
    static keysOf(h: Head): string[];
    /** Keys in `h` owned by other databases, grouped by owner. */
    private foreignKeys;
    private pinKeyIn;
    private writePin;
    private pinnedKeys;
    /** Delete keys under our own prefix that no fork has pinned. Never touches other prefixes. */
    private deleteUnpinned;
    /** Forks that currently pin this database's objects. */
    listForks(): Promise<string[]>;
    /** Versions that can be forked from, oldest first. */
    history(): Promise<HistoryPoint[]>;
    /** Delete objects under the prefix that HEAD does not reference (e.g. from crashed ships). */
    collectGarbage({ minAgeMs }?: {
        minAgeMs?: number | undefined;
    }): Promise<{
        deleted: number;
    }>;
    private collectOnce;
}
/**
 * The database prefix that owns an object key. Keys are `<prefix>/b|d|c/<tag>/<n>.pack`,
 * `<prefix>/n/<tag>.json.gz` or `<prefix>/i/<tag>.idx`, so parse from the end: a tenant may itself be named "b", "d" or "n".
 */
export declare const ownerOf: (key: string) => string;
export declare class ForkError extends Error {
    /** 409: conflicts with existing state; 400: the request itself is invalid. */
    readonly status: 400 | 409;
    constructor(msg: string, status?: 400 | 409);
}
/**
 * Pins that still protect something. A pin is stale when its fork no longer references the
 * pinned keys (it detached or was destroyed) or when its fork never got a HEAD (creation died
 * part-way; only after `graceMs`, so a fork being created right now keeps its pin). Stale pins are
 * deleted here, so a failed cleanup can never block garbage collection or destroy for good.
 */
export declare function livePins(store: BlobStore, prefix: string, { graceMs }?: {
    graceMs?: number;
}): Promise<{
    key: string;
    child: string;
    keys: string[];
}[]>;
/**
 * Fork a database by reference: write a HEAD for `toPrefix` that points at the source's packs
 * as of version `at` (default: latest committed). Nothing is copied. The source (and, for a
 * fork of a fork, every database whose packs are referenced) gets a pin so its garbage
 * collection keeps those packs until the fork rebases or is destroyed.
 */
export declare function forkDatabase(store: BlobStore, o: {
    fromPrefix: string;
    toPrefix: string;
    at?: number;
    atLeast?: number;
    operationId?: string;
}): Promise<{
    hi: number;
    pins: string[];
}>;
/** Versions of a database that can be forked from, oldest first. Reads HEAD only. */
export declare function readHistory(store: BlobStore, prefix: string): Promise<HistoryPoint[]>;
