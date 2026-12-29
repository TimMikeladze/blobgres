import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "../src/replication/blobstore";
import { TenantHost, type HostEnv } from "../src/node/host";
import type { RpcResult } from "../src/types";

const ok = async <T,>(p: Promise<RpcResult<T>>): Promise<T> => {
  const r = await p;
  if (!r.ok) throw new Error(`rpc failed: ${JSON.stringify(r.error)}`);
  return r.result;
};
const count = async (h: TenantHost, t: string) => ((await ok(h.api(t).query(t, "select count(*)::int c from t"))).rows as any[])[0].c;
const open = (h: TenantHost) => [...(h as any).slots.keys()];
const host = (env: Partial<HostEnv>, store?: MemoryStore) =>
  new TenantHost({ BLOBGRES_TOKEN: "t", BLOBGRES_AUTO_CREATE: "1", BLOBGRES_TENANT_IDLE_MS: "0", BLOBGRES_REPLICATION_DELAY_MS: "600000", ...env }, store ? { store } : { store: null });

test("idle tenants are closed and reopen from the data dir", async () => {
  const h = host({ BLOBGRES_DATA_DIR: mkdtempSync(join(tmpdir(), "idle-")) });
  await ok(h.api("a").exec("a", "create table t(id int); insert into t select generate_series(1, 500);"));
  await ok(h.api("b").exec("b", "create table t(id int); insert into t values (1);"));
  await h.closeIdle(0);
  expect(open(h)).toEqual([]);
  expect(await count(h, "a")).toBe(500);
  await ok(h.api("a").query("a", "insert into t values (501)"));
  await h.closeIdle(0);
  expect(await count(h, "a")).toBe(501);
  expect(await count(h, "b")).toBe(1);
  await h.shutdown();
}, 120_000);

test("with a journal, a reopened tenant keeps its local copy and can still write", async () => {
  const store = new MemoryStore();
  const h = host({ BLOBGRES_DATA_DIR: mkdtempSync(join(tmpdir(), "idle-j-")), BLOBGRES_JOURNAL: "objects" }, store);
  await ok(h.api("a").exec("a", "create table t(id int); insert into t select generate_series(1, 100);"));
  // The 10-minute ship timer is pending: closeIdle ships now instead of waiting for it.
  await h.closeIdle(0);
  expect(open(h)).toEqual([]);
  expect(store.objects.has("tenants/a/HEAD")).toBe(true);
  await ok(h.api("a").query("a", "insert into t values (101)"));
  expect(await count(h, "a")).toBe(101);
  // A fresh host with an empty disk sees every write: they were all in the journal.
  const fresh = host({ BLOBGRES_JOURNAL: "objects" }, store);
  expect(await count(fresh, "a")).toBe(101);
  await h.shutdown();
  await fresh.shutdown();
}, 120_000);

test("one-tenant hosts (MicroVMs) keep their tenant open", async () => {
  const h = host({ BLOBGRES_DATA_DIR: mkdtempSync(join(tmpdir(), "idle-vm-")), BLOBGRES_MICROVM: "1" });
  await ok(h.api("a").exec("a", "create table t(id int);"));
  await h.closeIdle(0);
  expect(open(h)).toEqual(["a"]);
  await h.shutdown();
}, 60_000);

test("in-memory tenants without a journal are never closed", async () => {
  const h = host({ BLOBGRES_TENANT_IDLE_MS: "1" });
  await ok(h.api("a").exec("a", "create table t(id int); insert into t values (1);"));
  await new Promise((r) => setTimeout(r, 50));
  await h.closeIdle(0);
  expect(open(h)).toEqual(["a"]);
  expect(await count(h, "a")).toBe(1);
  await h.shutdown();
}, 60_000);

test("opening a dirty local database resumes snapshot shipping without another write", async () => {
  const store = new MemoryStore();
  const env = { BLOBGRES_DATA_DIR: mkdtempSync(join(tmpdir(), "resume-")) };
  const first = host(env, store);
  await ok(first.api("a").exec("a", "create table t(id int); insert into t values (1)"));
  await first.shutdown(); // Stop the pending alarm before it can publish the first base.
  const reopened = host(env, store);
  try {
    const status = await ok(reopened.api("a").status("a"));
    expect(status.booted).toBe(false);
    expect(status.replication?.pending).toBe(true);
    await reopened.closeIdle(0); // Run scheduled work now.
    const manifest = await store.get("tenants/a/HEAD");
    expect(manifest).toBeTruthy();
    const fresh = host({ BLOBGRES_DATA_DIR: mkdtempSync(join(tmpdir(), "resume-new-")) }, store);
    try { expect(await count(fresh, "a")).toBe(1); }
    finally { await fresh.shutdown(); }
  } finally { await reopened.shutdown(); }
}, 30000);

test("an interrupted reset cannot boot an empty replacement or publish over the backup", async () => {
  const store = new MemoryStore();
  const h = host({ BLOBGRES_DATA_DIR: mkdtempSync(join(tmpdir(), "reset-")) }, store);
  const db = h.api("a");
  try {
    await ok(db.exec("a", "create table t(id int); insert into t values(1)"));
    await ok(db.replicate("a"));
    store.hook = (op, key) => {
      if (op === "get" && key.endsWith(".idx")) throw new Error("index temporarily unavailable");
    };
    expect(await db.resetFromRemote("a")).toMatchObject({ ok: false });
    expect(await db.query("a", "select 1")).toMatchObject({ ok: false });
    store.hook = undefined;
    expect(await count(h, "a")).toBe(1);
  } finally { await h.shutdown(); }
}, 30000);
