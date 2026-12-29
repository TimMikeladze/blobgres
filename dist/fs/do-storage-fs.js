import { BaseFilesystem, ERRNO_CODES } from "@electric-sql/pglite/basefs";
import { blob } from "./storage.js";
import { decodeChunkInto, encodeChunk } from "./codec.js";
/**
 * A PGlite filesystem that keeps PGDATA in SQLite (Cloudflare Durable Object storage),
 * so databases can be far larger than the isolate's memory.
 *
 * Layout
 *   fs_node(path, fid, mode, size, mtime)   one row per file/dir, paths relative to PGDATA
 *   fs_chunk(fid, idx, ver, data)           64KB chunks of file content, keyed by stable file id
 *   fs_cow(fid, idx, ver, data)             copy-on-write saves while a replication cut is shipping
 *   fs_meta(k, v)                           counters + replication state
 *
 * Durability & ordering
 *   Writes land in an in-memory chunk cache. `flush()` writes dirty chunks and nodes in one
 *   SQLite transaction, so storage always holds a crash-consistent image of PGDATA. The sync
 *   after each query persists WAL and may leave data-file chunks dirty (deferDataWrites):
 *   storage then holds WAL that is ahead of the data pages, which is exactly what Postgres
 *   recovers from (WAL before data is preserved; pages are never torn because a page never
 *   spans chunks). Metadata operations (unlink/rename/truncate) and cuts flush everything
 *   first, so on-disk state follows program order.
 *
 * Billing (Cloudflare charges per SQLite row written, index entries included)
 *   A commit writes one row: the WAL chunk. No secondary index on fs_chunk, mtime-only node
 *   changes stay in memory, and data pages written back by Postgres coalesce in the cache.
 *
 * Replication cuts
 *   Every chunk row carries `ver`, the value of a counter at the time it was flushed.
 *   `beginCut()` flushes, then bumps the counter: chunks with ver in (lo, hi] form a consistent
 *   delta. While a cut is open, any chunk in that range that is about to be overwritten or
 *   deleted is first copied to fs_cow, so the cut can be streamed out across many awaits.
 *   There is no index on ver: incremental cuts read the chunks noted as written since the last
 *   cut (`written`); the first cut after load or a restore scans fs_chunk instead.
 */
export const CHUNK_SIZE = 64 * 1024;
/** Rewritten at the end of every checkpoint, after the data pages the checkpoint covers. */
const PG_CONTROL = "/global/pg_control";
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const EIO = 29; // Emscripten errno for EIO
class FsError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code === "EIO" ? EIO : ERRNO_CODES[code];
    }
}
/**
 * Files whose chunks may be evicted: main-fork segments of user relations (relfilenode >= 16384;
 * system catalogs below that are read at every boot), at least 1MB.
 */
const EVICTABLE_PATH = /\/base\/\d+\/(\d+)(\.\d+)?$/;
const FIRST_USER_RELFILENODE = 16384;
const MIN_EVICT_FILE = 1 << 20;
const WINDOW_SHIFT = 6; // LRU granularity: 64 chunks = 4MB
const norm = (p) => {
    const parts = p.split("/").filter((s) => s && s !== ".");
    return "/" + parts.join("/");
};
const parentOf = (p) => (p === "/" ? "/" : norm(p.slice(0, p.lastIndexOf("/")) || "/"));
const baseName = (p) => p.slice(p.lastIndexOf("/") + 1);
const EMPTY = new Uint8Array(0);
/** All-zero chunks (WAL pre-allocation, sparse extends) are stored as empty blobs. */
const isZero = (d, len) => {
    const words = new Uint32Array(d.buffer, d.byteOffset, len >>> 2);
    for (let i = 0; i < words.length; i++)
        if (words[i] !== 0)
            return false;
    for (let i = words.length << 2; i < len; i++)
        if (d[i] !== 0)
            return false;
    return true;
};
const ckey = (fid, idx) => fid * 1_000_000_000 + idx; // idx < 1e9 chunks (64TB/file)
/** Past this many chunks written between cuts, stop tracking them and let the next cut scan. */
const MAX_TRACKED = 100_000;
export class DOStorageFS extends BaseFilesystem {
    storage;
    nodes = new Map();
    children = new Map();
    fds = new Map();
    nextFd = 3;
    cache = new Map(); // insertion order = LRU
    fidIndex = new Map();
    dirtyNodes = new Set();
    dirtyCount = 0;
    nextFid = 1;
    ver = 1;
    cut = null;
    /** Version at which the last persisted change happened (chunks or nodes). */
    changedVer = 0;
    cowSaved = new Set();
    cacheLimit;
    dirtyLimit;
    deferData;
    /**
     * pg_control was written: a checkpoint finished. pg_control is a deferred file itself, so it
     * can never persist ahead of the pages the checkpoint covers; flushing everything at the next
     * sync just makes the checkpoint count promptly, so crash recovery replays less WAL.
     */
    barrierDirty = false;
    /**
     * Chunk rows written since cuts started being tracked (chunk key -> ver), so an
     * incremental cut reads exactly those instead of scanning fs_chunk: there is no index on ver,
     * and Cloudflare bills every row a scan reads. Complete for versions above `trackedFrom`.
     * Off (Infinity) until a cut has scanned once: chunks written before this instance started,
     * bulk restores and overflow are only found by scanning.
     */
    written = new Map();
    /** Chunk bytes written to fs_chunk so far (monotonic), for storedBytesAtMost(). */
    writtenBytes = 0;
    measured = null;
    trackedFrom = Infinity;
    /** The open cut's live chunks in (fid, idx) order, when tracking covered it. */
    cutKeys = null;
    onFlush;
    codec;
    misses = new Map();
    /** Last access tick per 4MB window, for eviction order (in memory; unknown = coldest). */
    windowTick = new Map();
    tick = 0;
    /** True when some chunk may live only in object storage (fs_loc rows without local data). */
    hasLocs = false;
    /** Changes since the last takeJournal() (only tracked when journaling is on). */
    journaling = false;
    jChunks = new Set();
    jNodes = new Set();
    jLocs = new Set();
    /** WAL was written since the last takeJournal(): a commit may be waiting to become durable. */
    jWal = false;
    /** Stored chunk format: 1 = raw (legacy), 2 = tagged (raw or compressed). */
    fmt = 2;
    stats = { flushes: 0, chunkReads: 0, chunkWrites: 0, cacheHits: 0 };
    constructor(storage, opts = {}) {
        super("/", { debug: opts.debug ?? false });
        this.storage = storage;
        this.cacheLimit = Math.max(1, Math.floor((opts.cacheBytes ?? 16 * 2 ** 20) / CHUNK_SIZE));
        this.dirtyLimit = Math.max(1, Math.floor((opts.maxDirtyBytes ?? 8 * 2 ** 20) / CHUNK_SIZE));
        this.onFlush = opts.onFlush;
        this.deferData = opts.deferDataWrites ?? true;
        this.codec = opts.codec;
        this.load();
    }
    // ---------------------------------------------------------------- setup
    load() {
        const sql = this.storage.sql;
        sql.exec(`CREATE TABLE IF NOT EXISTS fs_node(path TEXT PRIMARY KEY, fid INTEGER NOT NULL, mode INTEGER NOT NULL, size INTEGER NOT NULL, mtime INTEGER NOT NULL)`);
        sql.exec(`CREATE TABLE IF NOT EXISTS fs_chunk(fid INTEGER NOT NULL, idx INTEGER NOT NULL, ver INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(fid, idx)) WITHOUT ROWID`);
        // No index on ver: every chunk write would pay for a second row. Cuts scan in key order.
        sql.exec(`DROP INDEX IF EXISTS fs_chunk_ver`);
        sql.exec(`CREATE TABLE IF NOT EXISTS fs_cow(fid INTEGER NOT NULL, idx INTEGER NOT NULL, ver INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(fid, idx)) WITHOUT ROWID`);
        sql.exec(`CREATE TABLE IF NOT EXISTS fs_meta(k TEXT PRIMARY KEY, v)`);
        // Tiering: where committed chunks live in object storage (pack ids index fs_pack).
        sql.exec(`CREATE TABLE IF NOT EXISTS fs_pack(id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, bytes INTEGER NOT NULL)`);
        for (const t of ["fs_loc", "fs_ship_loc", "fs_cut_loc"]) {
            sql.exec(`CREATE TABLE IF NOT EXISTS ${t}(fid INTEGER NOT NULL, idx INTEGER NOT NULL, ver INTEGER NOT NULL, pack INTEGER NOT NULL, off INTEGER NOT NULL, len INTEGER NOT NULL, fmt INTEGER NOT NULL, PRIMARY KEY(fid, idx)) WITHOUT ROWID`);
        }
        // Remote chunks re-keyed to a new file id by truncate(): shipped with the next cut's index.
        sql.exec(`CREATE TABLE IF NOT EXISTS fs_alias(fid INTEGER NOT NULL, idx INTEGER NOT NULL, ver INTEGER NOT NULL, PRIMARY KEY(fid, idx)) WITHOUT ROWID`);
        this.hasLocs = !!sql.exec(`SELECT 1 AS x FROM fs_loc LIMIT 1`).toArray().length;
        for (const r of sql.exec(`SELECT k, v FROM fs_meta`).toArray()) {
            if (r.k === "nextFid")
                this.nextFid = Number(r.v);
            if (r.k === "ver")
                this.ver = Number(r.v);
            if (r.k === "cut" && r.v)
                this.cut = JSON.parse(String(r.v));
            if (r.k === "changedVer")
                this.changedVer = Number(r.v);
            if (r.k === "chunkFormat")
                this.fmt = Number(r.v);
        }
        const hasFormat = sql.exec(`SELECT COUNT(*) AS c FROM fs_meta WHERE k='chunkFormat'`).toArray()[0];
        if (!Number(hasFormat?.c)) {
            // Existing data without a recorded format predates codecs: raw chunks (format 1).
            const any = sql.exec(`SELECT COUNT(*) AS c FROM fs_chunk`).toArray()[0];
            this.fmt = Number(any?.c) > 0 ? 1 : 2;
            this.setMeta("chunkFormat", this.fmt);
        }
        for (const r of sql.exec(`SELECT path, fid, mode, size, mtime FROM fs_node`).toArray()) {
            this.addNode({ path: r.path, fid: Number(r.fid), mode: Number(r.mode), size: Number(r.size), mtime: Number(r.mtime) });
        }
        if (!this.nodes.has("/")) {
            const root = { path: "/", fid: 0, mode: S_IFDIR | 0o700, size: 0, mtime: Date.now() };
            this.addNode(root);
            this.persistNode(root);
        }
    }
    /** True when PGDATA has never been initialized here. */
    isEmpty() {
        return this.nodes.size <= 1;
    }
    addNode(n) {
        this.nodes.set(n.path, n);
        if (n.fid)
            this.fidIndex.set(n.fid, n);
        if (n.path !== "/") {
            const p = parentOf(n.path);
            let set = this.children.get(p);
            if (!set)
                this.children.set(p, (set = new Set()));
            set.add(baseName(n.path));
        }
        if (n.fid === 0 && !this.children.has(n.path))
            this.children.set(n.path, new Set());
    }
    dropNode(path) {
        const n = this.nodes.get(path);
        if (n?.fid && this.fidIndex.get(n.fid) === n)
            this.fidIndex.delete(n.fid);
        this.nodes.delete(path);
        this.children.get(parentOf(path))?.delete(baseName(path));
        this.children.delete(path);
        this.dirtyNodes.delete(path);
    }
    /** Record that storage changed at the current version (cheap: one meta write per cut). */
    noteChange() {
        if (this.changedVer !== this.ver) {
            this.changedVer = this.ver;
            this.setMeta("changedVer", this.ver);
        }
    }
    /** Highest version that holds persisted changes. */
    get lastChangeVersion() {
        return this.changedVer;
    }
    persistNode(n) {
        this.noteChange();
        if (this.journaling)
            this.jNodes.add(n.path);
        this.storage.sql.exec(`INSERT INTO fs_node(path, fid, mode, size, mtime) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET fid=excluded.fid, mode=excluded.mode, size=excluded.size, mtime=excluded.mtime`, n.path, n.fid, n.mode, n.size, n.mtime);
    }
    setMeta(k, v) {
        this.storage.sql.exec(`INSERT INTO fs_meta(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v`, k, v);
    }
    getMeta(k) {
        return this.storage.sql.exec(`SELECT v FROM fs_meta WHERE k=?`, k).toArray()[0]?.v;
    }
    putMeta(k, v) {
        this.setMeta(k, v);
    }
    resolve(path) {
        const n = this.nodes.get(norm(path));
        if (!n)
            throw new FsError("ENOENT", `No such file or directory: ${path}`);
        return n;
    }
    file(fd) {
        const n = this.fds.get(fd);
        if (!n)
            throw new FsError("EBADF", `Bad file descriptor ${fd}`);
        if (n.fid === 0)
            throw new FsError("EISDIR", `Is a directory: ${n.path}`);
        return n;
    }
    /** A node removed from the tree while still open: its writes are discarded on flush. */
    isLive(n) {
        return this.nodes.get(n.path) === n;
    }
    /** transactionSync that tolerates re-entry (flushes can happen inside other operations). */
    txDepth = 0;
    tx(fn) {
        if (this.txDepth > 0)
            return fn();
        this.txDepth++;
        try {
            return this.storage.transactionSync(fn);
        }
        finally {
            this.txDepth--;
        }
    }
    // ---------------------------------------------------------------- chunk cache
    touch(e) {
        const k = ckey(e.fid, e.idx);
        this.cache.delete(k);
        this.cache.set(k, e);
    }
    chunk(fid, idx) {
        const k = ckey(fid, idx);
        this.windowTick.set(ckey(fid, idx >> WINDOW_SHIFT), ++this.tick);
        const hit = this.cache.get(k);
        if (hit) {
            this.stats.cacheHits++;
            this.touch(hit);
            return hit;
        }
        this.stats.chunkReads++;
        const row = this.storage.sql
            .exec(`SELECT data FROM fs_chunk WHERE fid=? AND idx=?`, fid, idx)
            .toArray()[0];
        if (!row)
            this.checkRemote(fid, idx);
        const data = new Uint8Array(CHUNK_SIZE);
        if (row)
            this.decodeInto(blob(row.data), data);
        const e = { fid, idx, data, dirty: false };
        // Make room *before* inserting: the caller is about to use (and maybe dirty) this entry.
        this.evictCache(1);
        this.cache.set(k, e);
        return e;
    }
    /** Cache entry for a chunk about to be fully overwritten: no storage read. */
    blankChunk(fid, idx) {
        const k = ckey(fid, idx);
        this.windowTick.set(ckey(fid, idx >> WINDOW_SHIFT), ++this.tick);
        const hit = this.cache.get(k);
        if (hit) {
            this.touch(hit);
            return hit;
        }
        const e = { fid, idx, data: new Uint8Array(CHUNK_SIZE), dirty: false };
        this.evictCache(1);
        this.cache.set(k, e);
        return e;
    }
    /** Remote-only, not cached: reading it would fault. */
    remoteOnly(fid, idx) {
        if (!this.hasLocs || this.cache.has(ckey(fid, idx)))
            return false;
        if (this.storage.sql.exec(`SELECT 1 AS x FROM fs_chunk WHERE fid=? AND idx=?`, fid, idx).toArray().length)
            return false;
        return this.isRemote(fid, idx);
    }
    /** Chunk content (cache or storage) without inserting into the cache. */
    readChunkRaw(fid, idx) {
        const data = new Uint8Array(CHUNK_SIZE);
        const hit = this.cache.get(ckey(fid, idx));
        if (hit) {
            data.set(hit.data);
            return data;
        }
        const row = this.storage.sql.exec(`SELECT data FROM fs_chunk WHERE fid=? AND idx=?`, fid, idx).toArray()[0];
        if (!row)
            this.checkRemote(fid, idx);
        if (row)
            this.decodeInto(blob(row.data), data);
        return data;
    }
    /** A chunk with no local row is either sparse (zeros) or lives only in object storage. */
    isRemote(fid, idx) {
        if (!this.hasLocs)
            return false;
        const r = this.storage.sql.exec(`SELECT len FROM fs_loc WHERE fid=? AND idx=?`, fid, idx).toArray()[0];
        return !!r && Number(r.len) > 0; // len 0 = an all-zero chunk: nothing to fetch
    }
    /**
     * Fault: the chunk is in object storage only. Record it and fail the read with EIO; Postgres
     * turns that into an ordinary ERROR, the caller fetches takeMisses() and retries the statement.
     */
    checkRemote(fid, idx) {
        if (this.isRemote(fid, idx)) {
            this.misses.set(ckey(fid, idx), { fid, idx });
            throw new FsError("EIO", `chunk ${fid}:${idx} is not local`);
        }
    }
    /** Chunks that reads faulted on since the last call. */
    takeMisses() {
        const out = [...this.misses.values()].map((m) => ({ ...m, size: this.fidIndex.get(m.fid)?.size ?? 0 }));
        this.misses.clear();
        return out;
    }
    /**
     * Forget the PGlite instance that used this filesystem (after close, or after a failed boot):
     * the base class keeps a reference to it, which would keep its wasm memory alive.
     */
    releaseInstance() {
        this.flush();
        this.pg = undefined;
        this.fds.clear();
    }
    // ---------------------------------------------------------------- commit journal
    /**
     * Track every change so it can be shipped to a durable journal after each flush (for hosts
     * whose local storage is not durable). Changes before this call are not tracked.
     */
    enableJournal() {
        this.journaling = true;
    }
    get journalPending() {
        return this.jChunks.size + this.jNodes.size + this.jLocs.size > 0;
    }
    /**
     * Does acknowledging the current request need a journal append? Only if WAL was written: every
     * commit writes WAL, and WAL is what makes it recoverable. Other changes (pages written back
     * after reads set hint bits, checkpoints) can wait for the next append, which takes everything
     * pending, so the journal always holds a consistent state.
     */
    get journalNeedsAppend() {
        this.flush(true);
        return this.jWal;
    }
    /**
     * Everything that changed since the last call, as current state (chunk rows, node rows or their
     * deletion, moved remote locations), or null. Call right after flush(): the record then makes
     * the flushed state durable once it is in the journal. Applying records in order on top of an
     * older state reproduces this one (chunks: highest version wins; nodes: last record wins).
     */
    takeJournal() {
        this.flush(true);
        if (!this.journalPending)
            return null;
        const sql = this.storage.sql;
        const chunks = [];
        for (const k of this.jChunks) {
            const fid = Math.floor(k / 1_000_000_000);
            const idx = k % 1_000_000_000;
            const r = sql.exec(`SELECT ver, data FROM fs_chunk WHERE fid=? AND idx=?`, fid, idx).toArray()[0];
            if (r)
                chunks.push({ fid, idx, ver: Number(r.ver), data: blob(r.data).slice() });
        }
        const nodes = [];
        const deleted = [];
        for (const p of this.jNodes) {
            const n = this.nodes.get(p);
            if (n)
                nodes.push({ ...n });
            else
                deleted.push(p);
        }
        const locs = [];
        for (const k of this.jLocs) {
            const fid = Math.floor(k / 1_000_000_000);
            const idx = k % 1_000_000_000;
            const r = sql
                .exec(`SELECT l.ver, p.key, l.off, l.len, l.fmt FROM fs_loc l JOIN fs_pack p ON p.id=l.pack WHERE l.fid=? AND l.idx=?`, fid, idx)
                .toArray()[0];
            if (r)
                locs.push({ fid, idx, ver: Number(r.ver), key: String(r.key), off: Number(r.off), len: Number(r.len), fmt: Number(r.fmt) });
        }
        this.jChunks.clear();
        this.jNodes.clear();
        this.jLocs.clear();
        this.jWal = false;
        return { ver: this.ver, fmt: this.fmt, nextFid: this.nextFid, chunks, nodes, deleted, locs };
    }
    /**
     * Replay journal records (in order) on top of the current state, e.g. after restoring the last
     * snapshot from object storage. Returns how many were applied.
     */
    applyJournal(records) {
        if (!records.length)
            return 0;
        const final = new Map();
        for (const n of this.nodes.values())
            final.set(n.path, { ...n });
        let maxVer = this.ver;
        let nextFid = this.nextFid;
        this.tx(() => {
            const sql = this.storage.sql;
            for (const r of records) {
                // Versions only advance per snapshot cut, so many records carry the same version for a
                // chunk: the journal's order decides, later records win ties.
                this.restoreChunks(r.chunks.map((c) => ({ ...c })), r.fmt, { replaceEqual: true });
                for (const l of r.locs) {
                    const id = this.packId(l.key, 0);
                    sql.exec(`INSERT OR REPLACE INTO fs_loc(fid, idx, ver, pack, off, len, fmt) VALUES (?, ?, ?, ?, ?, ?, ?)`, l.fid, l.idx, l.ver, id, l.off, l.len, l.fmt);
                    sql.exec(`INSERT OR REPLACE INTO fs_alias(fid, idx, ver) VALUES (?, ?, ?)`, l.fid, l.idx, l.ver);
                    this.hasLocs = true;
                }
                for (const p of r.deleted)
                    final.delete(p);
                for (const n of r.nodes)
                    final.set(n.path, { ...n });
                maxVer = Math.max(maxVer, r.ver);
                nextFid = Math.max(nextFid, r.nextFid);
            }
            this.nextFid = nextFid;
            this.setMeta("nextFid", nextFid);
            this.restoreNodes([...final.values()], maxVer);
        });
        return records.length;
    }
    // ---------------------------------------------------------------- tiering
    /** Run `fn` atomically (re-entrant). Used by the replicator to pair storage and state updates. */
    atomic(fn) {
        return this.tx(fn);
    }
    /** Some chunk may live only in object storage. */
    get tiered() {
        return this.hasLocs;
    }
    packId(key, bytes) {
        const sql = this.storage.sql;
        sql.exec(`INSERT INTO fs_pack(key, bytes) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET bytes=MAX(bytes, excluded.bytes)`, key, bytes);
        return Number(sql.exec(`SELECT id FROM fs_pack WHERE key=?`, key).toArray()[0].id);
    }
    /** Record where the chunks of a just-uploaded pack live (pending until the cut commits). */
    addShipLocs(key, bytes, fmt, locs) {
        this.tx(() => {
            const id = this.packId(key, bytes);
            for (const l of locs) {
                this.storage.sql.exec(`INSERT OR REPLACE INTO fs_ship_loc(fid, idx, ver, pack, off, len, fmt) VALUES (?, ?, ?, ?, ?, ?, ?)`, l.fid, l.idx, l.ver, id, l.off, l.len, fmt);
            }
        });
    }
    /** Distinct pack keys referenced (not re-shipped) by the open base cut. */
    cutRefPacks() {
        return this.storage.sql
            .exec(`SELECT key, bytes FROM fs_pack WHERE id IN (SELECT DISTINCT pack FROM fs_cut_loc) ORDER BY key`)
            .toArray()
            .map((r) => ({ key: String(r.key), bytes: Number(r.bytes) }));
    }
    /**
     * The location index for the open cut: chunks shipped in it, plus (for a base) chunks it refers
     * to in older packs. `remap` renames pack keys (packs copied during a detach).
     */
    cutIndex(remap = {}) {
        const sql = this.storage.sql;
        const packs = [];
        const sizes = [];
        const slot = new Map();
        for (const r of sql.exec(`SELECT id, key, bytes FROM fs_pack WHERE id IN (SELECT pack FROM fs_ship_loc UNION SELECT pack FROM fs_cut_loc)`).toArray()) {
            slot.set(Number(r.id), packs.length);
            packs.push(remap[String(r.key)] ?? String(r.key));
            sizes.push(Number(r.bytes));
        }
        const n = Number(sql.exec(`SELECT (SELECT COUNT(*) FROM fs_ship_loc) + (SELECT COUNT(*) FROM fs_cut_loc) AS c`).toArray()[0].c);
        const rows = new Uint32Array(n * 7);
        let i = 0;
        for (const t of ["fs_ship_loc", "fs_cut_loc"]) {
            let after = { fid: -1, idx: -1 };
            while (true) {
                const page = sql
                    .exec(`SELECT fid, idx, ver, pack, off, len, fmt FROM ${t} WHERE (fid>? OR (fid=? AND idx>?)) ORDER BY fid, idx LIMIT 4096`, after.fid, after.fid, after.idx)
                    .toArray();
                for (const r of page) {
                    rows.set([Number(r.fid), Number(r.idx), Number(r.ver), slot.get(Number(r.pack)), Number(r.off), Number(r.len), Number(r.fmt)], i * 7);
                    i++;
                }
                if (page.length < 4096)
                    break;
                after = { fid: Number(page[page.length - 1].fid), idx: Number(page[page.length - 1].idx) };
            }
        }
        return { packs, sizes, rows: rows.subarray(0, i * 7) };
    }
    /**
     * The open cut committed: its chunk locations become authoritative. A base replaces the whole
     * table (it was built from a snapshot of it); a delta adds to it.
     */
    commitLocs(kind, hi, remap = {}) {
        this.tx(() => {
            const sql = this.storage.sql;
            for (const [from, to] of Object.entries(remap))
                sql.exec(`UPDATE fs_pack SET key=? WHERE key=?`, to, from);
            if (kind === "base") {
                sql.exec(`DELETE FROM fs_loc`);
                sql.exec(`INSERT INTO fs_loc SELECT * FROM fs_cut_loc`);
                sql.exec(`INSERT OR REPLACE INTO fs_loc SELECT * FROM fs_ship_loc`);
                // Locations for files removed since the cut are dead.
                sql.exec(`DELETE FROM fs_loc WHERE fid NOT IN (SELECT fid FROM fs_node WHERE fid > 0)`);
                sql.exec(`DELETE FROM fs_pack WHERE id NOT IN (SELECT DISTINCT pack FROM fs_loc)`);
            }
            else {
                sql.exec(`INSERT INTO fs_loc SELECT * FROM fs_ship_loc WHERE true
           ON CONFLICT(fid, idx) DO UPDATE SET ver=excluded.ver, pack=excluded.pack, off=excluded.off, len=excluded.len, fmt=excluded.fmt
           WHERE excluded.ver >= fs_loc.ver`);
                sql.exec(`DELETE FROM fs_loc WHERE fid IN (SELECT DISTINCT fid FROM fs_ship_loc) AND fid NOT IN (SELECT fid FROM fs_node WHERE fid > 0)`);
            }
            sql.exec(`DELETE FROM fs_alias WHERE ver <= ?`, hi);
            sql.exec(`DELETE FROM fs_ship_loc`);
            sql.exec(`DELETE FROM fs_cut_loc`);
            this.hasLocs = !!sql.exec(`SELECT 1 AS x FROM fs_loc LIMIT 1`).toArray().length;
        });
    }
    /**
     * Restore chunk locations from an index (lazy restore). Highest version per chunk wins, so
     * indexes may be applied in any order. Caller wraps in a transaction.
     */
    restoreLocs(ix) {
        const sql = this.storage.sql;
        const ids = ix.packs.map((k, i) => this.packId(k, ix.sizes[i] ?? 0));
        const r = ix.rows;
        for (let i = 0; i < r.length; i += 7) {
            sql.exec(`INSERT INTO fs_loc(fid, idx, ver, pack, off, len, fmt) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(fid, idx) DO UPDATE SET ver=excluded.ver, pack=excluded.pack, off=excluded.off, len=excluded.len, fmt=excluded.fmt
         WHERE excluded.ver > fs_loc.ver`, r[i], r[i + 1], r[i + 2], ids[r[i + 3]], r[i + 4], r[i + 5], r[i + 6]);
        }
        if (r.length)
            this.hasLocs = true;
    }
    /** Remote-only chunks of one file in [from, to], in index order. */
    remoteLocs(fid, from, to, limit = 1 << 30) {
        return this.storage.sql
            .exec(`SELECT l.idx, l.ver, p.key, l.off, l.len, l.fmt FROM fs_loc l JOIN fs_pack p ON p.id = l.pack
         WHERE l.fid=? AND l.idx BETWEEN ? AND ?
           AND NOT EXISTS (SELECT 1 FROM fs_chunk c WHERE c.fid=l.fid AND c.idx=l.idx)
         ORDER BY l.idx LIMIT ?`, fid, from, to, limit)
            .toArray()
            .map((r) => ({ fid, idx: Number(r.idx), ver: Number(r.ver), key: String(r.key), off: Number(r.off), len: Number(r.len), fmt: Number(r.fmt) }));
    }
    /** Files that have remote-only chunks: fid, path, size, and how many chunks are remote. */
    remoteFiles() {
        if (!this.hasLocs)
            return [];
        const out = [];
        for (const r of this.storage.sql
            .exec(`SELECT l.fid, COUNT(*) AS c FROM fs_loc l
         WHERE NOT EXISTS (SELECT 1 FROM fs_chunk c WHERE c.fid=l.fid AND c.idx=l.idx) GROUP BY l.fid`)
            .toArray()) {
            const n = this.fidIndex.get(Number(r.fid));
            if (!n)
                continue;
            out.push({ fid: n.fid, path: n.path, size: n.size, chunks: Number(r.c), evictable: this.evictable(n) });
        }
        return out;
    }
    /**
     * Install fetched chunks (stored form). A chunk is installed only if its location is still the
     * current one and no local copy appeared meanwhile; returns how many were installed.
     */
    installRemote(chunks) {
        let n = 0;
        this.tx(() => {
            const sql = this.storage.sql;
            for (const c of chunks) {
                if (!this.fidIndex.has(c.fid))
                    continue;
                const cur = sql.exec(`SELECT ver FROM fs_loc WHERE fid=? AND idx=?`, c.fid, c.idx).toArray()[0];
                if (!cur || Number(cur.ver) !== c.ver)
                    continue;
                let data = c.data;
                if (c.fmt !== this.fmt && data.length) {
                    if (c.fmt === 1)
                        data = this.encode(data);
                    else {
                        const raw = new Uint8Array(CHUNK_SIZE);
                        decodeChunkInto(data, raw, this.codec);
                        data = raw;
                    }
                }
                sql.exec(`INSERT OR IGNORE INTO fs_chunk(fid, idx, ver, data) VALUES (?, ?, ?, ?)`, c.fid, c.idx, c.ver, data);
                this.writtenBytes += data.length;
                this.noteWritten(c.fid, c.idx, c.ver);
                n++;
            }
        });
        return n;
    }
    evictable(n) {
        if (n.fid === 0 || n.size < MIN_EVICT_FILE)
            return false;
        const m = EVICTABLE_PATH.exec(n.path);
        return !!m && Number(m[1]) >= FIRST_USER_RELFILENODE;
    }
    /**
     * Drop local copies of committed chunks, coldest 4MB windows first, until about `bytes` have
     * been freed. Only relation data files are eligible, never a file's last chunk (relations grow
     * by writing into it), and only chunks whose current version is in object storage.
     *
     * Call only when nothing above this layer caches file pages (Postgres closed: its shared
     * buffers could otherwise write back a page into an evicted chunk) and no cut is open.
     */
    evict(bytes) {
        if (this.cut)
            throw new Error("cannot evict while a replication cut is open");
        if (bytes <= 0 || !this.hasLocs)
            return { freed: 0, chunks: 0 };
        this.flush();
        const sql = this.storage.sql;
        const windows = sql
            .exec(`SELECT c.fid, c.idx >> ${WINDOW_SHIFT} AS w, SUM(LENGTH(c.data)) AS b FROM fs_chunk c
         JOIN fs_loc l ON l.fid=c.fid AND l.idx=c.idx AND l.ver=c.ver GROUP BY c.fid, w`)
            .toArray()
            .map((r) => ({ fid: Number(r.fid), w: Number(r.w), b: Number(r.b) }))
            .filter((r) => {
            const n = this.fidIndex.get(r.fid);
            return !!n && this.evictable(n);
        })
            .sort((a, b) => (this.windowTick.get(ckey(a.fid, a.w)) ?? 0) - (this.windowTick.get(ckey(b.fid, b.w)) ?? 0));
        let freed = 0;
        let chunks = 0;
        this.tx(() => {
            for (const win of windows) {
                if (freed >= bytes)
                    break;
                const n = this.fidIndex.get(win.fid);
                const last = Math.ceil(n.size / CHUNK_SIZE) - 1;
                const from = win.w << WINDOW_SHIFT;
                const to = Math.min(from + (1 << WINDOW_SHIFT), last); // exclusive; keeps the last chunk
                const gone = sql
                    .exec(`SELECT COALESCE(SUM(LENGTH(data)),0) AS b, COUNT(*) AS c FROM fs_chunk c WHERE fid=? AND idx>=? AND idx<?
             AND EXISTS (SELECT 1 FROM fs_loc l WHERE l.fid=c.fid AND l.idx=c.idx AND l.ver=c.ver)`, win.fid, from, to)
                    .toArray()[0];
                sql.exec(`DELETE FROM fs_chunk WHERE fid=? AND idx>=? AND idx<?
           AND EXISTS (SELECT 1 FROM fs_loc l WHERE l.fid=fs_chunk.fid AND l.idx=fs_chunk.idx AND l.ver=fs_chunk.ver)`, win.fid, from, to);
                for (let i = from; i < to; i++)
                    this.cache.delete(ckey(win.fid, i));
                freed += Number(gone.b);
                chunks += Number(gone.c);
            }
        });
        return { freed, chunks };
    }
    /** Packs holding chunks that have no local copy, and how many chunks each. */
    remoteOnlyPacks() {
        if (!this.hasLocs)
            return [];
        return this.storage.sql
            .exec(`SELECT p.key, COUNT(*) AS c FROM fs_loc l JOIN fs_pack p ON p.id=l.pack
         WHERE l.len > 0 AND l.fid IN (SELECT fid FROM fs_node WHERE fid > 0)
           AND NOT EXISTS (SELECT 1 FROM fs_chunk c WHERE c.fid=l.fid AND c.idx=l.idx) GROUP BY p.key`)
            .toArray()
            .map((r) => ({ key: String(r.key), chunks: Number(r.c) }));
    }
    /**
     * Forget where locally stored chunks live in object storage (it no longer holds them): the next
     * base ships them again. Locations of remote-only chunks stay; all-zero chunks need none.
     */
    dropStoredLocs() {
        this.tx(() => {
            const sql = this.storage.sql;
            sql.exec(`DELETE FROM fs_loc WHERE len = 0 OR EXISTS (SELECT 1 FROM fs_chunk c WHERE c.fid=fs_loc.fid AND c.idx=fs_loc.idx)`);
            sql.exec(`DELETE FROM fs_ship_loc`);
            sql.exec(`DELETE FROM fs_cut_loc`);
            sql.exec(`DELETE FROM fs_pack WHERE id NOT IN (SELECT DISTINCT pack FROM fs_loc)`);
            this.hasLocs = !!sql.exec(`SELECT 1 AS x FROM fs_loc LIMIT 1`).toArray().length;
        });
    }
    /** Bytes under a directory of PGDATA, from the file table. */
    directoryBytes(dir) {
        let n = 0;
        for (const f of this.fidIndex.values())
            if (f.path.startsWith(dir))
                n += f.size;
        return n;
    }
    /** A small file's bytes, or null when there is none. */
    readSmall(path) {
        const n = this.nodes.get(norm(path));
        if (!n?.fid)
            return null;
        const out = new Uint8Array(n.size);
        for (let at = 0; at < n.size; at += CHUNK_SIZE)
            out.set(this.readChunkRaw(n.fid, at / CHUNK_SIZE).subarray(0, n.size - at), at);
        return out;
    }
    /** Remote-only chunk count (status). */
    remoteChunkCount() {
        if (!this.hasLocs)
            return 0;
        return Number(this.storage.sql
            .exec(`SELECT COUNT(*) AS c FROM fs_loc l WHERE len > 0 AND NOT EXISTS (SELECT 1 FROM fs_chunk c WHERE c.fid=l.fid AND c.idx=l.idx)`)
            .toArray()[0].c);
    }
    decodeInto(stored, into) {
        if (this.fmt === 1)
            into.set(stored);
        else
            decodeChunkInto(stored, into, this.codec);
    }
    /** Stored form of a chunk's logical bytes. */
    encode(raw) {
        if (this.fmt === 1)
            return raw.slice();
        return encodeChunk(raw, this.codec);
    }
    get chunkFormat() {
        return this.fmt;
    }
    markDirty(e) {
        if (!e.dirty) {
            e.dirty = true;
            this.dirtyCount++;
        }
    }
    /** Resize the chunk cache, dropping entries (flushing dirty ones first if needed) to fit. */
    setCacheBytes(bytes) {
        this.cacheLimit = Math.max(this.dirtyLimit + 1, Math.floor(bytes / CHUNK_SIZE));
        this.evictCache();
    }
    get cacheBytes() {
        return this.cacheLimit * CHUNK_SIZE;
    }
    evictCache(reserve = 0) {
        const limit = this.cacheLimit - reserve;
        if (this.cache.size <= limit)
            return;
        for (const [k, e] of this.cache) {
            if (this.cache.size <= limit)
                return;
            if (!e.dirty)
                this.cache.delete(k);
        }
        if (this.cache.size > limit) {
            this.flush(); // everything left is dirty: persist it, then it becomes evictable
            for (const k of this.cache.keys()) {
                if (this.cache.size <= limit)
                    return;
                this.cache.delete(k);
            }
        }
    }
    dropCachedFile(fid, fromIdx = 0) {
        for (const [k, e] of this.cache) {
            if (e.fid === fid && e.idx >= fromIdx) {
                if (e.dirty)
                    this.dirtyCount--;
                this.cache.delete(k);
            }
        }
    }
    // ---------------------------------------------------------------- copy-on-write for open cuts
    cowChunk(fid, idx) {
        if (!this.cut)
            return;
        const k = ckey(fid, idx);
        if (this.cowSaved.has(k))
            return;
        this.storage.sql.exec(`INSERT OR IGNORE INTO fs_cow(fid, idx, ver, data)
       SELECT fid, idx, ver, data FROM fs_chunk WHERE fid=? AND idx=? AND ver>? AND ver<=?`, fid, idx, this.cut.lo, this.cut.hi);
        this.cowSaved.add(k);
    }
    cowFile(fid, fromIdx = 0) {
        if (!this.cut)
            return;
        this.storage.sql.exec(`INSERT OR IGNORE INTO fs_cow(fid, idx, ver, data)
       SELECT fid, idx, ver, data FROM fs_chunk WHERE fid=? AND idx>=? AND ver>? AND ver<=?`, fid, fromIdx, this.cut.lo, this.cut.hi);
    }
    // ---------------------------------------------------------------- written-chunk tracking
    noteWritten(fid, idx, ver) {
        // Off, or already covered (fetched copies of shipped chunks): no cut will need it.
        if (ver <= this.trackedFrom)
            return;
        const k = ckey(fid, idx);
        if (this.written.size >= MAX_TRACKED && !this.written.has(k))
            return this.untrack();
        this.written.set(k, ver);
    }
    /** Rows were written without being noted (restores): the next cut scans. */
    untrack() {
        this.trackedFrom = Infinity;
        this.written.clear();
    }
    // ---------------------------------------------------------------- flush
    /**
     * Persist dirty chunks and nodes in one transaction. `sync` is the durability point after a
     * query: it may leave data-file chunks dirty (see deferDataWrites), never WAL.
     */
    flush(sync = false) {
        if (this.dirtyCount === 0 && this.dirtyNodes.size === 0)
            return;
        const partial = sync && this.deferData && !this.barrierDirty;
        let cleaned = 0;
        let wrote = false;
        this.tx(() => {
            const sql = this.storage.sql;
            for (const e of this.cache.values()) {
                if (!e.dirty)
                    continue;
                const n = this.fidIndex.get(e.fid);
                if (!n) {
                    e.dirty = false; // file was removed: never persist orphan chunks
                    cleaned++;
                    continue;
                }
                const wal = n.path.startsWith("/pg_wal/");
                if (partial && !wal)
                    continue;
                const len = Math.max(0, Math.min(CHUNK_SIZE, n.size - e.idx * CHUNK_SIZE));
                this.cowChunk(e.fid, e.idx);
                const data = isZero(e.data, len) ? EMPTY : this.encode(e.data.subarray(0, len));
                sql.exec(`INSERT INTO fs_chunk(fid, idx, ver, data) VALUES (?, ?, ?, ?)
           ON CONFLICT(fid, idx) DO UPDATE SET ver=excluded.ver, data=excluded.data`, e.fid, e.idx, this.ver, data);
                this.writtenBytes += data.length;
                this.noteWritten(e.fid, e.idx, this.ver);
                if (this.journaling) {
                    this.jChunks.add(ckey(e.fid, e.idx));
                    if (wal)
                        this.jWal = true;
                }
                e.dirty = false;
                cleaned++;
                wrote = true;
                this.stats.chunkWrites++;
                this.noteChange();
            }
            for (const p of this.dirtyNodes) {
                const n = this.nodes.get(p);
                if (n)
                    this.persistNode(n);
                wrote = true;
            }
        });
        this.dirtyCount -= cleaned;
        if (!partial) {
            this.dirtyCount = 0;
            this.barrierDirty = false;
        }
        this.dirtyNodes.clear();
        if (!wrote)
            return;
        this.stats.flushes++;
        this.onFlush?.();
    }
    // ---------------------------------------------------------------- replication cuts
    /** Version that the next flush will stamp. Everything below it is in storage. */
    get version() {
        return this.ver;
    }
    get openCut() {
        return this.cut;
    }
    /**
     * Freeze a consistent cut of everything flushed since `lo` (exclusive).
     * Returns the node table as of the cut. Chunks are read with `readCut`.
     */
    beginCut(lo, opts = {}) {
        if (this.cut)
            throw new Error("a cut is already open");
        this.flush();
        const hi = this.ver;
        this.tx(() => {
            const sql = this.storage.sql;
            this.ver = hi + 1;
            this.setMeta("ver", this.ver);
            this.cut = { lo, hi };
            this.setMeta("cut", JSON.stringify(this.cut));
            sql.exec(`DELETE FROM fs_cow`);
            sql.exec(`DELETE FROM fs_ship_loc`);
            sql.exec(`DELETE FROM fs_cut_loc`);
            if (opts.refs && this.hasLocs) {
                // A base refers to chunks already in object storage instead of re-uploading them: every
                // chunk that is remote-only, or local and unchanged since it was shipped. Chunks in packs
                // that are mostly garbage are re-shipped when local, so those packs can be dropped.
                const ratio = opts.minLiveRatio ?? 0.5;
                sql.exec(`CREATE TABLE IF NOT EXISTS fs_low_pack(id INTEGER PRIMARY KEY)`);
                sql.exec(`DELETE FROM fs_low_pack`);
                sql.exec(`INSERT INTO fs_low_pack(id) SELECT p.id FROM fs_pack p
           LEFT JOIN (SELECT pack, SUM(len) AS live FROM fs_loc GROUP BY pack) u ON u.pack = p.id
           WHERE p.bytes > 0 AND COALESCE(u.live, 0) < ? * p.bytes`, ratio);
                sql.exec(`INSERT INTO fs_cut_loc SELECT l.* FROM fs_loc l
           WHERE l.fid IN (SELECT fid FROM fs_node WHERE fid > 0)
             AND (NOT EXISTS (SELECT 1 FROM fs_chunk c WHERE c.fid=l.fid AND c.idx=l.idx)
                  OR (l.pack NOT IN (SELECT id FROM fs_low_pack)
                      AND EXISTS (SELECT 1 FROM fs_chunk c WHERE c.fid=l.fid AND c.idx=l.idx AND c.ver=l.ver)))`);
                sql.exec(`DROP TABLE fs_low_pack`);
            }
            else if (this.hasLocs) {
                // Remote chunks moved to a new file id (truncate) since the last cut are part of this one.
                sql.exec(`INSERT OR REPLACE INTO fs_ship_loc SELECT l.* FROM fs_alias a JOIN fs_loc l ON l.fid=a.fid AND l.idx=a.idx
           WHERE a.ver > ? AND a.ver <= ?`, lo, hi);
            }
        });
        this.cowSaved.clear();
        if (lo >= this.trackedFrom) {
            // Everything written in (lo, hi] was noted: read just those chunks.
            const keys = [];
            for (const [k, ver] of this.written) {
                if (ver <= lo)
                    this.written.delete(k);
                else if (ver <= hi)
                    keys.push({ fid: Math.floor(k / 1_000_000_000), idx: k % 1_000_000_000 });
            }
            keys.sort((a, b) => a.fid - b.fid || a.idx - b.idx);
            this.cutKeys = keys;
            this.trackedFrom = lo; // still complete above lo; nothing at or below it is needed again
        }
        else {
            // This cut scans, so it covers everything up to hi; note what is written from here on.
            this.cutKeys = null;
            this.written.clear();
            this.trackedFrom = hi;
        }
        return { lo, hi, nodes: this.listNodes() };
    }
    /** Resume a cut after a restart (cut state is persisted). */
    resumeCut() {
        return this.cut;
    }
    listNodes() {
        return [...this.nodes.values()].map((n) => ({ ...n }));
    }
    /**
     * Read chunks of the open cut in (fid, idx) order after `after`, up to `maxBytes`.
     * Phase 0 reads live chunks, phase 1 reads copy-on-write saves. Returns a cursor to continue.
     */
    readCut(cursor, maxBytes) {
        if (!this.cut)
            throw new Error("no open cut");
        const { lo, hi } = this.cut;
        const chunks = [];
        let bytes = 0;
        let cur = { ...cursor };
        if (cur.phase === 0 && this.cutKeys) {
            const keys = this.cutKeys;
            let i = 0;
            let j = keys.length;
            while (i < j) {
                const m = (i + j) >> 1;
                const k = keys[m];
                if (k.fid < cur.fid || (k.fid === cur.fid && k.idx <= cur.idx))
                    i = m + 1;
                else
                    j = m;
            }
            for (; i < keys.length; i++) {
                const k = keys[i];
                cur = { phase: 0, fid: k.fid, idx: k.idx };
                const r = this.storage.sql
                    .exec(`SELECT ver, data FROM fs_chunk c WHERE fid=? AND idx=? AND ver>? AND ver<=?
             AND NOT EXISTS (SELECT 1 FROM fs_cut_loc r WHERE r.fid=c.fid AND r.idx=c.idx AND r.ver=c.ver)`, k.fid, k.idx, lo, hi)
                    .toArray()[0];
                if (!r)
                    continue; // rewritten since (its old version is in fs_cow) or removed
                const data = blob(r.data).slice();
                chunks.push({ fid: k.fid, idx: k.idx, ver: Number(r.ver), data });
                bytes += data.length + 16;
                if (bytes >= maxBytes)
                    return { chunks, next: cur };
            }
            cur = { phase: 1, fid: -1, idx: -1 };
        }
        while (true) {
            const table = cur.phase === 0 ? "fs_chunk" : "fs_cow";
            const rows = this.storage.sql
                .exec(`SELECT fid, idx, ver, data FROM ${table} c WHERE ver>? AND ver<=? AND (fid>? OR (fid=? AND idx>?))
           AND NOT EXISTS (SELECT 1 FROM fs_cut_loc r WHERE r.fid=c.fid AND r.idx=c.idx AND r.ver=c.ver)
           ORDER BY fid, idx LIMIT 64`, lo, hi, cur.fid, cur.fid, cur.idx)
                .toArray();
            for (const r of rows) {
                const data = blob(r.data).slice();
                chunks.push({ fid: Number(r.fid), idx: Number(r.idx), ver: Number(r.ver), data });
                bytes += data.length + 16;
                cur = { phase: cur.phase, fid: Number(r.fid), idx: Number(r.idx) };
                if (bytes >= maxBytes)
                    return { chunks, next: cur };
            }
            if (rows.length < 64) {
                if (cur.phase === 1)
                    return { chunks, next: null };
                cur = { phase: 1, fid: -1, idx: -1 };
            }
        }
    }
    endCut() {
        this.cutKeys = null;
        this.tx(() => {
            this.cut = null;
            this.setMeta("cut", null);
            this.storage.sql.exec(`DELETE FROM fs_cow`);
            this.storage.sql.exec(`DELETE FROM fs_ship_loc`);
            this.storage.sql.exec(`DELETE FROM fs_cut_loc`);
        });
        this.cowSaved.clear();
    }
    /** Bytes stored (approximate): chunk payloads. */
    storedBytes() {
        const r = this.storage.sql.exec(`SELECT COALESCE(SUM(LENGTH(data)),0) AS b FROM fs_chunk`).toArray()[0];
        const b = Number(r?.b ?? 0);
        this.measured = { bytes: b, written: this.writtenBytes };
        return b;
    }
    /**
     * An upper bound on storedBytes() without scanning fs_chunk (a scan reads, and on Cloudflare
     * bills, every row): the last measurement plus every chunk byte written since.
     */
    storedBytesAtMost() {
        if (!this.measured)
            return this.storedBytes();
        return this.measured.bytes + (this.writtenBytes - this.measured.written);
    }
    // ---------------------------------------------------------------- restore (used by replication)
    /**
     * Apply restored chunks: keeps the highest version per (fid, idx). Caller wraps in a transaction.
     * `fmt` is the chunk format the chunks were shipped in; they are converted if it differs.
     */
    restoreChunks(chunks, fmt = this.fmt, o = {}) {
        const sql = this.storage.sql;
        if (chunks.length)
            this.untrack();
        for (const c of chunks) {
            if (fmt !== this.fmt && c.data.length) {
                if (fmt === 1)
                    c.data = this.encode(c.data); // raw -> tagged
                else {
                    const raw = new Uint8Array(CHUNK_SIZE);
                    decodeChunkInto(c.data, raw, this.codec);
                    c.data = raw.slice(0, CHUNK_SIZE); // tagged -> raw (legacy store); trimmed by node size later
                }
            }
            sql.exec(`INSERT INTO fs_chunk(fid, idx, ver, data) VALUES (?, ?, ?, ?)
         ON CONFLICT(fid, idx) DO UPDATE SET ver=excluded.ver, data=excluded.data
         WHERE excluded.ver > fs_chunk.ver OR (? AND excluded.ver = fs_chunk.ver)`, c.fid, c.idx, c.ver, c.data, o.replaceEqual ? 1 : 0);
            this.writtenBytes += c.data.length;
        }
    }
    /** Replace the node table with a restored one and drop chunks that do not belong to it. */
    restoreNodes(nodes, ver) {
        this.tx(() => {
            const sql = this.storage.sql;
            sql.exec(`DELETE FROM fs_node`);
            this.nodes.clear();
            this.children.clear();
            this.fidIndex.clear();
            this.cache.clear();
            this.dirtyCount = 0;
            this.dirtyNodes.clear();
            let maxFid = 0;
            // Durable Object SQLite forbids TEMP tables; use a scratch table inside the transaction.
            sql.exec(`CREATE TABLE IF NOT EXISTS fs_keep_fid(fid INTEGER PRIMARY KEY, chunks INTEGER)`);
            sql.exec(`DELETE FROM fs_keep_fid`);
            for (const n of nodes) {
                this.addNode(n);
                this.persistNode(n);
                maxFid = Math.max(maxFid, n.fid);
                if (n.fid)
                    sql.exec(`INSERT OR REPLACE INTO fs_keep_fid(fid, chunks) VALUES (?, ?)`, n.fid, Math.ceil(n.size / CHUNK_SIZE));
            }
            if (!this.nodes.has("/")) {
                const root = { path: "/", fid: 0, mode: S_IFDIR | 0o700, size: 0, mtime: Date.now() };
                this.addNode(root);
                this.persistNode(root);
            }
            sql.exec(`DELETE FROM fs_chunk WHERE fid NOT IN (SELECT fid FROM fs_keep_fid)`);
            sql.exec(`DELETE FROM fs_chunk WHERE idx >= (SELECT chunks FROM fs_keep_fid k WHERE k.fid = fs_chunk.fid)`);
            sql.exec(`DELETE FROM fs_loc WHERE fid NOT IN (SELECT fid FROM fs_keep_fid)`);
            sql.exec(`DELETE FROM fs_loc WHERE idx >= (SELECT chunks FROM fs_keep_fid k WHERE k.fid = fs_loc.fid)`);
            this.hasLocs = !!sql.exec(`SELECT 1 AS x FROM fs_loc LIMIT 1`).toArray().length;
            sql.exec(`DROP TABLE fs_keep_fid`);
            this.nextFid = Math.max(this.nextFid, maxFid + 1);
            this.ver = Math.max(this.ver, ver + 1);
            this.setMeta("nextFid", this.nextFid);
            this.setMeta("ver", this.ver);
        });
        // Restored state is already durable elsewhere: nothing to journal.
        this.jChunks.clear();
        this.jNodes.clear();
        this.jLocs.clear();
    }
    /** Erase everything (used before a restore into a non-empty store). */
    wipe() {
        this.tx(() => {
            for (const t of ["fs_node", "fs_chunk", "fs_cow", "fs_meta", "fs_pack", "fs_loc", "fs_ship_loc", "fs_cut_loc", "fs_alias"]) {
                this.storage.sql.exec(`DELETE FROM ${t}`);
            }
        });
        this.nodes.clear();
        this.children.clear();
        this.cache.clear();
        this.fidIndex.clear();
        this.dirtyCount = 0;
        this.dirtyNodes.clear();
        this.cut = null;
        this.nextFid = 1;
        this.ver = 1;
        this.hasLocs = false;
        this.windowTick.clear();
        this.misses.clear();
        this.load();
        this.jChunks.clear();
        this.jNodes.clear();
        this.jLocs.clear();
    }
    // ---------------------------------------------------------------- PGlite Filesystem hooks
    async syncToFs(_relaxedDurability) {
        this.flush(true);
    }
    async closeFs() {
        this.flush();
    }
    // ---------------------------------------------------------------- BaseFilesystem API
    chmod(path, mode) {
        const n = this.resolve(path);
        n.mode = (n.mode & ~0o7777) | (mode & 0o7777);
        this.dirtyNodes.add(n.path);
    }
    close(fd) {
        this.fds.delete(fd);
    }
    fstat(fd) {
        const n = this.fds.get(fd);
        if (!n)
            throw new FsError("EBADF", `Bad file descriptor ${fd}`);
        return this.stat(n);
    }
    lstat(path) {
        return this.stat(this.resolve(path));
    }
    stat(n) {
        const blksize = 4096;
        return {
            dev: 0, ino: 0, mode: n.mode, nlink: 1, uid: 0, gid: 0, rdev: 0,
            size: n.size, blksize, blocks: Math.ceil(n.size / blksize),
            atime: n.mtime, mtime: n.mtime, ctime: n.mtime,
        };
    }
    mkdir(path, options) {
        const p = norm(path);
        if (this.nodes.has(p)) {
            if (options?.recursive)
                return;
            throw new FsError("EEXIST", `File exists: ${p}`);
        }
        const parent = parentOf(p);
        if (!this.nodes.has(parent)) {
            if (!options?.recursive)
                throw new FsError("ENOENT", `No such directory: ${parent}`);
            this.mkdir(parent, options);
        }
        if (this.resolve(parent).fid !== 0)
            throw new FsError("ENOTDIR", `Not a directory: ${parent}`);
        this.flush();
        const n = { path: p, fid: 0, mode: S_IFDIR | ((options?.mode ?? 0o700) & 0o7777), size: 0, mtime: Date.now() };
        this.addNode(n);
        this.persistNode(n);
    }
    open(path, _flags, _mode) {
        const n = this.resolve(path);
        const fd = this.nextFd++;
        this.fds.set(fd, n);
        return fd;
    }
    readdir(path) {
        const n = this.resolve(path);
        if (n.fid !== 0)
            throw new FsError("ENOTDIR", `Not a directory: ${path}`);
        return [...(this.children.get(n.path) ?? [])];
    }
    read(fd, buffer, offset, length, position) {
        const n = this.file(fd);
        if (position >= n.size || length <= 0)
            return 0;
        if (!this.isLive(n)) {
            // unlinked while open: content is gone (we do not keep unlinked files alive)
            new Uint8Array(buffer.buffer, buffer.byteOffset + offset, Math.min(length, n.size - position)).fill(0);
            return Math.min(length, n.size - position);
        }
        const total = Math.min(length, n.size - position);
        const dst = new Uint8Array(buffer.buffer, buffer.byteOffset + offset, total);
        let done = 0;
        while (done < total) {
            const pos = position + done;
            const idx = Math.floor(pos / CHUNK_SIZE);
            const within = pos - idx * CHUNK_SIZE;
            const take = Math.min(CHUNK_SIZE - within, total - done);
            const e = this.chunk(n.fid, idx);
            dst.set(e.data.subarray(within, within + take), done);
            done += take;
        }
        return total;
    }
    write(fd, buffer, offset, length, position) {
        const n = this.file(fd);
        if (length <= 0)
            return 0;
        // BaseFilesystem passes the heap ArrayBuffer (not a view) for writes.
        const src = ArrayBuffer.isView(buffer)
            ? new Uint8Array(buffer.buffer, buffer.byteOffset + offset, length)
            : new Uint8Array(buffer, offset, length);
        // Grow the logical size first: a flush triggered mid-write trims chunks to n.size.
        const grew = position + length > n.size;
        if (grew)
            n.size = position + length;
        n.mtime = Date.now(); // in memory only: Postgres does not depend on it, and persisting it costs a row per write
        if (!this.isLive(n))
            return length; // unlinked while open: discard (like writing to a deleted file)
        if (grew)
            this.dirtyNodes.add(n.path);
        if (n.path === PG_CONTROL)
            this.barrierDirty = true;
        let done = 0;
        while (done < length) {
            const pos = position + done;
            const idx = Math.floor(pos / CHUNK_SIZE);
            const within = pos - idx * CHUNK_SIZE;
            const take = Math.min(CHUNK_SIZE - within, length - done);
            // A whole-chunk overwrite needs no read (and so never faults on a remote chunk).
            const e = take === CHUNK_SIZE ? this.blankChunk(n.fid, idx) : this.chunk(n.fid, idx);
            e.data.set(src.subarray(done, done + take), within);
            this.markDirty(e);
            done += take;
        }
        if (this.dirtyCount >= this.dirtyLimit)
            this.flush();
        return length;
    }
    rename(oldPath, newPath) {
        const from = norm(oldPath);
        const to = norm(newPath);
        if (from === to)
            return;
        const n = this.resolve(from);
        if (!this.nodes.has(parentOf(to)))
            throw new FsError("ENOENT", `No such directory: ${parentOf(to)}`);
        this.flush();
        this.tx(() => {
            const existing = this.nodes.get(to);
            if (existing) {
                if (existing.fid === 0) {
                    if ((this.children.get(to)?.size ?? 0) > 0)
                        throw new FsError("ENOTEMPTY", `Directory not empty: ${to}`);
                    this.storage.sql.exec(`DELETE FROM fs_node WHERE path=?`, to);
                    if (this.journaling)
                        this.jNodes.add(to);
                    this.dropNode(to);
                }
                else
                    this.removeFile(existing);
            }
            const moves = [n];
            if (n.fid === 0)
                for (const m of this.nodes.values())
                    if (m.path.startsWith(from + "/"))
                        moves.push(m);
            for (const m of moves) {
                const oldP = m.path;
                const newP = to + oldP.slice(from.length);
                const kids = this.children.get(oldP);
                this.storage.sql.exec(`DELETE FROM fs_node WHERE path=?`, oldP);
                if (this.journaling)
                    this.jNodes.add(oldP);
                this.nodes.delete(oldP);
                this.children.get(parentOf(oldP))?.delete(baseName(oldP));
                this.children.delete(oldP);
                m.path = newP;
                this.addNode(m);
                if (kids)
                    this.children.set(newP, kids);
                this.persistNode(m);
            }
        });
    }
    rmdir(path) {
        const n = this.resolve(path);
        if (n.fid !== 0)
            throw new FsError("ENOTDIR", `Not a directory: ${path}`);
        if ((this.children.get(n.path)?.size ?? 0) > 0)
            throw new FsError("ENOTEMPTY", `Directory not empty: ${path}`);
        this.flush();
        this.noteChange();
        this.storage.sql.exec(`DELETE FROM fs_node WHERE path=?`, n.path);
        if (this.journaling)
            this.jNodes.add(n.path);
        this.dropNode(n.path);
    }
    removeFile(n) {
        this.cowFile(n.fid);
        this.noteChange();
        this.storage.sql.exec(`DELETE FROM fs_chunk WHERE fid=?`, n.fid);
        if (this.hasLocs) {
            this.storage.sql.exec(`DELETE FROM fs_loc WHERE fid=?`, n.fid);
            this.storage.sql.exec(`DELETE FROM fs_alias WHERE fid=?`, n.fid);
        }
        this.storage.sql.exec(`DELETE FROM fs_node WHERE path=?`, n.path);
        if (this.journaling)
            this.jNodes.add(n.path);
        this.dropCachedFile(n.fid);
        this.dropNode(n.path);
    }
    truncate(path, len = 0) {
        const n = this.resolve(path);
        if (n.fid === 0)
            throw new FsError("EISDIR", `Is a directory: ${path}`);
        if (len === n.size)
            return;
        this.flush();
        if (len > n.size) {
            // Growing: the new range reads as zeros (missing chunks are sparse).
            n.size = len;
            n.mtime = Date.now();
            this.persistNode(n);
            return;
        }
        const keep = Math.ceil(len / CHUNK_SIZE);
        const total = Math.ceil(n.size / CHUNK_SIZE);
        this.tx(() => {
            const sql = this.storage.sql;
            if (keep <= total - keep) {
                // Cheaper to move the surviving chunks to a fresh file id: old chunks under the old
                // id can never be resurrected by a restore, and nothing large is copied.
                const oldFid = n.fid;
                const newFid = this.nextFid++;
                this.setMeta("nextFid", this.nextFid);
                n.fid = newFid;
                this.fidIndex.delete(oldFid);
                this.fidIndex.set(newFid, n);
                for (let i = 0; i < keep; i++) {
                    if (this.remoteOnly(oldFid, i)) {
                        // Truncation must not fail (Postgres truncates in a critical section): move the
                        // remote location to the new id instead of reading the data.
                        sql.exec(`INSERT OR REPLACE INTO fs_loc(fid, idx, ver, pack, off, len, fmt)
               SELECT ?, idx, ?, pack, off, len, fmt FROM fs_loc WHERE fid=? AND idx=?`, newFid, this.ver, oldFid, i);
                        sql.exec(`INSERT OR REPLACE INTO fs_alias(fid, idx, ver) VALUES (?, ?, ?)`, newFid, i, this.ver);
                        if (this.journaling)
                            this.jLocs.add(ckey(newFid, i));
                        this.noteChange();
                        continue;
                    }
                    const src = this.readChunkRaw(oldFid, i);
                    const fresh = { fid: newFid, idx: i, data: src, dirty: false };
                    this.evictCache(1);
                    this.cache.set(ckey(newFid, i), fresh);
                    this.markDirty(fresh);
                }
                this.cowFile(oldFid);
                sql.exec(`DELETE FROM fs_chunk WHERE fid=?`, oldFid);
                if (this.hasLocs) {
                    sql.exec(`DELETE FROM fs_loc WHERE fid=?`, oldFid);
                    sql.exec(`DELETE FROM fs_alias WHERE fid=?`, oldFid);
                }
                this.dropCachedFile(oldFid);
            }
            else {
                // Few chunks removed: write zero-length tombstones so restores cannot resurrect them.
                this.cowFile(n.fid, keep);
                this.dropCachedFile(n.fid, keep);
                if (this.hasLocs) {
                    sql.exec(`DELETE FROM fs_loc WHERE fid=? AND idx>=?`, n.fid, keep);
                    sql.exec(`DELETE FROM fs_alias WHERE fid=? AND idx>=?`, n.fid, keep);
                }
                for (let i = keep; i < total; i++) {
                    sql.exec(`INSERT INTO fs_chunk(fid, idx, ver, data) VALUES (?, ?, ?, ?)
             ON CONFLICT(fid, idx) DO UPDATE SET ver=excluded.ver, data=excluded.data`, n.fid, i, this.ver, new Uint8Array(0));
                    this.noteWritten(n.fid, i, this.ver);
                    if (this.journaling)
                        this.jChunks.add(ckey(n.fid, i));
                }
            }
            // Zero the tail of the last surviving chunk. A remote-only tail keeps its old bytes past
            // EOF: they are never readable, since files only grow by writing from EOF onwards.
            if (len % CHUNK_SIZE !== 0 && keep > 0 && !this.remoteOnly(n.fid, keep - 1)) {
                const e = this.chunk(n.fid, keep - 1);
                e.data.fill(0, len % CHUNK_SIZE);
                this.markDirty(e);
            }
            n.size = len;
            n.mtime = Date.now();
            this.persistNode(n);
        });
        this.flush();
    }
    unlink(path) {
        const n = this.resolve(path);
        if (n.fid === 0)
            throw new FsError("EISDIR", `Is a directory: ${path}`);
        this.flush();
        this.tx(() => this.removeFile(n));
    }
    utimes(path, _atime, mtime) {
        const n = this.resolve(path);
        n.mtime = mtime;
        this.dirtyNodes.add(n.path);
    }
    writeFile(path, data, options) {
        const p = norm(path);
        const parent = this.nodes.get(parentOf(p));
        if (!parent)
            throw new FsError("ENOENT", `No such directory: ${parentOf(p)}`);
        if (parent.fid !== 0)
            throw new FsError("ENOTDIR", `Not a directory: ${parent.path}`);
        let n = this.nodes.get(p);
        if (n && n.fid === 0)
            throw new FsError("EISDIR", `Is a directory: ${p}`);
        if (n) {
            this.truncate(p, 0);
        }
        else {
            this.flush();
            n = { path: p, fid: this.nextFid++, mode: S_IFREG | ((options?.mode ?? 0o600) & 0o7777), size: 0, mtime: Date.now() };
            this.tx(() => {
                this.setMeta("nextFid", this.nextFid);
                this.addNode(n);
                this.persistNode(n);
            });
        }
        const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
        if (bytes.length) {
            const fd = this.open(p);
            try {
                this.write(fd, bytes, 0, bytes.length, 0);
            }
            finally {
                this.close(fd);
            }
        }
    }
}
