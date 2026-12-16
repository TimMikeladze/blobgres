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
import type { DOStorageFS } from "./do-storage-fs";
import { decodeNodes, encodeNodes } from "../replication/pack";

const MAGIC = new TextEncoder().encode("PGS3TPL1");

/** Serialize the whole filesystem: every node and every stored chunk. */
export async function buildTemplate(fs: DOStorageFS): Promise<Uint8Array> {
  fs.flush(true);
  const rows = fs.storage.sql
    .exec<{ fid: number; idx: number; ver: number; data: ArrayBuffer | Uint8Array }>(`SELECT fid, idx, ver, data FROM fs_chunk ORDER BY fid, idx`)
    .toArray();
  const blobs: Uint8Array[] = [];
  const byContent = new Map<string, number>();
  const chunks: number[][] = [];
  for (const r of rows) {
    const data = new Uint8Array(r.data as ArrayBuffer);
    const key = Buffer.from(data).toString("base64");
    let b = byContent.get(key);
    if (b === undefined) {
      b = blobs.push(data.slice()) - 1;
      byContent.set(key, b);
    }
    chunks.push([Number(r.fid), Number(r.idx), Number(r.ver), b]);
  }
  const nodes = await encodeNodes(fs.listNodes());
  const header = new TextEncoder().encode(JSON.stringify({ fmt: 2, nodes: nodes.length, blobs: blobs.map((b) => b.length), chunks }));
  const parts = [MAGIC, new Uint8Array(4), header, nodes, ...blobs];
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  new DataView(out.buffer).setUint32(MAGIC.length, header.length);
  return out;
}

/** Write the template into an empty filesystem. Returns the number of chunks written. */
export async function installTemplate(fs: DOStorageFS, template: Uint8Array): Promise<number> {
  for (let i = 0; i < MAGIC.length; i++) if (template[i] !== MAGIC[i]) throw new Error("not a blobgres template");
  const hl = new DataView(template.buffer, template.byteOffset).getUint32(MAGIC.length);
  let off = MAGIC.length + 4;
  const h = JSON.parse(new TextDecoder().decode(template.subarray(off, off + hl))) as {
    fmt: number;
    nodes: number;
    blobs: number[];
    chunks: [number, number, number, number][];
  };
  off += hl;
  const nodes = await decodeNodes(template.subarray(off, off + h.nodes));
  off += h.nodes;
  const blobs = h.blobs.map((len) => template.subarray(off, (off += len)));
  // Copies: a view would bind its whole underlying buffer in some SQLite drivers.
  const chunks = h.chunks.map(([fid, idx, ver, b]) => ({ fid, idx, ver, data: blobs[b].slice() }));
  fs.storage.transactionSync(() => fs.restoreChunks(chunks, h.fmt));
  fs.restoreNodes(nodes, chunks.reduce((m, c) => Math.max(m, c.ver), 0));
  return chunks.length;
}
