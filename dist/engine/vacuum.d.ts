import type { PGlite } from "@electric-sql/pglite";
/**
 * Autovacuum. Postgres runs it in background processes, which this build does not have, so
 * the engine picks tables by the same rules (autovacuum_* settings and storage parameters) and
 * runs VACUUM and ANALYZE itself between requests.
 */
/** Dead and modified row counts not yet cleaned up, per table: Postgres keeps them in memory only. */
export type Carried = Record<string, {
    dead: number;
    mod: number;
    ins: number;
}>;
export interface VacuumTask {
    oid: string;
    table: string;
    sql: string;
}
/**
 * Tables that are due, most dead rows first, and the counts to carry over a restart. `carried` is
 * what was stored before this Postgres instance started.
 */
export declare function dueTables(pg: PGlite, carried: Carried): Promise<{
    tasks: VacuumTask[];
    counts: Carried;
}>;
