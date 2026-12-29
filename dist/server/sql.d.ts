export declare class InvalidSqlRequest extends Error {
}
export declare class KeyConflict extends Error {
}
export declare const COPY_FROM_STDIN_MESSAGE = "COPY FROM STDIN is not supported; use INSERT";
/**
 * Keep statement separators and unquoted words. PostgreSQL recognizes nested comments,
 * CR as well as LF, escape strings, and dollar tags only at token boundaries. A quoted
 * token can't start a command, so keep a placeholder for it.
 */
export declare function sqlKeywords(sql: string): string;
export declare const copiesFromStdin: (sql: string) => boolean;
/** The statements in `sql`, with comments and quoted text removed. */
export declare const topLevelCommands: (sql: string) => string[];
export declare const statementCount: (sql: string) => number;
export declare function replayable(sql: string): boolean;
/** PostgreSQL also enforces one command per extended-protocol Parse for query and transaction. */
export declare function validateSql(sql: string, exec?: boolean): void;
