import { type WireSession } from "../engine/tenant-engine.js";
import type { RpcResult } from "../types.js";
/** NotificationResponse. */
export declare const notificationResponse: (pid: number, channel: string, payload: string) => Uint8Array<ArrayBufferLike>;
/** ErrorResponse; FATAL closes the connection. */
export declare function errorResponse(message: string, code: string, severity?: string): Uint8Array<ArrayBufferLike>;
/**
 * Settings from a startup packet: its own parameters, and those in `options` as postgres takes them
 * on its command line (`-c name=value`, `--name=value`; backslashes escape spaces).
 * Throws on options it can't apply, as Postgres refuses the connection.
 */
export declare function startupSettings(params: Record<string, string>): Record<string, string>;
export type SslMode = "require" | "prefer" | "off";
export interface PgWireConfig {
    /** Close a connection that holds the session (open transaction, Flush without Sync) idle this long. */
    idleInTransactionMs?: number;
    /** require: refuse password auth over plaintext; prefer: allow it; off: never offer TLS. Default require. */
    ssl?: SslMode;
    /** Milliseconds to finish startup and auth. Default 15s. */
    startupTimeoutMs?: number;
    /** Only this database may be named at startup (the WebSocket URL's). */
    database?: string;
}
/** One side of a connection: TCP (maybe upgraded to TLS) or a WebSocket. */
export interface WireTransport {
    write(bytes: Uint8Array): void;
    end(): void;
    /** Already encrypted (TLS, or a WebSocket behind HTTPS). */
    secure: boolean;
    /** Answer an SSLRequest with 'S' and switch to TLS; false when no certificate is loadable (answer 'N'). */
    startTls?: () => boolean;
}
/** A connection's way into its database's session (TenantEngine.wireStart / wire / wireClose). */
export interface WireHandle {
    /** Opens the database and applies the startup settings; returns the parameters to report. */
    start(o: {
        settings?: Record<string, string>;
        exclusive?: boolean;
    }): Promise<RpcResult<Record<string, string>>>;
    cycle(bytes: Uint8Array, o: {
        replay: boolean;
        named: string[];
        stateful?: boolean;
    }): Promise<Uint8Array>;
    close(statements: string[]): Promise<void>;
}
export interface WireBackend {
    env: {
        BLOBGRES_TOKEN?: string;
        BLOBGRES_HOST_TENANT?: string;
        BLOBGRES_PGWIRE_SESSION?: string;
        BLOBGRES_PGWIRE_LEASE_IDLE_MS?: string;
    };
    openWire(db: string, session: WireSession): Promise<WireHandle>;
    /** Cancel what the connection with this BackendKeyData is running, if there is one. */
    cancel?(pid: number, secret: number): void;
}
export declare class PgWireConnection {
    private readonly host;
    private readonly t;
    private readonly cfg;
    private buf;
    private phase;
    private params;
    private database?;
    private wire?;
    private readonly session;
    /** Cycles queued or running: notifications wait until none are. */
    private cycles;
    private outbox;
    private dropped;
    private pending;
    private readonly statements;
    private readonly statementPrefix;
    /** Named statements sent to Postgres in earlier cycles: a restart since then breaks the connection. */
    private sent;
    private queue;
    private idleTimer;
    private startupTimer;
    constructor(host: WireBackend, t: WireTransport, cfg?: PgWireConfig);
    private send;
    private fatal;
    /** End the connection once the statements it already sent have been answered. */
    terminate(message: string, code: string): void;
    /** Bytes from the client. */
    feed(chunk: Uint8Array): void;
    private startup;
    private password;
    private authenticate;
    /** Track named prepared statements so they can be deallocated when the connection closes. */
    private track;
    /** Drivers reuse statement names on different connections to the same backend. */
    private scopeStatement;
    private frontend;
    private cycle;
    /**
     * A notification for this connection. Like Postgres, held while a reply is pending or a
     * transaction is open, and sent once the connection is idle.
     */
    private notify;
    private flushNotifications;
    private armIdleTimeout;
    /** The transport closed (or this side closed it): free the session. */
    closed(): void;
}
/** The database named by a /v1/tenants/:db/pgwire WebSocket upgrade, or null. */
export declare function pgwireTenant(req: Request): string | null;
/** Load balancers drop quiet connections (ALB after 60s): ping more often than that. */
export declare const WS_PING_MS = 25000;
/**
 * Reads a client's startup up to its password, without a database behind it: the router uses
 * this to check the password before it starts a host. Returns what to send the host once checked.
 */
export declare class StartupReader {
    private readonly reply;
    private buf;
    private startup?;
    database?: string;
    /** Everything in the startup packet. */
    params: Record<string, string>;
    constructor(reply: (b: Uint8Array) => void);
    /**
     * Feeds bytes; returns {startup, password, rest} once a password arrived, {cancel} for a cancel
     * request, an error string, or null for more.
     */
    feed(chunk: Uint8Array): {
        startup: Uint8Array;
        password: string;
        passwordMsg: Uint8Array;
        rest: Uint8Array;
    } | {
        cancel: Uint8Array;
    } | string | null;
}
/** AuthenticationCleartextPassword, which a host sends and the router has already sent. */
export declare const AUTH_CLEARTEXT: Uint8Array<ArrayBufferLike>;
