import { test, expect } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TenantHost, type HostEnv } from "../src/node/host";
import { MemoryStore } from "../src/replication/blobstore";
import type { RpcResult } from "../src/types";

const ok = async <T,>(p: Promise<RpcResult<T>>): Promise<T> => {
  const r = await p;
  if (!r.ok) throw new Error(`rpc failed: ${JSON.stringify(r.error)}`);
  return r.result;
};
const dir = () => mkdtempSync(join(tmpdir(), "blobgres-"));
const host = (store: MemoryStore | null, env: Partial<HostEnv> = {}) =>
  new TenantHost({ BLOBGRES_TOKEN: "t", BLOBGRES_TENANT_IDLE_MS: "0", BLOBGRES_REPLICATION_DELAY_MS: "600000", ...env }, { store });
const make = async (h: TenantHost, db: string, v: string) => {
  await ok(h.api(db).create(db));
  await ok(h.api(db).exec(db, `create table t(v text); insert into t values ('${v}')`));
};
const values = async (h: TenantHost, db: string) => (await ok(h.api(db).query(db, "select v from t order by 1"))).rows.map((r) => r.v);

test("a fork never lands on an existing database, backed up or not", async () => {
  const store = new MemoryStore();
  const h = host(store);
  await make(h, "parent", "parent");
  await make(h, "target", "precious");
  // Not shipped yet: its HEAD is only a claim.
  const r = await h.api("parent").fork("parent", "target");
  expect(r).toMatchObject({ ok: false, error: { conflict: true } });
  expect(await values(h, "target")).toEqual(["precious"]);
  await ok(h.api("target").replicate("target"));
  await ok(h.api("target").resetFromRemote("target"));
  expect(await values(h, "target")).toEqual(["precious"]);
  h.shutdown();
});

test("a fork does not take the name of a database the bucket has never heard of", async () => {
  const data = dir();
  // Created before the host had a bucket, and not opened since.
  const before = host(null, { BLOBGRES_DATA_DIR: data });
  await make(before, "old", "precious");
  await before.stop();
  const h = host(new MemoryStore(), { BLOBGRES_DATA_DIR: data });
  await make(h, "parent", "parent");
  expect(await h.api("parent").fork("parent", "old")).toMatchObject({ ok: false, error: { conflict: true } });
  expect(await values(h, "old")).toEqual(["precious"]);
  // Forking to a free name, and repeating the operation, still work.
  const fork = await ok(h.api("parent").fork("parent", "child", { operationId: "op" }));
  expect(await ok(h.api("parent").fork("parent", "child", { operationId: "op" }))).toEqual(fork);
  expect(await values(h, "child")).toEqual(["parent"]);
  h.shutdown();
});

test("a database is not created while its bucket is unreachable", async () => {
  const store = new MemoryStore();
  const h = host(store);
  store.hook = () => {
    throw new Error("bucket down");
  };
  expect(await h.api("db").create("db")).toMatchObject({ ok: false, error: { message: expect.stringContaining("bucket down") } });
  store.hook = undefined;
  expect(await ok(h.api("db").create("db"))).toEqual({ tenant: "db", created: true });
  expect(await ok(h.api("db").create("db"))).toEqual({ tenant: "db", created: false });
  h.shutdown();
});

test("after moving to a new bucket the first backup is complete", async () => {
  const data = dir();
  const a = host(new MemoryStore(), { BLOBGRES_DATA_DIR: data });
  await make(a, "db", "one");
  await ok(a.api("db").exec("db", "create table big as select g, md5(g::text) m from generate_series(1, 5000) g"));
  await ok(a.api("db").replicate("db"));
  await ok(a.api("db").exec("db", "insert into t values ('two')"));
  await a.stop();

  const next = new MemoryStore();
  const b = host(next, { BLOBGRES_DATA_DIR: data });
  await ok(b.api("db").exec("db", "insert into t values ('three')"));
  await ok(b.api("db").replicate("db"));
  await b.stop();

  const c = host(next);
  expect(await values(c, "db")).toEqual(["one", "three", "two"]);
  expect((await ok(c.api("db").query("db", "select count(*)::int c from big where m = md5(g::text)"))).rows[0].c).toBe(5000);
  c.shutdown();
});

test("a new bucket is refused while some data exists only in the old one", async () => {
  const data = dir();
  const a = host(new MemoryStore(), { BLOBGRES_DATA_DIR: data });
  await make(a, "db", "one");
  await ok(a.api("db").exec("db", "create table big as select g, repeat(md5(g::text), 20) m from generate_series(1, 5000) g"));
  await ok(a.api("db").replicate("db"));
  await ok(a.api("db").evict("db"));
  await a.stop();
  const next = new MemoryStore();
  const b = host(next, { BLOBGRES_DATA_DIR: data });
  const r = await b.api("db").replicate("db");
  expect(r.ok).toBe(false);
  expect((r as any).error.message).toMatch(/missing/);
  // Nothing that looks like a backup was written.
  expect(JSON.parse(new TextDecoder().decode(next.objects.get("tenants/db/HEAD")?.body ?? new TextEncoder().encode("{}"))).base ?? null).toBeNull();
  b.shutdown();
});

for (const mode of ["append", "objects"] as const) {
  test(`${mode} journal: a new bucket gets a complete copy before anything is served from it`, async () => {
    const data = dir();
    const store = () => Object.assign(new MemoryStore(), { appendable: mode === "append" });
    const env = { BLOBGRES_DATA_DIR: data, BLOBGRES_JOURNAL: mode };
    const a = host(store(), env);
    await make(a, "db", "one");
    await ok(a.api("db").replicate("db"));
    await a.stop();

    const next = store();
    const b = host(next, env);
    await ok(b.api("db").exec("db", "insert into t values ('two')"));
    b.shutdown(); // no clean close: the journal and the first snapshot have to be enough
    const c = host(next, { BLOBGRES_JOURNAL: mode });
    expect(await values(c, "db")).toEqual(["one", "two"]);
    c.shutdown();
  });
}

test("turning the journal on keeps a database that was only on disk", async () => {
  const data = dir();
  const store = new MemoryStore();
  const a = host(null, { BLOBGRES_DATA_DIR: data });
  await make(a, "db", "one");
  await a.stop();
  const b = host(store, { BLOBGRES_DATA_DIR: data, BLOBGRES_JOURNAL: "objects" });
  expect(await values(b, "db")).toEqual(["one"]);
  b.shutdown();
  const c = host(store, { BLOBGRES_JOURNAL: "objects" });
  expect(await values(c, "db")).toEqual(["one"]);
  c.shutdown();
});

test("a journaled database destroyed elsewhere does not come back from an old disk", async () => {
  const data = dir();
  const store = new MemoryStore();
  const env = { BLOBGRES_JOURNAL: "objects" };
  const a = host(store, { ...env, BLOBGRES_DATA_DIR: data });
  await make(a, "db", "one");
  await a.stop();
  const b = host(store, env);
  await ok(b.api("db").destroy("db", "db"));
  b.shutdown();
  const c = host(store, { ...env, BLOBGRES_DATA_DIR: data });
  const r = await c.api("db").query("db", "select v from t");
  expect(r.ok).toBe(false);
  c.shutdown();
});

const BAD: [string, string][] = [
  ["alter system set shared_preload_libraries = 'nope'", "shared_preload_libraries"],
  ["alter system set shared_buffers = '3GB'", "shared_buffers"],
];
for (const [sql, name] of BAD) {
  test(`a database starts again after: ${sql}`, async () => {
    const data = dir();
    const a = host(null, { BLOBGRES_DATA_DIR: data });
    await make(a, "db", "one");
    await ok(a.api("db").query("db", sql));
    await a.stop();
    const b = host(null, { BLOBGRES_DATA_DIR: data });
    expect(await values(b, "db")).toEqual(["one"]);
    expect((await ok(b.api("db").status("db"))).rejectedSettings).toContain(name);
    await b.stop();
    // Set aside for good: the next start is an ordinary one, and ALTER SYSTEM works again.
    const c = host(null, { BLOBGRES_DATA_DIR: data });
    await ok(c.api("db").query("db", "alter system set work_mem = '2MB'"));
    expect((await ok(c.api("db").status("db"))).rejectedSettings).toBeNull();
    await c.stop();
    const d = host(null, { BLOBGRES_DATA_DIR: data });
    expect((await ok(d.api("db").query("db", "show work_mem"))).rows[0].work_mem).toBe("2MB");
    d.shutdown();
  });
}

test("an unknown name is a 404 that leaves nothing behind", async () => {
  const data = dir();
  const store = new MemoryStore();
  const h = host(store, { BLOBGRES_DATA_DIR: data });
  const send = (path: string, body?: object) =>
    h.fetch(new Request(`http://x/v1/tenants/typo/${path}`, { method: body ? "POST" : "GET", headers: { authorization: "Bearer t" }, body: body && JSON.stringify(body) }));
  for (const [path, body] of [["query", { sql: "select 1" }], ["exec", { sql: "select 1" }], ["status"], ["history"], ["live", { sql: "select 1" }], ["listen", { channels: ["c"] }], ["replicate", {}], ["fork", { to: "x" }]] as const) {
    const res = await send(path, body);
    expect([path, res.status]).toEqual([path, 404]);
    expect(((await res.json()) as any).error).toMatchObject({ code: "3D000", missing: true });
  }
  expect(store.objects.size).toBe(0);
  expect(existsSync(join(data, "typo.sqlite"))).toBe(false);
  expect(h["slots"].size).toBe(0);
  expect(await (await send("create", {})).json()).toEqual({ tenant: "typo", created: true });
  expect((await send("query", { sql: "select 1" })).status).toBe(200);
  // Not to be confused with 3D000 from SQL.
  expect((await send("query", { sql: "alter database nope set work_mem = '1MB'" })).status).toBe(400);
  await ok(h.api("typo").destroy("typo", "typo"));
  expect((await send("status")).status).toBe(404);
  h.shutdown();
});
