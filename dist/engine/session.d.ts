import type { PGlite } from "@electric-sql/pglite";
/**
 * Settings of one user of the shared Postgres session (a pgwire connection, or HTTP). Postgres
 * keeps settings per session and a database has one session here, so each user's are put in
 * place when it takes its turn: `SET search_path` on one connection does not reach another.
 */
export interface SessionOwner {
    /** Settings that differ from the server's defaults, as of the owner's last turn. */
    settings?: Map<string, string>;
    /** Settings sent at startup: RESET returns to these, not to the server's defaults. */
    startup?: Map<string, string>;
}
/** Could this SQL change session settings? */
export declare function touchesSettings(sql: string): boolean;
/** The two timeouts that run while Postgres is waiting for the client, in ms (as SHOW prints them: "5s", "0"). */
export declare function idleTimeouts(owner: SessionOwner): {
    transaction: number;
    session: number;
};
export declare class SessionSettings {
    private at;
    private readonly custom;
    /** The Postgres instance is gone, and its settings with it. */
    forget(): void;
    /** Give `owner` the session: undo the previous owner's settings and put its own in place. */
    enter(pg: PGlite, owner: SessionOwner): Promise<void>;
    /** After SQL that may have changed settings (outside a transaction): note the owner's. */
    note(pg: PGlite, owner: SessionOwner, sql: string): Promise<void>;
    /** Apply startup settings one by one; the first invalid one throws Postgres's error. */
    start(pg: PGlite, owner: SessionOwner, settings: Record<string, string>): Promise<void>;
    private read;
    private apply;
}
