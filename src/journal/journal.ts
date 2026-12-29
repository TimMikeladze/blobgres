import type { JournalRecord } from "../fs/do-storage-fs";
import type { BlobStore } from "../replication/blobstore";
import { FencedError } from "../replication/replicator";

/**
 * A durable, fenced commit log in object storage, for hosts whose local disk is not durable
 * (Lambda MicroVMs, Fargate). Every flush is appended here before the request is acknowledged;
 * after a crash the next host restores the last snapshot and replays the log.
 *
 *   <prefix>/j/COMMIT                         conditional manifest of committed generations
 *   <prefix>/j/<generation>/<segment>.log    length | checksum | payload frames
 *
 * The segment write stages bytes. Only the manifest CAS publishes them. A new writer adds
 * a generation and starts a fresh segment. A paused writer may still stage bytes, including
 * recreating a trimmed object, but cannot advance COMMIT. The final segment of each generation
 * is read only up to its committed length. Sealed earlier segments are immutable.
 */

export type JournalMode = "append" | "objects";

export interface JournalEnd {
  seg: number;
  size: number;
  id?: string;
}

interface Generation extends JournalEnd {
  id: string;
  first: number;
}

export interface JournalOptions {
  /** Database prefix, e.g. `tenants/acme`. */
  prefix: string;
  mode: JournalMode;
  writerId: string;
  /** Append mode: roll to a new segment after this many appends. Default 4096 (S3 caps parts at 10,000). */
  segmentRecords?: number;
  /** Append mode: roll after this many bytes. Default 64MB (bounds memory during recovery). */
  segmentBytes?: number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

const T_RECORD = 1;
const T_SEAL = 2;
const MAGIC = new TextEncoder().encode("PGS3JR01");

const fnv = (b: Uint8Array) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < b.length; i++) h = Math.imul(h ^ b[i], 0x01000193);
  return h >>> 0;
};

function frame(type: number, body: Uint8Array): Uint8Array {
  const payload = new Uint8Array(1 + body.length);
  payload[0] = type;
  payload.set(body, 1);
  const out = new Uint8Array(8 + payload.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, payload.length);
  dv.setUint32(4, fnv(payload));
  out.set(payload, 8);
  return out;
}

function* frames(bytes: Uint8Array): Generator<{ type: number; body: Uint8Array }> {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  while (at < bytes.length) {
    if (at + 8 > bytes.length) throw new Error("journal: truncated frame header");
    const len = dv.getUint32(at);
    const sum = dv.getUint32(at + 4);
    const payload = bytes.subarray(at + 8, at + 8 + len);
    if (payload.length !== len) throw new Error("journal: truncated frame");
    if (fnv(payload) !== sum) throw new Error("journal: checksum mismatch");
    yield { type: payload[0], body: payload.subarray(1) };
    at += 8 + len;
  }
}

/** Binary form of a record: magic | u32 header length | header JSON | chunk bytes. */
export function encodeRecord(r: JournalRecord, writer = ""): Uint8Array {
  const header = new TextEncoder().encode(
    JSON.stringify({
      w: writer,
      ver: r.ver, fmt: r.fmt, nextFid: r.nextFid, nodes: r.nodes, deleted: r.deleted, locs: r.locs,
      chunks: r.chunks.map((c) => [c.fid, c.idx, c.ver, c.data.length]),
    }),
  );
  const body = r.chunks.reduce((n, c) => n + c.data.length, 0);
  const out = new Uint8Array(MAGIC.length + 4 + header.length + body);
  out.set(MAGIC, 0);
  new DataView(out.buffer).setUint32(MAGIC.length, header.length);
  out.set(header, MAGIC.length + 4);
  let at = MAGIC.length + 4 + header.length;
  for (const c of r.chunks) {
    out.set(c.data, at);
    at += c.data.length;
  }
  return out;
}

export function decodeRecord(b: Uint8Array): JournalRecord {
  for (let i = 0; i < MAGIC.length; i++) if (b[i] !== MAGIC[i]) throw new Error("not a journal record");
  const hl = new DataView(b.buffer, b.byteOffset).getUint32(MAGIC.length);
  const h = JSON.parse(new TextDecoder().decode(b.subarray(MAGIC.length + 4, MAGIC.length + 4 + hl)));
  let at = MAGIC.length + 4 + hl;
  const chunks = (h.chunks as [number, number, number, number][]).map(([fid, idx, ver, len]) => {
    const data = b.slice(at, at + len);
    at += len;
    return { fid, idx, ver, data };
  });
  return { ver: h.ver, fmt: h.fmt, nextFid: h.nextFid, nodes: h.nodes, deleted: h.deleted, locs: h.locs, chunks };
}

const pad = (n: number) => n.toString().padStart(12, "0");

// The writer must stop, but a client must not automatically resend its last write.
export class UnknownCommit extends FencedError {}

function generations(bytes: Uint8Array): Generation[] {
  let rows;
  try { rows = JSON.parse(new TextDecoder().decode(bytes)); }
  catch { throw new Error("journal: invalid COMMIT"); }
  if (!Array.isArray(rows) || !rows.length) throw new Error("journal: invalid COMMIT");
  const ids = new Set<string>();
  let previous = -1;
  for (const row of rows) {
    if (!row || typeof row.id !== "string" || ids.has(row.id) || row.id.includes("/") ||
        !Number.isSafeInteger(row.first) || row.first < 0 || !Number.isSafeInteger(row.seg) ||
        row.seg < row.first || !Number.isSafeInteger(row.size) || row.size <= 0 ||
        (previous >= 0 && row.first !== previous + 1)) throw new Error("journal: invalid COMMIT");
    ids.add(row.id);
    previous = row.seg;
  }
  return rows;
}

export class Journal {
  readonly store: BlobStore;
  readonly o: Required<Omit<JournalOptions, "log">> & Pick<JournalOptions, "log">;
  /** Current (last) segment, its size and append count. -1: no segment yet. */
  private seg = -1;
  private size = 0;
  private count = 0;
  private opened = false;
  fenced: string | null = null;
  stats = { appends: 0, bytes: 0, ms: 0 };
  /** Where the log ended when open() read it, before this writer's seal. */
  endBeforeSeal: JournalEnd = { seg: -1, size: 0 };

  constructor(store: BlobStore, opts: JournalOptions) {
    this.store = store;
    this.o = { segmentRecords: 4096, segmentBytes: 64 * 2 ** 20, ...opts, prefix: opts.prefix.replace(/\/+$/, "") };
    if (this.o.mode === "append" && !store.append) throw new Error("journal: append mode needs a store with append (S3 Express One Zone)");
  }

  private generations: Generation[] = [];
  private etag: string | null = null;
  private trimmed = 0;

  private get marker() {
    return `${this.o.prefix}/j/COMMIT`;
  }

  private key(id: string, seg: number) {
    return `${this.o.prefix}/j/${id ? id + "/" : ""}${pad(seg)}.log`;
  }

  // First upgrade only. All old binaries must be stopped before changing protocols.
  private async legacy(): Promise<Generation[]> {
    const files = await this.store.list(`${this.o.prefix}/j/`);
    const nums = files
      .flatMap(({ key }) => {
        const n = /^([0-9]+)\.log$/.exec(key.slice(this.o.prefix.length + 3));
        return n ? [Number(n[1])] : [];
      }).sort((a, b) => a - b);
    // A first open can die after staging its seal. Only that single, empty
    // generation is safe to ignore. Never interpret published v2 data as v1.
    for (const { key } of files) {
      const match = /^([^/]+)\/(\d+)\.log$/.exec(key.slice(this.o.prefix.length + 3));
      if (!match) continue;
      const object = await this.store.get(key);
      if (Number(match[2]) !== (nums.at(-1) ?? -1) + 1 || !object) throw new Error("journal: missing COMMIT");
      const staged = [...frames(object.body)];
      if (staged.length !== 1 || staged[0].type !== T_SEAL) throw new Error("journal: missing COMMIT");
    }
    if (!nums.length) return [];
    const seg = nums[nums.length - 1];
    const obj = await this.store.get(this.key("", seg));
    if (!obj) throw new Error("journal: missing legacy tail");
    return [{ id: "", first: nums[0], seg, size: obj.body.length }];
  }

  private async publish(next: Generation[], expected: string | null, appending = false) {
    if (expected === "") throw new Error("journal: missing COMMIT etag");
    const body = JSON.stringify(next);
    let failed: unknown;
    let etag = await this.store.put(this.marker, new TextEncoder().encode(body),
      expected === null ? { ifNoneMatch: "*" } : { ifMatch: expected }).catch((e) => {
        failed = e;
        return null;
      });
    if (!etag) {
      // A retried PUT may report a conflict after the first response was lost.
      const current = await this.store.get(this.marker);
      if (!current || new TextDecoder().decode(current.body) !== body) {
        if (appending) {
          const target = next[next.length - 1];
          const ours = current && generations(current.body).find(g => g.id === target.id);
          // The CAS may have succeeded before the connection broke and a new
          // writer sealed or trimmed our generation. A plain fence would replay SQL.
          if (!ours || ours.seg > target.seg || (ours.seg === target.seg && ours.size >= target.size)) {
            this.fenced = "journal ownership changed during publication";
            throw new UnknownCommit(this.fenced + ". Check the result before retrying.");
          }
        }
        if (failed) throw failed;
        return false;
      }
      if (!current.etag) throw new Error("journal: missing COMMIT etag");
      etag = current.etag;
    }
    this.etag = etag;
    this.generations = next;
    const last = next[next.length - 1];
    this.seg = last.seg;
    this.size = last.size;
    return true;
  }

  /** Has anything been journaled for this database? */
  async exists(): Promise<boolean> {
    return !!(await this.store.get(this.marker)) || (await this.legacy()).length > 0;
  }

  /** Seal a stable committed prefix, then replay it in order, a bounded batch at a time. */
  async open(from = 0, apply?: (records: JournalRecord[]) => void, sealOnly = false): Promise<number> {
    this.opened = false;
    this.trimmed = 0;
    for (let attempt = 0; attempt < 20; attempt++) {
      const marker = await this.store.get(this.marker);
      let prev: Generation[];
      if (marker) prev = generations(marker.body);
      else {
        try { prev = await this.legacy(); }
        catch (e) {
          if (await this.store.get(this.marker)) continue; // another host initialized during listing
          throw e;
        }
      }
      const end = prev[prev.length - 1] ?? { seg: -1, size: 0 };
      if (!sealOnly && (from > Math.max(0, end.seg) || (apply && prev.length && from < prev[0].first)))
        throw new Error("journal: missing replay boundary " + from);
      const id = crypto.randomUUID();
      const seg = end.seg + 1;
      const seal = frame(T_SEAL, new TextEncoder().encode(JSON.stringify({ writer: this.o.writerId, id })));
      await this.store.put(this.key(id, seg), seal);
      if (!await this.publish([...prev, { id, first: seg, seg, size: seal.length }], marker?.etag ?? null)) continue;
      this.endBeforeSeal = { seg: end.seg, size: end.size, id: end.id };
      this.count = 1;
      let total = 0;
      let expected = from;
      for (const g of sealOnly ? [] : prev) {
        if (g.seg < from) continue;
        if (apply && expected < g.first) throw new Error(`journal: replay starts before available segment ${g.first}`);
        const ahead = this.o.mode === "objects" ? 16 : 2;
        for (let i = Math.max(from, g.first); i <= g.seg; i += ahead) {
          const batch = Array.from({ length: Math.min(ahead, g.seg - i + 1) }, (_, n) => i + n);
          const objs = await Promise.all(batch.map((n) => this.store.get(this.key(g.id, n))));
          for (const [k, n] of batch.entries()) {
            const obj = objs[k];
            if (!obj || (n === g.seg && obj.body.length < g.size)) throw new Error(`journal: missing or short segment ${n}`);
            const records: JournalRecord[] = [];
            for (const f of frames(n === g.seg ? obj.body.subarray(0, g.size) : obj.body)) {
              if (f.type === T_RECORD) records.push(decodeRecord(f.body));
              else if (f.type !== T_SEAL) throw new Error(`journal: unknown frame in segment ${n}`);
            }
            if (records.length) apply?.(records);
            total += records.length;
          }
        }
        expected = g.seg + 1;
      }
      this.opened = true;
      this.fenced = null;
      this.o.log?.("journal opened", { segment: this.seg, records: total });
      return total;
    }
    throw new Error("journal: could not seal the log (another writer keeps appending)");
  }

  /** Where the log ends now (after this writer's last append). */
  get end(): JournalEnd {
    return { seg: this.seg, size: this.size, id: this.generations[this.generations.length - 1]?.id };
  }

  /** Where a snapshot taken now should start replay from: records from here on may be newer. */
  get position() {
    return Math.max(0, this.seg);
  }

  /**
   * Append one record durably. Throws FencedError if another writer has opened the log since
   * (this writer must stop acknowledging writes).
   */
  async append(r: JournalRecord): Promise<void> {
    if (this.fenced) throw new FencedError(this.fenced);
    if (!this.opened) throw new Error("journal: open() first");
    const t0 = Date.now();
    const f = frame(T_RECORD, encodeRecord(r, this.o.writerId));
    if (!(await this.tryAppend(f))) {
      this.fenced = "another writer opened the journal";
      throw new FencedError(this.fenced);
    }
    this.stats.appends++;
    this.stats.bytes += f.length;
    this.stats.ms += Date.now() - t0;
  }

  /**
   * Did this exact frame land at `offset`? An append whose response was lost looks, on retry, like
   * someone else wrote first; frames are unique (they carry the writer id), so compare bytes.
   */
  private async landed(key: string, offset: number, f: Uint8Array) {
    const got = await this.store.getRange(key, offset, f.length).catch(() => null);
    if (!got || got.length !== f.length) return false;
    for (let i = 0; i < f.length; i++) if (got[i] !== f[i]) return false;
    return true;
  }

  /** Append a frame with compare-and-swap semantics. False: someone else wrote first. */
  private async tryAppend(f: Uint8Array): Promise<boolean> {
    const roll =
      this.seg < 0 ||
      this.o.mode === "objects" ||
      this.count >= this.o.segmentRecords ||
      this.size + f.length > this.o.segmentBytes;
    const current = this.generations[this.generations.length - 1];
    const seg = this.seg + (roll ? 1 : 0);
    const offset = roll ? 0 : this.size;
    const key = this.key(current.id, seg);
    const staged = this.o.mode === "append"
      ? await this.store.append!(key, offset, f)
      : (await this.store.put(key, f, { ifNoneMatch: "*" })) !== null;
    if (!staged && !await this.landed(key, offset, f)) return false;
    const prev = this.generations.slice(0, -1).filter((g) => g.seg >= this.trimmed);
    if (!await this.publish([...prev, { ...current, seg, size: offset + f.length }], this.etag, true)) return false;
    this.count = roll ? 1 : this.count + 1;
    return true;
  }

  /** Never delete COMMIT or any segment at or after the snapshot replay boundary. */
  async trim(from: number) {
    const limit = Math.min(from, this.seg);
    const owners = new Set(this.generations.map((g) => g.id));
    const dead = (await this.store.list(`${this.o.prefix}/j/`))
      .filter(({ key }) => {
        const m = /^(?:([^/]+)\/)?(\d+)\.log$/.exec(key.slice(this.o.prefix.length + 3));
        return m && owners.has(m[1] ?? "") && Number(m[2]) < limit;
      }).map(({ key }) => key);
    if (dead.length) await this.store.delete(dead);
    this.trimmed = Math.max(this.trimmed, limit);
    return dead.length;
  }
}
