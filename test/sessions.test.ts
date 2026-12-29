import { test, expect, afterAll } from "bun:test";
import pg from "pg";
import { createClient } from "../src/client/index";
import { TenantHost, type HostEnv } from "../src/node/host";
import { listenPgWire } from "../src/node/pgwire";
import { startupSettings } from "../src/server/pgwire";
import { MemoryStore } from "../src/replication/blobstore";

const stops: (() => void)[] = [];
afterAll(() => stops.forEach((f) => f()));
async function server(env: Partial<HostEnv> = {}, store: MemoryStore | null = null) {
  const host = new TenantHost({ BLOBGRES_TOKEN: "t", BLOBGRES_AUTO_CREATE: "1", BLOBGRES_TENANT_IDLE_MS: "0", BLOBGRES_REPLICATION_DELAY_MS: "600000", ...env }, { store });
  const wire = await listenPgWire(host, { port: 0, hostname: "127.0.0.1", ssl: "off" });
  stops.push(() => (wire.stop(), host.shutdown()));
  const client = createClient({ url: "http://x", token: "t", fetch: ((u: string, i: RequestInit) => host.fetch(new Request(u, i))) as typeof fetch });
  const connect = async (database: string, o: pg.ClientConfig = {}) => {
    const c = new pg.Client({ host: "127.0.0.1", port: wire.port, database, user: "app", password: "t", ...o });
    c.on("error", () => {});
    await c.connect();
    return c;
  };
  return { host, wire, client, connect };
}
const one = async (c: { query(q: string): Promise<{ rows: any[] }> }, q: string) => Object.values((await c.query(q)).rows[0])[0];
const quick = <T,>(p: Promise<T>, ms = 2000) => Promise.race([p, Bun.sleep(ms).then(() => Promise.reject(new Error(`took over ${ms}ms`)))]) as Promise<T>;

test("startup options are parsed like postgres's command line", () => {
  expect(startupSettings({ user: "u", database: "d", options: String.raw`-c search_path=a,b -cwork_mem=1MB --statement-timeout=5s -c app.x=a\ b`, TimeZone: "UTC", client_encoding: "UTF8", "_pq_.x": "1" }))
    .toEqual({ search_path: "a,b", work_mem: "1MB", statement_timeout: "5s", "app.x": "a b", TimeZone: "UTC" });
  expect(() => startupSettings({ options: "-x" })).toThrow("invalid command-line argument");
});

test("startup options and SET belong to one connection", async () => {
  const { client, connect } = await server();
  await client.tenant("s").exec("create schema a; create schema b; create table a.t(v text); insert into a.t values ('a'); create table b.t(v text); insert into b.t values ('b'); create role reader; grant usage on schema a to reader; grant select on a.t to reader");
  const a = await connect("s", { options: "-c search_path=a -c app.user_id=1", application_name: "one" });
  const b = await connect("s", { options: "-c search_path=b", statement_timeout: 5000 });
  for (let i = 0; i < 2; i++) {
    expect(await one(a, "select v from t")).toBe("a");
    expect(await one(b, "select v from t")).toBe("b");
  }
  expect(await one(a, "show application_name")).toBe("one");
  expect(await one(b, "show statement_timeout")).toBe("5s");
  expect(await one(a, "show statement_timeout")).toBe("0");
  // HTTP has its own, untouched ones.
  expect((await client.tenant("s").query<any>("select current_setting('search_path') s, current_setting('app.user_id', true) u")).rows[0]).toMatchObject({ s: "public" });

  await a.query("set role reader");
  await a.query("select set_config('app.user_id', '2', false)");
  expect(await one(b, "select current_user")).toBe("postgres");
  expect((await a.query("select current_user::text u, current_setting('app.user_id') i, v from t")).rows).toEqual([{ u: "reader", i: "2", v: "a" }]);
  await a.query("reset role");
  // RESET goes back to what the connection started with.
  await a.query("set search_path = b");
  expect(await one(a, "select v from t")).toBe("b");
  await b.query("select 1");
  expect(await one(a, "select v from t")).toBe("b");
  await a.query("reset search_path");
  await b.query("select 1");
  expect(await one(a, "select v from t")).toBe("a");
  await a.query("discard all");
  await b.query("select 1");
  expect(await one(a, "select v from t")).toBe("a");
  // SET LOCAL and rolled-back SETs leave nothing.
  await a.query("begin; set local search_path = b; commit");
  await a.query("begin");
  await a.query("set search_path = b");
  await a.query("rollback");
  await b.query("select 1");
  expect(await one(a, "select v from t")).toBe("a");
  await a.end();
  await b.end();
});

test("a bad startup option refuses the connection with Postgres's error", async () => {
  const { connect } = await server();
  await expect(connect("s", { options: "-c nonsense=1" })).rejects.toMatchObject({ code: "42704", severity: "FATAL" });
  await expect(connect("s", { options: "-c work_mem=lots" })).rejects.toMatchObject({ code: "22023" });
  const ok = await connect("s");
  expect(await one(ok, "select 1")).toBe(1);
  await ok.end();
});

test("settings survive a Postgres restart under the connection's feet", async () => {
  const { host, client, connect } = await server();
  const c = await connect("s", { options: "-c search_path=pg_catalog" });
  await (host["slots"].get("s")!.unit as any).engine.close();
  await client.tenant("s").query("select 1");
  expect(await one(c, "show search_path")).toBe("pg_catalog");
  await c.end();
});

test("status, history and backups don't wait for an open transaction", async () => {
  const { client, connect } = await server({}, new MemoryStore());
  const db = client.tenant("s");
  await db.exec("create table t(n int); insert into t values (1)");
  const c = await connect("s");
  await c.query("begin");
  await c.query("insert into t values (2)");
  const st = await quick(db.status());
  expect(st.databaseBytes).toBeGreaterThan(1e6);
  await quick(db.replicate());
  expect((await quick(db.history())).versions.length).toBeGreaterThan(0);
  const fork = await quick(db.fork("child"), 5000);
  expect((await fork.query<{ n: number }>("select n from t")).rows).toEqual([{ n: 1 }]);
  await c.query("commit");
  await c.end();
  const real = await db.query<{ s: string }>("select pg_database_size('postgres')::text s");
  expect(Math.abs((await db.status()).databaseBytes! / Number(real.rows[0].s) - 1)).toBeLessThan(0.1);
});

test("deleting a database ends its connections instead of giving them a new one", async () => {
  for (const auto of ["1", "0"]) {
    const { host, client, connect } = await server({ BLOBGRES_AUTO_CREATE: auto });
    const db = client.tenant("gone");
    await db.create();
    await db.exec("create table t(n int)");
    const idle = await connect("gone");
    const inTx = await connect("gone");
    await inTx.query("begin");
    await inTx.query("insert into t values (1)");
    const ended = new Promise((r) => idle.on("end", () => r(null)));
    await quick(db.destroy());
    await quick(ended);
    await expect(idle.query("select 1")).rejects.toThrow();
    await expect(inTx.query("commit")).rejects.toThrow();
    if (auto === "0") {
      expect(host["slots"].size).toBeLessThan(2);
      await expect(connect("gone")).rejects.toMatchObject({ code: "3D000" });
    } else expect((await client.tenant("gone").query("select to_regclass('t') t")).rows).toEqual([{ t: null }]);
  }
});

test("a pool survives reset-from-remote with fresh connections", async () => {
  const { client, wire } = await server({}, new MemoryStore());
  const db = client.tenant("p");
  await db.exec("create table t(n int); insert into t values (1)");
  await db.replicate();
  const pool = new pg.Pool({ host: "127.0.0.1", port: wire.port, database: "p", user: "app", password: "t", max: 2 });
  pool.on("error", () => {});
  await pool.query("insert into t values (2)");
  await db.resetFromRemote();
  await Bun.sleep(20);
  expect((await pool.query("select count(*)::int c from t")).rows).toEqual([{ c: 1 }]);
  await pool.end();
});
