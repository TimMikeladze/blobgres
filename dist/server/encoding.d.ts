/** A JSON.stringify replacer: numbers JSON does not have, by name. */
export declare const nonFinite: (_: string, v: unknown) => unknown;
/** JSON.stringify for anything that may hold query results. */
export declare const toJson: (body: unknown) => string;
/** Undo toJson on a parsed result (or a list of them), in place. */
export declare function reviveFloats<T>(body: T): T;
export declare const byteaText: (b: Uint8Array) => string;
/**
 * A query parameter as JSON can carry it: bigint and non-finite numbers as text, bytes as a bytea
 * literal, typed number arrays (embeddings) as plain arrays. Objects are left to JSON (json columns).
 */
export declare function encodeParam(v: unknown): unknown;
/** Inside json parameters: a bigint would make JSON.stringify throw. */
export declare const jsonParam: (_: string, v: unknown) => unknown;
/** bytea parameters on the server: text as Postgres reads it, or bytes in any form they arrive. */
export declare function byteaParam(v: any): string;
