export declare const DRIVER_PARSERS: Record<number, (x: string) => any>;
/**
 * Query parameters for pgvector columns. PGlite serializes a parameter whose type it doesn't
 * know with toString(), so [1,2,3] arrives as "1,2,3" and vector_in rejects it. vector and
 * halfvec get their OIDs at CREATE EXTENSION time, so they're read per database.
 */
export type Serializers = Record<number, (x: any) => string>;
export declare const BASE_SERIALIZERS: Serializers;
export declare function vectorSerializers(pg: {
    query<T>(sql: string): Promise<{
        rows: T[];
    }>;
}): Promise<Serializers>;
export declare const hasArrayParam: (params: unknown[]) => boolean;
/** Statements that can create or drop the vector types. */
export declare const TOUCHES_EXTENSIONS: RegExp;
