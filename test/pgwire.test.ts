import { test, expect, afterAll } from "bun:test";
import { Kysely, PostgresDialect, sql } from "kysely";
import pg from "pg";
import { TenantHost } from "../src/node/host";
import { listenPgWire } from "../src/node/pgwire";
import { tenantToken } from "../src/server/worker";
import { createClient } from "../src/client/index";
import { kyselyTenant } from "../src/client/kysely";

const host = new TenantHost({ BLOBGRES_TOKEN: "secret", BLOBGRES_AUTO_CREATE: "1", BLOBGRES_TENANT_IDLE_MS: "0" }, { store: null });
const wire = await listenPgWire(host, { port: 0, hostname: "127.0.0.1", ssl: "off", idleInTransactionMs: 1500 });
const client = createClient({ url: "http://blobgres.test", token: "secret", fetch: ((req: any, init: any) => host.fetch(new Request(req, init))) as typeof fetch });
const connect = async (database: string, password = "secret") => {
  const c = new pg.Client({ host: "127.0.0.1", port: wire.port, database, user: "app", password });
  await c.connect();
  return c;
};
afterAll(() => {
  wire.stop();
  void host.shutdown();
});

/** Minimal frontend for driving protocol messages by hand. */
async function raw(database: string) {
  const enc = new TextEncoder();
  let buf = new Uint8Array();
  let wake = () => {};
  const sock = await Bun.connect({
    hostname: "127.0.0.1",
    port: wire.port,
    socket: {
      data(_s, d) {
        const n = new Uint8Array(buf.length + d.length);
        n.set(buf);
        n.set(d, buf.length);
        buf = n;
        wake();
      },
    },
  });
  const frame = (type: string, body: Uint8Array) => {
    const out = new Uint8Array(5 + body.length);
    out[0] = type.charCodeAt(0);
    new DataView(out.buffer).setUint32(1, 4 + body.length);
    out.set(body, 5);
    return out;
  };
  const cat = (...p: Uint8Array[]) => {
    const out = new Uint8Array(p.reduce((n, x) => n + x.length, 0));
    let o = 0;
    for (const x of p) (out.set(x, o), (o += x.length));
    return out;
  };
  const z = (s: string) => enc.encode(s + "\0");
  /** Wait for a ReadyForQuery and return the bytes up to it. */
  const ready = async () => {
    for (;;) {
      for (let i = 0; i + 5 <= buf.length; ) {
        const len = new DataView(buf.buffer, buf.byteOffset).getUint32(i + 1);
        if (buf[i] === 0x5a && i + 1 + len <= buf.length) {
          const out = buf.slice(0, i + 1 + len);
          buf = buf.slice(i + 1 + len);
          return out;
        }
        i += 1 + len;
      }
      await new Promise<void>((r) => (wake = r));
    }
  };
  const startup = cat(new Uint8Array(4), new Uint8Array([0, 3, 0, 0]), z("user"), z("app"), z("database"), z(database), new Uint8Array([0]));
  new DataView(startup.buffer).setUint32(0, startup.length);
  sock.write(startup);
  sock.write(frame("p", z("secret")));
  await ready();
  return {
    sock,
    ready,
    /** Parse, Bind and Execute one statement, followed by Flush (no Sync). */
    unsynced: (sql: string) =>
      sock.write(cat(frame("P", cat(z(""), z(sql), new Uint8Array(2))), frame("B", cat(z(""), z(""), new Uint8Array(6))), frame("E", cat(z(""), new Uint8Array(4))), frame("H", new Uint8Array()))),
    sync: () => sock.write(frame("S", new Uint8Array())),
    query: (sql: string) => sock.write(frame("Q", z(sql))),
  };
}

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
  const h = new TenantHost({ BLOBGRES_TOKEN: "secret", BLOBGRES_AUTO_CREATE: "1", BLOBGRES_TENANT_IDLE_MS: "0", BLOBGRES_REPLICATION_DELAY_MS: "600000" }, { store: new MemoryStore() });
  const w = await listenPgWire(h, { port: 0, hostname: "127.0.0.1", ssl: "off" });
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
    await ok(t.evict("cold", {}));
    // A named statement prepared in the cycle that faulted is dropped before the replay.
    const named = { name: "pad_by_id", text: "select pad from big where id = $1" };
    expect((await c.query({ ...named, values: [30000] })).rows[0].pad).toHaveLength(256);
    expect((await c.query({ ...named, values: [31000] })).rows[0].pad).toHaveLength(256);
    await c.end();
  } finally {
    w.stop();
    await h.shutdown();
  }
}, 120_000);

test("an HTTP request waits between a Flush and its Sync", async () => {
  await client.tenant("flush").exec("create table t(n int)");
  const r = await raw("flush");
  r.unsynced("insert into t values (1)");
  await Bun.sleep(200);
  let done = false;
  const http = client.tenant("flush").query<{ c: number }>("select count(*)::int c from t").then((x) => ((done = true), x));
  await Bun.sleep(300);
  expect(done).toBe(false);
  r.sync();
  await r.ready();
  expect((await http).rows[0].c).toBe(1);
  r.sock.end();
}, 60_000);

test("a connection closed between a Flush and its Sync leaves nothing behind", async () => {
  await client.tenant("half").exec("create table t(n int)");
  const r = await raw("half");
  r.unsynced("insert into t values (1)");
  await Bun.sleep(200);
  r.sock.end();
  expect((await client.tenant("half").query<{ c: number }>("select count(*)::int c from t")).rows[0].c).toBe(0);
  await client.tenant("half").query("insert into t values (2)");
  expect((await client.tenant("half").query<{ c: number }>("select count(*)::int c from t")).rows[0].c).toBe(1);
}, 60_000);

test("COPY FROM STDIN is refused and the database keeps working", async () => {
  const c = await connect("copy");
  await c.query("create table t(n int)");
  await expect(c.query("copy t from stdin")).rejects.toThrow(/COPY FROM STDIN is not supported/);
  await c.query("insert into t values (1)");
  expect((await c.query("select count(*)::int c from t")).rows[0].c).toBe(1);
  await c.end();
}, 60_000);

test("drizzle-orm/node-postgres over pgwire", async () => {
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const { pgTable, integer, text } = await import("drizzle-orm/pg-core");
  const orders = pgTable("orders", { id: integer("id").primaryKey(), item: text("item").notNull(), total: integer("total").notNull() });
  const pool = new pg.Pool({ host: "127.0.0.1", port: wire.port, database: "shop", user: "app", password: "secret", max: 1 });
  const db = drizzle(pool);
  await db.transaction(async (tx) => {
    await tx.insert(orders).values({ id: 9, item: "rug", total: 120 });
  });
  expect(await db.select({ item: orders.item }).from(orders).where((await import("drizzle-orm")).eq(orders.id, 9))).toEqual([{ item: "rug" }]);
  await pool.end();
}, 60_000);

test("with a journal, a commit over pgwire survives losing the host", async () => {
  const { MemoryStore } = await import("../src/replication/blobstore");
  const store = new MemoryStore();
  const env = { BLOBGRES_TOKEN: "secret", BLOBGRES_AUTO_CREATE: "1", BLOBGRES_TENANT_IDLE_MS: "0", BLOBGRES_REPLICATION_DELAY_MS: "600000", BLOBGRES_JOURNAL: "objects" };
  const h1 = new TenantHost(env, { store });
  const w1 = await listenPgWire(h1, { port: 0, hostname: "127.0.0.1", ssl: "off" });
  const c = new pg.Client({ host: "127.0.0.1", port: w1.port, database: "j", user: "app", password: "secret" });
  await c.connect();
  await c.query("create table t(n int)");
  await c.query("begin");
  await c.query("insert into t values (1), (2)");
  await c.query("commit");
  await c.end();
  // No snapshot was shipped (10-minute delay): the rows can only come from the journal.
  w1.stop();
  await h1.shutdown();
  const h2 = new TenantHost(env, { store });
  const r = await h2.api("j").query("j", "select count(*)::int c from t");
  expect(r.ok && (r.result.rows[0] as any).c).toBe(2);
  await h2.shutdown();
}, 120_000);

test("refusing COPY in an idle transaction still releases the session by the deadline", async () => {
  const c = await connect("copy-timeout");
  c.on("error", () => {});
  try {
    await c.query("create table t(n int)");
    await c.query("begin; insert into t values (1)");
    await expect(c.query("copy t from stdin")).rejects.toMatchObject({ code: "0A000" });
    const r = await client.tenant("copy-timeout").query("select n from t");
    expect(r.rows).toEqual([]);
  } finally { await c.end(); }
}, 10_000);

test("two drivers can use the same prepared statement name", async () => {
  const a = await connect("names"), b = await connect("names");
  const q = { name: "lookup", text: "select 1 as n" };
  try {
    await a.query(q);
    expect((await b.query({ ...q, text: "select 2 as n" })).rows).toEqual([{ n: 2 }]);
    expect((await a.query(q)).rows).toEqual([{ n: 1 }]);
  } finally { await Promise.all([a.end(), b.end()]); }
}, 30_000);

test("exclusive pgwire refuses competitors, clears state on disconnect, and expires idle leases", async () => {
  const h = new TenantHost({
    BLOBGRES_TOKEN: "secret", BLOBGRES_AUTO_CREATE: "1", BLOBGRES_PGWIRE_SESSION: "exclusive",
    BLOBGRES_PGWIRE_LEASE_IDLE_MS: "1600", BLOBGRES_TENANT_IDLE_MS: "0",
  }, { store: null });
  const w = await listenPgWire(h, { port: 0, hostname: "127.0.0.1", ssl: "off" });
  const dial = async () => {
    const c = new pg.Client({ host: "127.0.0.1", port: w.port, database: "reserved", user: "app", password: "secret" });
    c.on("error", () => {});
    await c.connect();
    return c;
  };
  const api = h.api("reserved");
  const afterClose = async () => {
    for (let i = 0; i < 200; i++) {
      const r = await api.query("reserved", "select 1");
      if (r.ok) return;
      expect(r.error.code).toBe("53300");
      await Bun.sleep(10);
    }
    throw new Error("lease not released");
  };
  try {
    expect((await api.exec("reserved", "create table t(n int); create temp table before_wire(n int)")).ok).toBe(true);
    const a = await dial();
    expect((await a.query("select to_regclass('before_wire') as t")).rows).toEqual([{ t: null }]);
    await a.query("create temp table session_t(n int); set search_path = pg_catalog,public; select pg_advisory_lock(42)");
    await a.query("begin; insert into t values(1)");
    await expect(dial()).rejects.toMatchObject({ code: "53300" });
    for (const outcome of await Promise.all([api.query("reserved", "select * from session_t"), api.evict("reserved")])) {
      expect(outcome).toMatchObject({ ok: false, error: { code: "53300" } });
    }
    // Reading status and history needs no session.
    expect((await api.status("reserved")).ok).toBe(true);
    expect((await api.history("reserved")).ok).toBe(false); // no bucket here
    await a.end();
    await afterClose();
    const b = await dial();
    expect((await b.query("select n from t")).rows).toEqual([]);
    expect((await b.query("select to_regclass('session_t') as t, pg_advisory_unlock(42) as held")).rows).toEqual([{ t: null, held: false }]);
    expect((await b.query("show search_path")).rows[0].search_path).not.toBe("pg_catalog, public");
    await Bun.sleep(2000);
    await expect(b.query("select 1")).rejects.toThrow();
    await afterClose();
    expect((await api.query("reserved", "select 1")).ok).toBe(true);
    const stale = await dial();
    await (h as any).slots.get("reserved").unit.engine.close();
    await expect(stale.query("select 1")).rejects.toMatchObject({ code: "57P01" });
    await afterClose();
  } finally {
    w.stop();
    await h.shutdown();
  }
}, 20_000);
