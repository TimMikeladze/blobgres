/**
 * Object storage surface used by replication. Only one strong primitive is required:
 * conditional writes (If-Match / If-None-Match: *) on the HEAD object, which gives both
 * an atomic commit point and fencing against a second writer.
 */
export interface BlobStore {
    get(key: string): Promise<{
        body: Uint8Array;
        etag: string;
    } | null>;
    /**
     * Append to an object only if its current size is exactly `offset` (0 creates it). False when
     * the precondition fails. Only S3 Express One Zone supports this; optional.
     */
    append?(key: string, offset: number, body: Uint8Array): Promise<boolean>;
    /** Bytes [offset, offset + length) of an object, or null if it does not exist. */
    getRange(key: string, offset: number, length: number): Promise<Uint8Array | null>;
    /** Returns the new etag, or null when the precondition failed. */
    put(key: string, body: Uint8Array, cond?: {
        ifMatch?: string;
        ifNoneMatch?: "*";
    }): Promise<string | null>;
    delete(keys: string[]): Promise<void>;
    list(prefix: string): Promise<{
        key: string;
        lastModified: number;
    }[]>;
    /** Names the bucket: the same for every client of it, different for another one. */
    readonly id?: string;
}
/** Wait for every in-flight storage operation before a failing restore can be retried. */
export declare function finishReads(work: Promise<void>[]): Promise<void>;
export declare class PreconditionFailed extends Error {
}
export interface S3StoreOptions {
    /** e.g. https://s3.us-east-1.amazonaws.com or https://<account>.r2.cloudflarestorage.com */
    endpoint: string;
    bucket: string;
    region?: string;
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
    /** Concurrency for multi-key deletes. Default 8. */
    deleteConcurrency?: number;
    /**
     * Address the bucket as a subdomain (https://<bucket>.<host>) instead of a path. Tigris buckets
     * created since Feb 2025 accept only this. Default: on for *.tigris.dev, off elsewhere.
     */
    virtualHosted?: boolean;
}
export declare class S3Store implements BlobStore {
    get id(): string;
    private aws;
    private base;
    private deleteConcurrency;
    constructor(o: S3StoreOptions);
    private url;
    get(key: string): Promise<{
        body: Uint8Array<ArrayBuffer>;
        etag: string;
    } | null>;
    getRange(key: string, offset: number, length: number): Promise<Uint8Array<ArrayBuffer> | null>;
    put(key: string, body: Uint8Array, cond?: {
        ifMatch?: string;
        ifNoneMatch?: "*";
    }): Promise<string | null>;
    delete(keys: string[]): Promise<void>;
    list(prefix: string): Promise<{
        key: string;
        lastModified: number;
    }[]>;
}
/** Minimal shape of an R2Bucket binding (avoids a hard dependency on workers-types). */
export interface R2BucketLike {
    get(key: string, options?: any): Promise<{
        arrayBuffer(): Promise<ArrayBuffer>;
        etag: string;
        httpEtag: string;
    } | null>;
    put(key: string, value: ArrayBuffer | Uint8Array, options?: any): Promise<{
        etag: string;
        httpEtag: string;
    } | null>;
    delete(keys: string | string[]): Promise<void>;
    list(options?: {
        prefix?: string;
        cursor?: string;
        limit?: number;
    }): Promise<{
        objects: {
            key: string;
            uploaded: Date;
        }[];
        truncated: boolean;
        cursor?: string;
    }>;
}
export declare class R2Store implements BlobStore {
    private bucket;
    constructor(bucket: R2BucketLike);
    get(key: string): Promise<{
        body: Uint8Array<ArrayBuffer>;
        etag: string;
    } | null>;
    getRange(key: string, offset: number, length: number): Promise<Uint8Array<ArrayBuffer> | null>;
    put(key: string, body: Uint8Array, cond?: {
        ifMatch?: string;
        ifNoneMatch?: "*";
    }): Promise<string | null>;
    delete(keys: string[]): Promise<void>;
    list(prefix: string): Promise<{
        key: string;
        lastModified: number;
    }[]>;
}
export declare class MemoryStore implements BlobStore {
    readonly id: string;
    objects: Map<string, {
        body: Uint8Array;
        etag: string;
        lastModified: number;
    }>;
    private n;
    ops: {
        get: number;
        put: number;
        delete: number;
        list: number;
        range: number;
    };
    /** Inject failures: called before every operation. */
    hook?: (op: "get" | "put" | "delete" | "list", key: string) => void;
    get(key: string): Promise<{
        body: Uint8Array<ArrayBuffer>;
        etag: string;
    } | null>;
    /** Emulates S3 Express One Zone appends (WriteOffsetBytes). Enabled with `appendable`. */
    appendable: boolean;
    private appendBufs;
    get append(): ((key: string, offset: number, body: Uint8Array) => Promise<boolean>) | undefined;
    getRange(key: string, offset: number, length: number): Promise<Uint8Array<ArrayBuffer> | null>;
    put(key: string, body: Uint8Array, cond?: {
        ifMatch?: string;
        ifNoneMatch?: "*";
    }): Promise<string | null>;
    delete(keys: string[]): Promise<void>;
    list(prefix: string): Promise<{
        key: string;
        lastModified: number;
    }[]>;
}
