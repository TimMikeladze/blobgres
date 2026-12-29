export type RowMode = "object" | "array";
export interface Field {
    name: string;
    dataTypeID: number;
}
export interface QueryResult<T = any> {
    rows: T[];
    fields: Field[];
    affectedRows: number;
}
export interface TransactionOptions {
    rowMode?: RowMode;
    /** Repeat the same batch and key to recover the original result after a lost reply. */
    idempotencyKey?: string;
}
export interface Statement {
    sql: string;
    params?: unknown[];
}
export interface RpcError {
    message: string;
    code?: string;
    detail?: string;
    hint?: string;
    position?: string;
    fenced?: boolean;
    /** The request conflicts with existing state (fork target exists, live forks, ...). */
    conflict?: boolean;
    /** The request is invalid (e.g. a fork version that is not in history). */
    invalid?: boolean;
    /** There is no database of this name (404). */
    missing?: boolean;
    /** Data was fetched from object storage while running it; the request is safe to retry now. */
    retryable?: boolean;
}
export type RpcResult<T> = {
    ok: true;
    result: T;
} | {
    ok: false;
    error: RpcError;
};
export interface TenantStatus {
    tenant: string;
    booted: boolean;
    /** Listening pgwire connections, listen streams and live queries open on this database. */
    subscriptions: number;
    wasmHeapBytes: number | null;
    /** Chunk cache size in bytes (sized from BLOBGRES_MEMORY_MB when set). */
    cacheBytes: number | null;
    bootMs: number;
    databaseBytes: number | null;
    storedBytes: number;
    fs: {
        flushes: number;
        chunkReads: number;
        chunkWrites: number;
        cacheHits: number;
    };
    /** SQLite rows billed so far by this instance (Durable Objects only; index entries included). */
    billedRows: {
        rowsRead: number;
        rowsWritten: number;
    } | null;
    fenced: string | null;
    /** ALTER SYSTEM settings Postgres could not start with; it was started without them. */
    rejectedSettings: string | null;
    replication: Record<string, unknown> | null;
    /** Commit journal (hosts without durable local storage), or null. */
    journal: {
        mode: string;
        segment: number;
        appends: number;
        bytes: number;
        avgAppendMs: number | null;
        backlog: number;
    } | null;
    /** Local vs object-storage placement of data (null when replication is not configured). */
    tiering: {
        localMaxBytes: number;
        remoteChunks: number;
        fetch: {
            faults: number;
            requests: number;
            chunks: number;
            bytes: number;
            ms: number;
        };
        evictions: number;
        evictedBytes: number;
    } | null;
}
export interface CreateResult {
    tenant: string;
    /** False when the database already existed. */
    created: boolean;
}
export interface ForkResult {
    tenant: string;
    from: string;
    version: number;
}
export interface History {
    versions: {
        hi: number;
        kind: "base" | "delta";
        at: string | null;
    }[];
    forks: string[];
}
