import { type DOStorageFS } from "../fs/do-storage-fs.js";
import { type BlobStore } from "../replication/blobstore.js";
export interface FetcherOptions {
    /** Parallel range requests. Default 6. */
    concurrency?: number;
    /** Largest single range request. Default 4MB (bounds memory: concurrency x this). */
    maxRangeBytes?: number;
    /** Merge two ranges in the same pack when the gap between them is at most this. Default 256KB. */
    maxGapBytes?: number;
    /** Chunks fetched on the first fault in a file (readahead). Doubles on sequential faults. Default 16 (1MB). */
    readahead?: number;
    /** Readahead cap in chunks. Default 256 (16MB). */
    maxReadahead?: number;
    /** Files up to this size are fetched whole on the first fault. Default 4MB. */
    wholeFileBytes?: number;
}
export interface FetchStats {
    faults: number;
    requests: number;
    chunks: number;
    bytes: number;
    ms: number;
}
/**
 * Brings remote-only chunks back into local storage. Reads that fault record their chunks; the
 * fetcher widens each fault into a readahead window, groups the chunks by pack, merges nearby
 * byte ranges into a few range GETs, and installs the result.
 */
export declare class Fetcher {
    readonly fs: DOStorageFS;
    readonly store: BlobStore;
    readonly stats: FetchStats;
    private readonly o;
    /** Per file: where the last fault was and how wide the next readahead is. */
    private ra;
    constructor(fs: DOStorageFS, store: BlobStore, opts?: FetcherOptions);
    /** Fetch what the given faults need (plus readahead). Returns chunks installed. */
    fetchMisses(misses: {
        fid: number;
        idx: number;
        size: number;
    }[]): Promise<number>;
    /** Fetch every remote chunk of a file (or of all files). */
    fetchFile(fid: number, maxChunks?: number): Promise<number>;
    /**
     * Fetch remote chunks until `maxBytes` (stored) or `budgetMs` is reached. `filter` picks files.
     * Returns chunks installed and whether anything remains.
     */
    fetchAll(o?: {
        maxBytes?: number;
        budgetMs?: number;
        filter?: (f: {
            path: string;
            evictable: boolean;
        }) => boolean;
    }): Promise<{
        installed: number;
        more: boolean;
    }>;
    private plan;
    private fetchLocs;
}
