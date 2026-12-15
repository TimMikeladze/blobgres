import { test, expect, afterAll } from "bun:test";
import { Kysely, PostgresDialect, sql } from "kysely";
import pg from "pg";
import { TenantHost } from "../src/node/host";
import { listenPgWire } from "../src/node/pgwire";
import { tenantToken } from "../src/server/worker";
import { createClient } from "../src/client/index";
import { kyselyTenant } from "../src/client/kysely";

const host = new TenantHost({ BLOBGRES_TOKEN: "secret", BLOBGRES_TENANT_IDLE_MS: "0" }, { store: null });
const wire = listenPgWire(host, { port: 0, hostname: "127.0.0.1", idleInTransactionMs: 1500 });
const client = createClient({ url: "http://blobgres.test", token: "secret", fetch: ((req: any, init: any) => host.fetch(new Request(req, init))) as typeof fetch });
const connect = async (database: string, password = "secret") => {
  const c = new pg.Client({ host: "127.0.0.1", port: wire.port, database, user: "app", password });
  await c.connect();
  return c;
};
afterAll(() => {
  wire.stop(true);
  void host.shutdown();
});

interface DB {
  orders: { id: number; item: string; total: number };
}

test("pg runs parameterized queries and interactive transactions; HTTP sees what committed", async () => {
  const c = await connect("shop");
  await c.query("create table orders(id int primary key, item text not null, total int not null)");
  await c.query("insert into orders values ($1, $2, $3)", [1, "lamp", 40]);
  await c.query("begin");
  await c.query("insert into orders values (2, 'desk', 300)");
  await c.query("rollback");
  await c.query("begin");
  await c.query("update orders set total = $1 where id = $2", [45, 1]);
  await c.query("commit");
  expect((await c.query("select * from orders")).rows).toEqual([{ id: 1, item: "lamp", total: 45 }]);
  await c.end();
  expect((await client.tenant("shop").query("select id, total from orders")).rows).toEqual([{ id: 1, total: 45 }]);
}, 60_000);

test("an open wire transaction holds the database: HTTP waits, then sees the commit", async () => {
  const c = await connect("hold");
  await c.query("create table t(n int)");
  await c.query("begin");
  await c.query("insert into t values (1)");
  let done = false;
  const http = client.tenant("hold").query<{ c: number }>("select count(*)::int c from t").then((r) => ((done = true), r));
  await Bun.sleep(300);
  expect(done).toBe(false);
  await c.query("commit");
  expect((await http).rows[0].c).toBe(1);
  await c.end();
}, 60_000);

test("closing a connection mid-transaction rolls it back and frees the database", async () => {
  const c = await connect("drop");
  await c.query("create table t(n int)");
  await c.query("begin");
  await c.query("insert into t values (1)");
  await c.end();
  expect((await client.tenant("drop").query<{ c: number }>("select count(*)::int c from t")).rows[0].c).toBe(0);
}, 60_000);

test("an idle transaction is rolled back after the timeout", async () => {
  const c = await connect("idle");
  c.on("error", () => {});
  await c.query("create table t(n int)");
  await c.query("begin");
  await c.query("insert into t values (1)");
  await Bun.sleep(2000);
  await expect(c.query("commit")).rejects.toThrow();
  expect((await client.tenant("idle").query<{ c: number }>("select count(*)::int c from t")).rows[0].c).toBe(0);
}, 60_000);

test("auth takes BLOBGRES_TOKEN or that database's tenant token", async () => {
  await expect(connect("shop", "wrong")).rejects.toThrow(/password authentication failed/);
  await expect(connect("other", await tenantToken("secret", "shop"))).rejects.toThrow(/password authentication failed/);
  const c = await connect("shop", await tenantToken("secret", "shop"));
  expect((await c.query("select count(*)::int c from orders")).rows[0].c).toBe(1);
  await c.end();
}, 60_000);

test("named prepared statements are deallocated when a connection closes", async () => {
  for (let i = 0; i < 2; i++) {
    const c = await connect("shop");
    const r = await c.query({ name: "by_id", text: "select item from orders where id = $1", values: [1] });
    expect(r.rows).toEqual([{ item: "lamp" }]);
    await c.end();
  }
}, 60_000);

test("Kysely over HTTP, and over pgwire with a transaction", async () => {
  const http = kyselyTenant<DB>(client.tenant("shop"));
  await http.insertInto("orders").values({ id: 3, item: "chair", total: 80 }).execute();
  const rows = await http.selectFrom("orders").select(["id", "item"]).where("total", ">", 50).orderBy("id").execute();
  expect(rows).toEqual([{ id: 3, item: "chair" }]);
  const updated = await http.updateTable("orders").set({ total: 90 }).where("id", "=", 3).executeTakeFirst();
  expect(updated.numUpdatedRows).toBe(1n);
  await expect(http.transaction().execute(async () => {})).rejects.toThrow(/tenant.transaction/);

  const db = new Kysely<DB>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ host: "127.0.0.1", port: wire.port, database: "shop", user: "app", password: "secret", max: 1 }) }),
  });
  await expect(
    db.transaction().execute(async (tx) => {
      await tx.deleteFrom("orders").where("id", "=", 3).execute();
      throw new Error("undo");
    }),
  ).rejects.toThrow("undo");
  const { rows: [n] } = await sql<{ n: number }>`select count(*)::int n from orders`.execute(db);
  expect(n.n).toBe(2);
  await db.destroy();
}, 60_000);

test("a query on evicted data is fetched and run again", async () => {
  const { MemoryStore } = await import("../src/replication/blobstore");
  const h = new TenantHost({ BLOBGRES_TOKEN: "secret", BLOBGRES_TENANT_IDLE_MS: "0", BLOBGRES_REPLICATION_DELAY_MS: "600000" }, { store: new MemoryStore() });
  const w = listenPgWire(h, { port: 0, hostname: "127.0.0.1" });
  try {
    const t = h.api("cold");
    const ok = async (p: Promise<any>) => {
      const r = await p;
      if (!r.ok) throw new Error(JSON.stringify(r.error));
      return r.result;
    };
    await ok(t.exec("cold", "create table big(id int, pad text); insert into big select g, repeat(md5(g::text), 8) from generate_series(1, 40000) g;"));
    const ev = await ok(t.evict("cold", {}));
    expect(ev.chunks).toBeGreaterThan(0);
    const c = new pg.Client({ host: "127.0.0.1", port: w.port, database: "cold", user: "app", password: "secret" });
    await c.connect();
    expect((await c.query("select count(*)::int n, max(id) m from big")).rows[0]).toEqual({ n: 40000, m: 40000 });
    expect((await c.query("select pad from big where id = $1", [123])).rows[0].pad).toHaveLength(256);
    await c.end();
  } finally {
    w.stop(true);
    await h.shutdown();
  }
}, 120_000);
