import type { JournalRecord } from "../fs/do-storage-fs.js";
import type { BlobStore } from "../replication/blobstore.js";
import { FencedError } from "../replication/replicator.js";
/**
 * A durable, fenced commit log in object storage, for hosts whose local disk is not durable
 * (Lambda MicroVMs, Fargate). Every flush is appended here before the request is acknowledged;
 * after a crash the next host restores the last snapshot and replays the log.
 *
 *   <prefix>/j/COMMIT                         conditional manifest of committed generations
 *   <prefix>/j/<generation>/<segment>.log    length | checksum | payload frames
 *
 * The segment write stages bytes. Only the manifest CAS publishes them. A new writer adds
 * a generation and starts a fresh segment. A paused writer may still stage bytes, including
 * recreating a trimmed object, but cannot advance COMMIT. The final segment of each generation
 * is read only up to its committed length. Sealed earlier segments are immutable.
 */
export type JournalMode = "append" | "objects";
export interface JournalEnd {
    seg: number;
    size: number;
    id?: string;
}
export interface JournalOptions {
    /** Database prefix, e.g. `tenants/acme`. */
    prefix: string;
    mode: JournalMode;
    writerId: string;
    /** Append mode: roll to a new segment after this many appends. Default 4096 (S3 caps parts at 10,000). */
    segmentRecords?: number;
    /** Append mode: roll after this many bytes. Default 64MB (bounds memory during recovery). */
    segmentBytes?: number;
    log?: (msg: string, extra?: Record<string, unknown>) => void;
}
/** Binary form of a record: magic | u32 header length | header JSON | chunk bytes. */
export declare function encodeRecord(r: JournalRecord, writer?: string): Uint8Array;
export declare function decodeRecord(b: Uint8Array): JournalRecord;
export declare class UnknownCommit extends FencedError {
}
export declare class Journal {
    readonly store: BlobStore;
    readonly o: Required<Omit<JournalOptions, "log">> & Pick<JournalOptions, "log">;
    /** Current (last) segment, its size and append count. -1: no segment yet. */
    private seg;
    private size;
    private count;
    private opened;
    fenced: string | null;
    stats: {
        appends: number;
        bytes: number;
        ms: number;
    };
    /** Where the log ended when open() read it, before this writer's seal. */
    endBeforeSeal: JournalEnd;
    constructor(store: BlobStore, opts: JournalOptions);
    private generations;
    private etag;
    private trimmed;
    private get marker();
    private key;
    private legacy;
    private publish;
    /** Has anything been journaled for this database? */
    exists(): Promise<boolean>;
    /** Seal a stable committed prefix, then replay it in order, a bounded batch at a time. */
    open(from?: number, apply?: (records: JournalRecord[]) => void, sealOnly?: boolean): Promise<number>;
    /** Where the log ends now (after this writer's last append). */
    get end(): JournalEnd;
    /** Where a snapshot taken now should start replay from: records from here on may be newer. */
    get position(): number;
    /**
     * Append one record durably. Throws FencedError if another writer has opened the log since
     * (this writer must stop acknowledging writes).
     */
    append(r: JournalRecord): Promise<void>;
    /**
     * Did this exact frame land at `offset`? An append whose response was lost looks, on retry, like
     * someone else wrote first; frames are unique (they carry the writer id), so compare bytes.
     */
    private landed;
    /** Append a frame with compare-and-swap semantics. False: someone else wrote first. */
    private tryAppend;
    /** Never delete COMMIT or any segment at or after the snapshot replay boundary. */
    trim(from: number): Promise<number>;
}
