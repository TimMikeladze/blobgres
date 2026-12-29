/**
 * A freshly initialized PGDATA, stored as DOStorageFS chunks.
 *
 * initdb runs a second Postgres that grows its WASM heap to ~190MB, past a Durable Object's 128MB
 * isolate limit. New databases on Cloudflare copy this template instead (built once by
 * build/build-template.ts), so Postgres boots an existing data directory and stays near 32MB.
 * Chunks are kept in their stored form (zstd, tagged) and written as they are. template0,
 * template1 and postgres are near copies, so each distinct chunk is stored once.
 *
 *   "PGS3TPL1" | u32 headerLength | header JSON | gzip(node table) | chunk data
 *   header: { fmt, nodes: <byte length>, blobs: [length...], chunks: [[fid, idx, ver, blob]...] }
 */
import type { DOStorageFS } from "./do-storage-fs.js";
/** Serialize the whole filesystem: every node and every stored chunk. */
export declare function buildTemplate(fs: DOStorageFS): Promise<Uint8Array>;
/** Write the template into an empty filesystem. Returns the number of chunks written. */
export declare function installTemplate(fs: DOStorageFS, template: Uint8Array): Promise<number>;
