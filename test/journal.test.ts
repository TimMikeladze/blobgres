import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Journal } from "../src/journal/journal";
import { MemoryStore } from "../src/replication/blobstore";
import { TenantHost, type HostEnv } from "../src/node/host";
import type { RpcResult } from "../src/types";

const ok = async <T,>(p: Promise<RpcResult<T>>): Promise<T> => {
  const r = await p;
  if (!r.ok) throw new Error(`rpc failed: ${JSON.stringify(r.error)}`);
  return r.result;
};
const rows = async (h: TenantHost, t: string, sql: string) => (await ok(h.api(t).query(t, sql))).rows as any[];
const sum = async (h: TenantHost, t: string) =>
  (await rows(h, t, `select count(*)::int c, coalesce(md5(string_agg(id::text || v, ',' order by id)), '') s from t`))[0];
const segments = (s: MemoryStore, prefix: string) => [...s.objects.keys()].filter((k) => k.startsWith(`${prefix}/j/`) && k.endsWith(".log")).sort();

function host(store: MemoryStore, env: Partial<HostEnv> = {}) {
  return new TenantHost(
    {
      BLOBGRES_TOKEN: "t", BLOBGRES_AUTO_CREATE: "1",
      BLOBGRES_JOURNAL: "append",
      BLOBGRES_REPLICATION_DELAY_MS: "600000", // no background snapshots unless a test asks
      ...env,
    },
    { store },
  );
}

for (const mode of ["append", "objects"] as const) {
  test(`${mode}: acknowledged writes survive losing the host, with no snapshot at all`, async () => {
    const store = new MemoryStore();
    store.appendable = mode === "append";
    const a = host(store, { BLOBGRES_JOURNAL: mode });
    await ok(a.api("acme").exec("acme", `create table t(id int primary key, v text); insert into t select g, md5(g::text) from generate_series(1, 2000) g;`));
    for (let i = 0; i < 5; i++) await ok(a.api("acme").query("acme", `insert into t values ($1, 'x')`, [100000 + i]));
    const want = await sum(a, "acme");
    // No snapshot yet: HEAD is only the claim marker (no base).
    expect(JSON.parse(new TextDecoder().decode(store.objects.get("tenants/acme/HEAD")!.body)).base).toBeNull();
    expect(segments(store, "tenants/acme").length).toBeGreaterThan(0);

    // A new host with an empty disk: rebuilds from the journal alone.
    const b = host(store, { BLOBGRES_JOURNAL: mode });
    expect(await sum(b, "acme")).toEqual(want);
    await ok(b.api("acme").query("acme", `insert into t values (999999, 'b')`));

    // The old host is fenced: it can no longer acknowledge writes.
    const r = await a.api("acme").query("acme", `insert into t values (888888, 'a')`);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error.fenced).toBe(true);
    const c = host(store, { BLOBGRES_JOURNAL: mode });
    expect((await rows(c, "acme", `select count(*)::int c from t where id = 888888`))[0].c).toBe(0);
    expect((await rows(c, "acme", `select v from t where id = 999999`))[0].v).toBe("b");
    for (const h of [a, b, c]) await h.shutdown();
  }, 300_000);
}

test("snapshot + journal tail; the journal is trimmed behind snapshots", async () => {
  const store = new MemoryStore();
  store.appendable = true;
  const a = host(store, { BLOBGRES_JOURNAL: "append" });
  await ok(a.api("acme").exec("acme", `create table t(id int primary key, v text); insert into t select g, md5(g::text) from generate_series(1, 30000) g;`));
  // Many commits, tiny segments: rolls over several times.
  const small = new MemoryStore();
  small.appendable = true;
  await ok(a.api("acme").replicate("acme"));
  const head1 = JSON.parse(new TextDecoder().decode(store.objects.get("tenants/acme/HEAD")!.body));
  expect(head1.journal).toBeTruthy();
  for (let i = 0; i < 20; i++) await ok(a.api("acme").query("acme", `update t set v = 'u${i}' where id = $1`, [i + 1]));
  await ok(a.api("acme").replicate("acme"));
  // trimming happens on the replication tick; run one
  await (a as any).slots.get("acme").unit.engine.tick();
  const head2 = JSON.parse(new TextDecoder().decode(store.objects.get("tenants/acme/HEAD")!.body));
  const segs = segments(store, "tenants/acme");
  for (const k of segs) {
    const n = Number(/(\d+)\.log$/.exec(k)![1]);
    expect(n >= head2.journal.from || k === segs[segs.length - 1]).toBe(true);
  }
  for (let i = 0; i < 3; i++) await ok(a.api("acme").query("acme", `insert into t values ($1, 'tail')`, [500000 + i]));
  const want = await sum(a, "acme");
  const b = host(store, { BLOBGRES_JOURNAL: "append" });
  expect(await sum(b, "acme")).toEqual(want);
  void small;
  await a.shutdown();
  await b.shutdown();
}, 300_000);

test("a restarted host keeps its disk when nobody else wrote, and rebuilds when someone did", async () => {
  const store = new MemoryStore();
  store.appendable = true;
  const dirA = mkdtempSync(join(tmpdir(), "pgs3-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "pgs3-b-"));
  const a1 = host(store, { BLOBGRES_DATA_DIR: dirA });
  await ok(a1.api("acme").exec("acme", `create table t(id int primary key, v text); insert into t values (1, 'one');`));
  await a1.shutdown();
  const gets = store.ops.get;
  const a2 = host(store, { BLOBGRES_DATA_DIR: dirA });
  expect((await rows(a2, "acme", `select v from t where id = 1`))[0].v).toBe("one");
  expect(store.ops.get - gets).toBeLessThan(5); // read the journal tail, nothing else
  await ok(a2.api("acme").query("acme", `insert into t values (2, 'two')`));
  await a2.shutdown();
  // Another host takes over and writes.
  const b = host(store, { BLOBGRES_DATA_DIR: dirB });
  await ok(b.api("acme").query("acme", `insert into t values (3, 'three')`));
  await b.shutdown();
  // The first disk is now stale: reopening it must rebuild and see row 3.
  const a3 = host(store, { BLOBGRES_DATA_DIR: dirA });
  expect((await rows(a3, "acme", `select string_agg(v, ',' order by id) v from t`))[0].v).toBe("one,two,three");
  await a3.shutdown();
}, 300_000);

test("journal + tiering: evict, restart elsewhere, data intact", async () => {
  const store = new MemoryStore();
  store.appendable = true;
  const a = host(store, { BLOBGRES_LOCAL_MAX_MB: "1" });
  await ok(
    a.api("big").exec("big", `create table t(id int primary key, v text);
      insert into t select g, md5(g::text) || repeat(md5((g*3)::text), 5) from generate_series(1, 40000) g;`),
  );
  const ev = await ok(a.api("big").evict("big"));
  expect(ev.chunks).toBeGreaterThan(20);
  await ok(a.api("big").query("big", `update t set v = 'cold-write' where id = 777`));
  const want = await sum(a, "big");
  const b = host(store);
  expect(await sum(b, "big")).toEqual(want);
  expect((await rows(b, "big", `select v from t where id = 777`))[0].v).toBe("cold-write");
  await a.shutdown();
  await b.shutdown();
}, 300_000);

test("after a takeover the old host cannot commit a snapshot (it would carry versions from its own counter)", async () => {
  const store = new MemoryStore();
  store.appendable = true;
  const a = host(store);
  await ok(a.api("acme").exec("acme", `create table t(id int primary key, v text); insert into t values (1, 'a1');`));
  // Push A's version counter well ahead with several snapshots, then leave a change unshipped.
  for (let i = 0; i < 5; i++) {
    await ok(a.api("acme").query("acme", `update t set v = 'a${i}' where id = 1`));
    await ok(a.api("acme").replicate("acme"));
  }
  await ok(a.api("acme").query("acme", `insert into t values (2, 'a-unshipped')`));
  // B takes over (its counter starts from A's last snapshot). Its first HEAD write hits a network
  // error: it must not serve writes until it has claimed HEAD, or A could still publish.
  let armed = true;
  store.hook = (op, key) => {
    if (armed && op === "put" && key.endsWith("/HEAD")) {
      armed = false;
      throw new Error("network error");
    }
  };
  const b = host(store);
  const first = await b.api("acme").query("acme", `insert into t values (3, 'b')`);
  if (!first.ok) await ok(b.api("acme").query("acme", `insert into t values (3, 'b')`));
  store.hook = undefined;
  // A must not be able to publish a snapshot now.
  const late = await a.api("acme").replicate("acme");
  expect(late.ok).toBe(false);
  expect(!late.ok && late.error.fenced).toBe(true);
  await ok(b.api("acme").query("acme", `insert into t values (4, 'b2')`));
  const c = host(store);
  expect((await rows(c, "acme", `select string_agg(id::text, ',' order by id) v from t`))[0].v).toBe("1,2,3,4");
  for (const h of [a, b, c]) await h.shutdown();
}, 300_000);

test("an append whose response was lost does not fence the host", async () => {
  const store = new MemoryStore();
  store.appendable = true;
  const a = host(store);
  await ok(a.api("acme").exec("acme", `create table t(id int primary key, v text);`));
  // Next append lands but the caller sees a network error.
  const realAppend = store.append!;
  let armed = true;
  Object.defineProperty(store, "append", {
    get: () => async (key: string, offset: number, body: Uint8Array) => {
      const r = await realAppend(key, offset, body);
      if (armed && r) {
        armed = false;
        throw new Error("socket hang up");
      }
      return r;
    },
  });
  const first = await a.api("acme").query("acme", `insert into t values (1, 'x')`);
  expect(first.ok).toBe(false); // unknown outcome for the client...
  await ok(a.api("acme").query("acme", `insert into t values (2, 'y')`)); // ...but the host is not fenced
  const b = host(store);
  expect((await rows(b, "acme", `select count(*)::int c from t`))[0].c).toBe(2);
  await a.shutdown();
  await b.shutdown();
}, 300_000);

test("objects mode: hundreds of records replay in order", async () => {
  const store = new MemoryStore();
  const a = host(store, { BLOBGRES_JOURNAL: "objects" });
  await ok(a.api("acme").exec("acme", `create table t(id int primary key, v int);  insert into t values (1, 0);`));
  for (let i = 1; i <= 300; i++) await ok(a.api("acme").query("acme", `update t set v = $1 where id = 1`, [i]));
  expect(segments(store, "tenants/acme").length).toBeGreaterThan(300);
  const b = host(store, { BLOBGRES_JOURNAL: "objects" });
  expect((await rows(b, "acme", `select v from t where id = 1`))[0].v).toBe(300);
  await a.shutdown();
  await b.shutdown();
}, 300_000);

test("exec on cold data: one BEGIN..COMMIT block replays by itself; a stray COMMIT is refused before execution", async () => {
  const store = new MemoryStore();
  store.appendable = true;
  const a = host(store, { BLOBGRES_LOCAL_MAX_MB: "1" });
  await ok(
    a.api("acme").exec("acme", `create table t(id int primary key, v text);
      insert into t select g, md5(g::text) || repeat(md5((g*3)::text), 5) from generate_series(1, 40000) g;
      create table log(id serial primary key, note text);`),
  );
  await ok(a.api("acme").evict("acme"));
  const r = await a.api("acme").exec("acme", `BEGIN; update t set v = 'w' where id = 12345; insert into log(note) values ('one'); COMMIT;`);
  expect(r.ok).toBe(true);
  expect((await rows(a, "acme", `select count(*)::int c from log`))[0].c).toBe(1);
  await ok(a.api("acme").evict("acme"));
  const p = await a.api("acme").exec("acme", `insert into log(note) values ('two'); COMMIT; select count(*) from t where v like 'a%';`);
  expect(p.ok).toBe(false);
  expect((await rows(a, "acme", `select count(*)::int c from log where note = 'two'`))[0].c).toBe(0);
  await a.shutdown();
}, 300_000);

for (const mode of ["append", "objects"] as const) {
  test(`${mode}: pending commit, cut, rollover, trim, takeover and stale publication`, async () => {
    const store = new MemoryStore();
    store.appendable = mode === "append";
    const fresh = () => host(store, { BLOBGRES_JOURNAL: mode });
    const a = fresh();
    const db = a.api("acme");
    await ok(db.exec("acme", "create table t(id int primary key, v text); insert into t values(1,'seed')"));
    const engine = (a as any).slots.get("acme").unit.engine;
    engine.journal.o.segmentRecords = 1;
    const put = store.put.bind(store);
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let paused = false, injected = false;
    store.put = async (key, body, cond) => {
      if (!paused && key.endsWith("/j/COMMIT")) {
        paused = true;
        started.resolve();
        await resume.promise;
      } else if (!injected && key.includes("/n/")) {
        injected = true;
        resume.resolve();
        for (const start of [3, 10003]) {
          await ok(db.query("acme", "insert into t select g, md5(g::text) from generate_series($1::int,$2::int) g", [start, start + 9999]));
        }
      }
      return put(key, body, cond);
    };
    const pending = ok(db.query("acme", "insert into t values(2,'pending')"));
    await started.promise;
    await engine.tick();
    await pending;
    store.put = put;
    expect(injected).toBe(true);
    const want = await sum(a, "acme");
    expect(want.c).toBe(20002);
    const b = fresh();
    expect(await sum(b, "acme")).toEqual(want);
    const next = (b as any).slots.get("acme").unit.engine;
    next.journal.o.segmentRecords = 1;
    const oldKeys = segments(store, "tenants/acme");
    await ok(b.api("acme").query("acme", "insert into t values(20003,'successor')"));
    await next.tick();
    expect(oldKeys.some((key) => !store.objects.has(key))).toBe(true);
    const stale = await db.query("acme", "insert into t values(20004,'stale')");
    expect(!stale.ok && stale.error.fenced).toBe(true);
    const c = fresh();
    expect(await sum(c, "acme")).toEqual(await sum(b, "acme"));
    for (const h of [a, b, c]) await h.shutdown();
  }, 120_000);

  test(`${mode}: latest fork recovers the source on a fresh host`, async () => {
    const store = new MemoryStore();
    store.appendable = mode === "append";
    const fresh = () => host(store, { BLOBGRES_JOURNAL: mode });
    const a = fresh();
    await ok(a.api("acme").exec("acme", "create table t(id int primary key, v text); insert into t values(1,'seed')"));
    if (mode === "objects") await ok(a.api("acme").replicate("acme"));
    await ok(a.api("acme").query("acme", "insert into t values(2,'tail')"));
    const want = await sum(a, "acme");
    const b = fresh();
    await ok(b.api("acme").fork("acme", "child"));
    expect(await sum(b, "child")).toEqual(want);
    expect(await sum(b, "acme")).toEqual(want);
    const refused = await b.api("acme").destroy("acme", "acme");
    expect(refused.ok).toBe(false);
    expect(await sum(b, "acme")).toEqual(want);
    await ok(b.api("acme").query("acme", "insert into t values(3,'after refusal')"));
    await ok(b.api("acme").replicate("acme"));
    await a.shutdown();
    await b.shutdown();
  }, 120_000);
}

for (const mode of ["append", "objects"] as const) {
  test(`${mode}: migrate flat segments, reconcile lost marker response, ignore uncommitted bytes`, async () => {
    const store = new MemoryStore();
    store.appendable = mode === "append";
    const open = () => new Journal(store, { prefix: "t", mode, writerId: crypto.randomUUID() });
    const rec = (ver: number) => ({ ver, fmt: 0, nextFid: 1, nodes: [], deleted: [], chunks: [], locs: [] });
    const legacy = open();
    await legacy.open();
    await legacy.append(rec(1));
    for (const key of segments(store, "t")) {
      await store.put("t/j/" + key.split("/").pop(), store.objects.get(key)!.body);
      await store.delete([key]);
    }
    await store.delete(["t/j/COMMIT"]);
    const migrated = open();
    expect(await migrated.open()).toBe(1);
    const put = store.put.bind(store);
    store.put = async (key, bytes, cond) => {
      const etag = await put(key, bytes, cond);
      if (key.endsWith("/COMMIT")) throw new Error("response lost");
      return etag;
    };
    await migrated.append(rec(2));
    store.put = async (key, bytes, cond) => {
      if (key.endsWith("/COMMIT")) throw new Error("crash before publication");
      return put(key, bytes, cond);
    };
    await expect(migrated.append(rec(3))).rejects.toThrow("crash before publication");
    store.put = put;
    const seen: number[] = [];
    await open().open(0, (rs) => seen.push(...rs.map((r) => r.ver)));
    expect(seen).toEqual([1, 2]);
  });
}

for (const mode of ["objects", "append"] as const) {
  test(`${mode}: missing and malformed commit markers cannot silently reset a journal`, async () => {
    const store = new MemoryStore();
    store.appendable = mode === "append";
    const fresh = () => new Journal(store, { prefix: "missing", mode, writerId: crypto.randomUUID() });
    const first = fresh();
    await first.open();
    await first.append({ ver: 1, fmt: 0, nextFid: 1, nodes: [], deleted: [], chunks: [], locs: [] });
    const key = "missing/j/COMMIT";
    const saved = (await store.get(key))!.body;
    await store.delete([key]);
    await expect(fresh().open()).rejects.toThrow("missing COMMIT");
    expect(await store.get(key)).toBeNull();
    for (const invalid of [[], [{ id: "bad", first: 1, seg: 0, size: 1 }]]) {
      const etag = await store.put(key, new TextEncoder().encode(JSON.stringify(invalid)));
      await expect(fresh().open()).rejects.toThrow("invalid COMMIT");
      expect((await store.get(key))?.etag).toBe(etag!);
    }
    await store.put(key, saved);
    expect(await fresh().open()).toBe(1);
  });

  test(`${mode}: lost publication response followed by takeover is never a safe retry`, async () => {
    const store = new MemoryStore();
    store.appendable = mode === "append";
    const a = host(store, { BLOBGRES_JOURNAL: mode });
    const b = host(store, { BLOBGRES_JOURNAL: mode });
    await ok(a.api("acme").exec("acme", "create table t(id int)"));
    const put = store.put.bind(store);
    store.put = async (key, body, cond) => {
      const etag = await put(key, body, cond);
      if (etag && key.endsWith("j/COMMIT")) {
        store.put = put;
        await ok(b.api("acme").status("acme"));
        return null; // a transport retry of the successful conditional PUT saw a conflict
      }
      return etag;
    };
    try {
      const result = await a.api("acme").query("acme", "insert into t values(123)");
      expect(result).toMatchObject({ ok: false, error: { code: "OUTCOME_UNKNOWN" } });
      expect(await rows(b, "acme", "select id from t")).toEqual([{ id: 123 }]);
    } finally { await a.shutdown(); await b.shutdown(); }
  }, 30000);
}
