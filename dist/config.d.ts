/**
 * Postgres settings tuned for a 128MB isolate and chunked, replicated storage.
 * - small buffers: the isolate cap covers WASM heap + JS heap + chunk cache
 * - small WAL footprint, no recycling/zero-fill: less storage and less to replicate
 * - no full-page images: they exist to repair torn pages, and pages here are never torn (a page
 *   never spans a 64KB chunk, every chunk is written whole in a transaction, and replication,
 *   journal replay and restores all move whole chunks of one consistent version). Without them a
 *   random-row update writes ~10% fewer rows and later reads of its pages ~70% fewer.
 * - no progress messages from crash recovery: their timer outlives it here, where recovery and
 *   queries share a process, and interrupts.ts would take it for a statement_timeout
 */
export declare const DEFAULT_POSTGRESQL_CONF: string[];
/** PGlite's main module minimum memory after build/build-wasm.mjs patching. */
export declare const INITIAL_MEMORY: number;
