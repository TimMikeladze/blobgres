/**
 * The minimal synchronous SQL surface we need. Matches Cloudflare Durable Object
 * `ctx.storage.sql` + `ctx.storage.transactionSync`, and is easy to back with a SQLite
 * file for tests and non-Cloudflare hosts (src/node/sqlite.ts).
 */
export interface SqlCursor<T = Record<string, unknown>> {
    toArray(): T[];
}
export interface SyncSqlStorage {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlCursor<T>;
}
export interface SyncStorage {
    sql: SyncSqlStorage;
    transactionSync<T>(fn: () => T): T;
    /** Billed SQLite rows so far, where the backend reports them (Durable Objects). */
    billing?: {
        rowsRead: number;
        rowsWritten: number;
    };
}
type DOCursor = {
    toArray(): any[];
    rowsRead?: number;
    rowsWritten?: number;
};
/** Durable Object storage → SyncStorage. Counts billed rows from the cursors. */
export declare function fromDurableObjectStorage(storage: {
    sql: {
        exec(q: string, ...b: any[]): DOCursor;
    };
    transactionSync<T>(fn: () => T): T;
}): SyncStorage;
/** Normalize SQLite BLOB values (ArrayBuffer on Cloudflare, Uint8Array on bun/node). */
export declare const blob: (v: unknown) => Uint8Array;
export {};
