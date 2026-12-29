/** LISTEN/UNLISTEN parsing and NotificationResponse handling for the shared Postgres session. */
export type ListenOp = {
    op: "listen" | "unlisten";
    channel: string;
} | {
    op: "unlisten-all";
};
/** Top-level statements with comments blanked out; quoted text is kept as written. */
export declare function splitStatements(sql: string): string[];
/** LISTEN and UNLISTEN statements in `sql`, in order, with channel names as Postgres folds them. */
export declare function listenOps(sql: string): ListenOp[];
/** SQL text of the simple Query and Parse messages in a run of frontend messages. */
export declare function messagesSql(bytes: Uint8Array): string[];
/** The output without NotificationResponse messages: the engine delivers those itself. */
export declare function stripNotifications(out: Uint8Array): Uint8Array;
/** Tag of the last CommandComplete in a run of backend messages. */
export declare function lastCommandTag(out: Uint8Array): string | undefined;
export declare const quoteIdent: (s: string) => string;
/** Channel names an HTTP stream may ask for: what LISTEN "<name>" accepts unchanged. */
export declare function validChannel(c: unknown): c is string;
