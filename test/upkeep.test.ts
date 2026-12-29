import { test, expect, afterAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "../src/client/index";
import { TenantHost, type HostEnv } from "../src/node/host";
import { MemoryStore, type BlobStore } from "../src/replication/blobstore";

const hosts: TenantHost[] = [];
afterAll(() => hosts.forEach((h) => h.shutdown()));
function server(env: Partial<HostEnv> = {}, store: BlobStore | null = null) {
  const host = new TenantHost({ BLOBGRES_TOKEN: "t", BLOBGRES_AUTO_CREATE: "1", BLOBGRES_TENANT_IDLE_MS: "0", BLOBGRES_REPLICATION_DELAY_MS: "600000", ...env }, { store });
  hosts.push(host);
  return { host, client: createClient({ url: "http://x", token: "t", fetch: ((u: string, i: RequestInit) => host.fetch(new Request(u, i))) as typeof fetch }) };
}
const until = async (f: () => unknown, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (await f()) return;
  throw new Error("timed out waiting");
};
const FILL = "create table t(id int primary key, v text); insert into t select g, repeat(md5(g::text), 5) from generate_series(1, 2000) g";
const size = async (db: any) => Number((await db.query("select pg_relation_size('t')::text s")).rows[0].s);
/** Postgres publishes a session's counts at most once a second unless asked. */
const flush = (db: any) => db.query("select pg_stat_force_next_flush()");
const stats = async (db: any) => (await flush(db),
  (await db.query("select n_dead_tup::int dead, autovacuum_count::int + vacuum_count::int vacuums, analyze_count::int analyzes from pg_stat_user_tables where relname = 't'")).rows[0]);

test("dead rows are vacuumed in the background, so updates don't grow the table without bound", async () => {
  const run = async (env: Partial<HostEnv>, vacuumed: boolean) => {
    const db = server(env).client.tenant("db");
    await db.exec(FILL);
    for (let i = 0; i < 6; i++) {
      await db.exec("update t set v = v");
      if (vacuumed) await until(async () => (await stats(db)).dead === 0);
    }
    return size(db);
  };
  const off = await run({ BLOBGRES_AUTOVACUUM: "off" }, false);
  const on = await run({ BLOBGRES_AUTOVACUUM_DELAY_MS: "20" }, true);
  expect(on).toBeLessThan(off / 2);
}, 30_000);

test("the usual thresholds and storage parameters decide, and statistics are refreshed", async () => {
  const db = server({ BLOBGRES_AUTOVACUUM_DELAY_MS: "20" }).client.tenant("db");
  await db.exec(FILL + "; create table never(n int) with (autovacuum_enabled = false); create table eager(n int) with (autovacuum_vacuum_threshold = 5, autovacuum_vacuum_scale_factor = 0)");
  await until(async () => (await stats(db)).analyzes > 0);
  await db.exec("update t set v = v where id <= 100; insert into never select generate_series(1, 500); update never set n = n; insert into eager select generate_series(1, 20); update eager set n = n where n <= 10");
  const dead = async () => (await flush(db), Object.fromEntries((await db.query("select relname, n_dead_tup::int d from pg_stat_user_tables")).rows.map((r: any) => [r.relname, r.d])));
  await until(async () => (await dead()).eager === 0);
  expect(await dead()).toEqual({ t: 100, never: 500, eager: 0 });
});

test("dead rows count across restarts, and closing an idle database vacuums first", async () => {
  const { host, client } = server({ BLOBGRES_DATA_DIR: mkdtempSync(join(tmpdir(), "blobgres-")), BLOBGRES_AUTOVACUUM_DELAY_MS: "3000" });
  const db = client.tenant("db");
  await db.exec(FILL);
  await host.closeIdle(0);
  expect(host["slots"].size).toBe(0);
  const before = await size(db);
  for (let i = 0; i < 5; i++) {
    await db.exec("update t set v = v");
    await host.closeIdle(0);
    expect(host["slots"].size).toBe(0);
  }
  expect(await size(db)).toBeLessThan(before * 3);
});

test("NOTIFY is delivered once its commit is durable, and not when the journal append fails", async () => {
  const store = new MemoryStore();
  const { client } = server({ BLOBGRES_JOURNAL: "objects" }, store);
  const db = client.tenant("db");
  await db.exec("create table t(n int)");
  const got: string[] = [];
  await db.listen("ch", (n) => void got.push(n.payload));
  await db.exec("notify ch, 'a'");
  store.hook = (op) => {
    if (op === "put") throw new Error("bucket down");
  };
  await expect(db.exec("insert into t values (1); notify ch, 'b'")).rejects.toThrow("bucket down");
  await Bun.sleep(100);
  expect(got).toEqual(["a"]);
  store.hook = undefined;
  // The commit it belongs to becomes durable together with the next one.
  await db.exec("notify ch, 'c'");
  await until(() => got.length === 3);
  expect(got).toEqual(["a", "b", "c"]);
  await expect(db.exec("notify ch, 'd'; select 1/0")).rejects.toMatchObject({ code: "22012" });
  await Bun.sleep(100);
  expect(got).toEqual(["a", "b", "c"]);
});

test("the live query limit holds for queries opened at the same time", async () => {
  const { client } = server({ BLOBGRES_LIVE_MAX: "2" });
  const db = client.tenant("db");
  await db.query("select 1");
  const opened = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => db.live(`select ${i} n`, [], () => {})));
  expect(opened.filter((r) => r.status === "fulfilled").length).toBe(2);
  for (const r of opened) if (r.status === "fulfilled") r.value.close();
  await until(async () => (await db.status()).subscriptions === 0);
  // Failed ones don't use it up.
  for (let i = 0; i < 4; i++) await expect(db.live("select nope", [], () => {})).rejects.toMatchObject({ code: "42703" });
  (await db.live("select 1 n", [], () => {})).close();
});

test("live queries show the restored data right after a reset", async () => {
  const { client } = server({ BLOBGRES_LIVE_DEBOUNCE_MS: "10" }, new MemoryStore());
  const db = client.tenant("db");
  await db.exec("create table t(n int); insert into t values (1)");
  await db.replicate();
  const seen: number[] = [];
  await db.live<{ c: number }>("select count(*)::int c from t", [], (r) => void seen.push(r.rows[0].c));
  await db.exec("insert into t values (2)");
  await until(() => seen.length === 2);
  await db.resetFromRemote();
  await until(() => seen.length === 3);
  expect(seen).toEqual([1, 2, 1]);
});
