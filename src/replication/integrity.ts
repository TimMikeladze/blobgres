import type { BlobStore } from "./blobstore";
import { decodeIndex, decodeNodes, decodePack } from "./pack";
import { ownerOf, Replicator, type Head } from "./replicator";

// This must work with GET-only bucket credentials. In particular, livePins() may
// clean up abandoned reservations, so read the manifest's pins directly here.
export async function checkBackup(store: Pick<BlobStore, "get">, prefix: string) {
  const required = async (key: string) => {
    const obj = await store.get(key);
    if (!obj) throw new Error("Missing backup object " + key);
    return obj;
  };
  const parse = (b: Uint8Array) => JSON.parse(new TextDecoder().decode(b));
  const start = await required(prefix + "/HEAD");
  const head: Head = parse(start.body);
  if (!head.base || head.pendingFork || head.v !== 1 || !head.nodes) throw new Error("No committed base at " + prefix);
  const pins = new Map<string, Set<string>>();
  for (const key of head.parent?.pins ?? []) {
    const pin = parse((await required(key)).body);
    if (pin.child !== prefix) throw new Error("Wrong pin owner " + key);
    pins.set(key.substring(0, key.lastIndexOf("/pins/")), new Set(pin.keys));
  }
  const objects = new Set(Replicator.keysOf(head));
  let ownBytes = 0, inheritedBytes = 0, packs = 0, legacyPacks = 0;
  const seen = new Set<string>();
  async function read(key: string) {
    const bytes = (await required(key)).body;
    if (!seen.has(key)) {
      const owner = ownerOf(key);
      if (owner === prefix) ownBytes += bytes.length;
      else {
        if (!pins.get(owner)?.has(key)) throw new Error("Missing dependency in pin for " + key);
        inheritedBytes += bytes.length;
      }
      seen.add(key);
    }
    return bytes;
  }
  let hi = head.base.hi;
  for (const point of [head.base, ...head.deltas]) {
    if ("lo" in point && (point.lo !== hi || point.hi <= hi)) throw new Error("Broken version chain at " + point.hi);
    hi = point.hi;
    const nodes = point.nodes ?? (point.hi === head.hi ? head.nodes : undefined);
    if (!nodes) throw new Error("Missing file table reference at " + hi);
    if (!seen.has(nodes)) await decodeNodes(await read(nodes));
    const index = point.index && await decodeIndex(await read(point.index));
    const allowed = new Set(point.packs);
    const ranges = new Map<string, number[]>();
    if (index) {
      for (let i = 0; i < index.rows.length; i += 7) {
        const key = index.packs[index.rows[i+3]];
        if (!allowed.has(key)) throw new Error("Unlisted pack in " + point.index);
        if (!ranges.has(key)) ranges.set(key, []);
        ranges.get(key)!.push(i);
      }
    }
    for (const key of allowed) {
      const bytes = await read(key);
      const pack = await decodePack(bytes).catch(e => { throw new Error(key + ": " + e.message); });
      packs++;
      if (!pack.checksummed) legacyPacks++;
      if (!index) continue;
      const entries = new Map(pack.locs?.map(loc => [loc.fid + "/" + loc.idx, loc]));
      for (const i of ranges.get(key) ?? []) {
        const [fid, idx, ver, , off, len, fmt] = index.rows.subarray(i, i + 7);
        const loc = entries.get(fid + "/" + idx);
        if (!loc || off !== loc.off || ver !== loc.ver || len !== loc.len || fmt !== pack.fmt)
          throw new Error("Invalid indexed range in " + key);
      }
    }
  }
  if (hi !== head.hi || seen.size !== objects.size || !seen.has(head.nodes)) throw new Error("Inconsistent HEAD " + prefix);
  if ((await required(prefix + "/HEAD")).etag !== start.etag) throw new Error("HEAD changed during inspection. Retry on a stable copy.");
  return { version: hi, versions: 1 + head.deltas.length, objects: seen.size, ownBytes, inheritedBytes, packs, legacyPacks };
}
