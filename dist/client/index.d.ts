import type { CreateResult, QueryResult, RowMode, Statement, TransactionOptions, TenantStatus, RpcError, History } from "../types.js";
export type { CreateResult, QueryResult, RowMode, Statement, TransactionOptions, TenantStatus, RpcError, ForkResult, History } from "../types.js";
export interface ClientOptions {
    /** Base URL of the deployed Worker, e.g. https://blobgres.example.workers.dev */
    url: string;
    /** BLOBGRES_TOKEN, or a tenant token from tenantToken() (limited to one tenant's queries). */
    token: string;
    fetch?: typeof fetch;
    /** Per-request timeout. Default 60s; 0 disables. */
    timeoutMs?: number;
}
/**
 * Derive a token that can only query one tenant (query, exec, transaction, status, history).
 * Run this on your server with BLOBGRES_TOKEN; hand the result to code you trust less.
 */
export declare function tenantToken(adminToken: string, tenant: string): Promise<string>;
export declare class BlobgresError extends Error {
    code?: string;
    detail?: string;
    hint?: string;
    position?: string;
    fenced?: boolean;
    conflict?: boolean;
    invalid?: boolean;
    /** There is no database of this name: create() makes one. */
    missing?: boolean;
    /** Cold data was fetched while running the request; sending it again will succeed. */
    retryable?: boolean;
    status: number;
    constructor(status: number, e: RpcError);
}
/** A NOTIFY delivered to tenant.listen(). */
export interface Notification {
    channel: string;
    payload: string;
}
/** An open listen or live stream. */
export interface Subscription {
    /** End the stream. */
    close(): void;
    /** Resolves when the stream ends: undefined after close(), the error otherwise. */
    readonly closed: Promise<Error | undefined>;
}
export interface SubscribeOptions {
    /** Called once when the stream ends, with the error unless close() ended it. */
    onClose?: (error?: Error) => void;
    /** Aborting it closes the stream. */
    signal?: AbortSignal;
}
/**
 * HTTP client for one tenant database, for Vercel, Node, Bun, Workers and browsers. In a browser use
 * a tenant token: anyone who can open the page can read the token it carries.
 */
export declare class TenantClient {
    private o;
    readonly tenant: string;
    constructor(o: ClientOptions, tenant: string);
    private call;
    private callOnce;
    /**
     * Open a server-sent event stream and resolve once its first event of type `first` arrives.
     * The timeout covers only that wait.
     */
    private subscribe;
    /**
     * Receive NOTIFYs on `channels` (any NOTIFY or pg_notify() on this database, from HTTP or
     * pgwire). Resolves once the database listens, so a NOTIFY sent afterwards is delivered.
     */
    listen(channels: string | string[], onNotification: (n: Notification) => void, opts?: SubscribeOptions): Promise<Subscription>;
    /**
     * Run a query now and again after every write to the database, calling `onResult` whenever the
     * result changes. Resolves after the first result has been passed to `onResult`.
     */
    live<T = Record<string, unknown>>(sql: string, params: unknown[], onResult: (r: QueryResult<T>) => void, opts?: SubscribeOptions & {
        rowMode?: RowMode;
    }): Promise<Subscription>;
    /** Create this database. Resolves with created: false when it already exists. Needs BLOBGRES_TOKEN. */
    create(): Promise<CreateResult>;
    query<T = Record<string, unknown>>(sql: string, params?: unknown[], opts?: {
        rowMode?: RowMode;
    }): Promise<QueryResult<T>>;
    /** Run several statements (no params) in one round trip. */
    exec(sql: string): Promise<QueryResult<any>[]>;
    /** Run statements atomically in one round trip. */
    transaction(statements: Statement[], opts?: TransactionOptions): Promise<QueryResult<any>[]>;
    status(): Promise<TenantStatus>;
    /** Force an immediate replication to object storage (optionally a full base snapshot). */
    replicate(opts?: {
        base?: boolean;
        detach?: boolean;
    }): Promise<Record<string, unknown>>;
    /**
     * Drop cold data from the tenant's local storage now (it stays in object storage and is
     * fetched back on first read). Commits pending changes first. Mostly for testing; the server
     * evicts on its own past BLOBGRES_LOCAL_MAX_MB.
     */
    evict(opts?: {
        bytes?: number;
    }): Promise<{
        freed: number;
        chunks: number;
    }>;
    collectGarbage(opts?: {
        minAgeMs?: number;
    }): Promise<{
        deleted: number;
    }>;
    /**
     * Fork this tenant into `to`. Data is shared by reference, so it is fast regardless of size;
     * the fork loads its data on first query. `at` picks a version from history().
     */
    fork(to: string, opts?: {
        at?: number;
        operationId?: string;
    }): Promise<TenantClient & {
        version: number;
    }>;
    /**
     * Stop sharing data with the database this one was forked from by writing a full snapshot of
     * its own. Afterwards the parent can garbage-collect or be destroyed independently.
     */
    detach(): Promise<Record<string, unknown>>;
    /** Versions that can be forked from, and forks that currently share this tenant's data. */
    history(): Promise<History>;
    /** Permanently delete this tenant (local storage + bucket objects). */
    destroy(): Promise<{
        destroyed: string;
        objectsDeleted: number;
    }>;
    resetFromRemote(): Promise<Record<string, unknown>>;
}
export declare function createClient(o: ClientOptions): {
    tenant: (id: string) => TenantClient;
};
