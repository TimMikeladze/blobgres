import { decodeNodes, encodeNodes } from "../replication/pack.js";
const MAGIC = new TextEncoder().encode("PGS3TPL1");
/** Serialize the whole filesystem: every node and every stored chunk. */
export async function buildTemplate(fs) {
    fs.flush(true);
    const rows = fs.storage.sql
        .exec(`SELECT fid, idx, ver, data FROM fs_chunk ORDER BY fid, idx`)
        .toArray();
    const blobs = [];
    const byContent = new Map();
    const chunks = [];
    for (const r of rows) {
        const data = new Uint8Array(r.data);
        const key = data.join();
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
export async function installTemplate(fs, template) {
    for (let i = 0; i < MAGIC.length; i++)
        if (template[i] !== MAGIC[i])
            throw new Error("not a blobgres template");
    const hl = new DataView(template.buffer, template.byteOffset).getUint32(MAGIC.length);
    let off = MAGIC.length + 4;
    const h = JSON.parse(new TextDecoder().decode(template.subarray(off, off + hl)));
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
