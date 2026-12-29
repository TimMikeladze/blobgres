import { test, expect, afterAll } from "bun:test";
import pg from "pg";
import { TenantHost } from "../src/node/host";
import { listenPgWire } from "../src/node/pgwire";
import { createClient, BlobgresError, type Notification, type QueryResult } from "../src/client/index";
import type { LocalTenant } from "../src/node/tenant";
import { listenOps } from "../src/engine/notify";

const host = new TenantHost({ BLOBGRES_TOKEN: "secret", BLOBGRES_AUTO_CREATE: "1", BLOBGRES_TENANT_IDLE_MS: "0", BLOBGRES_LIVE_DEBOUNCE_MS: "10" }, { store: null });
const wire = await listenPgWire(host, { port: 0, hostname: "127.0.0.1", ssl: "off" });
const client = createClient({ url: "http://blobgres.test", token: "secret", fetch: ((req: any, init: any) => host.fetch(new Request(req, init))) as typeof fetch });
const open: pg.Client[] = [];
const connect = async (database: string) => {
  const c = new pg.Client({ host: "127.0.0.1", port: wire.port, database, user: "app", password: "secret" });
  await c.connect();
  open.push(c);
  return c;
};
afterAll(async () => {
  for (const c of open) await c.end().catch(() => {});
  wire.stop();
  await host.shutdown();
});

const collect = (c: pg.Client) => {
  const got: pg.Notification[] = [];
  c.on("notification", (n) => got.push(n));
  return got;
};
const until = async (check: () => boolean, ms = 3000) => {
  for (const t0 = Date.now(); !check(); ) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await Bun.sleep(10);
  }
};

test("parses LISTEN and UNLISTEN the way Postgres folds names", () => {
  expect(listenOps(`LISTEN Jobs; select 'listen x'; /* listen y */ unlisten "Mixed""Q"; UNLISTEN *`)).toEqual([
    { op: "listen", channel: "jobs" },
    { op: "unlisten", channel: 'Mixed"Q' },
    { op: "unlisten-all" },
  ]);
  expect(listenOps("select $$; listen z; $$")).toEqual([]);
  expect(listenOps(`listen ${"a".repeat(70)}`)).toEqual([{ op: "listen", channel: "a".repeat(63) }]);
});

test("pgwire: NOTIFY reaches only the connections listening on the channel", async () => {
  const db = `rt-${Date.now()}`;
  const [a, b, c] = [await connect(db), await connect(db), await connect(db)];
  const [ga, gb, gc] = [collect(a), collect(b), collect(c)];
  await a.query("LISTEN jobs");
  await c.query("LISTEN other");
  await b.query("NOTIFY jobs, 'one'");
  await b.query("select pg_notify('jobs', 'two')");
  await until(() => ga.length === 2);
  expect(ga.map((n) => n.payload)).toEqual(["one", "two"]);
  // The sender pid is the notifying connection's BackendKeyData pid.
  expect(ga[0].processId).toBe((b as any).processID);
  await Bun.sleep(50);
  expect(gb).toEqual([]);
  expect(gc).toEqual([]);

  // Another connection's UNLISTEN * leaves a's subscription alone.
  await b.query("LISTEN jobs");
  await b.query("UNLISTEN *");
  await c.query("NOTIFY jobs, 'three'");
  await until(() => ga.length === 3);
  await Bun.sleep(50);
  expect(gb).toEqual([]);
});

test("pgwire: notifications wait for commit, and a rolled-back LISTEN does nothing", async () => {
  const db = `rt-tx-${Date.now()}`;
  const [a, b] = [await connect(db), await connect(db)];
  const ga = collect(a);
  await a.query("BEGIN");
  await a.query("LISTEN later");
  await a.query("ROLLBACK");
  await a.query("LISTEN jobs");
  await b.query("BEGIN");
  await b.query("NOTIFY jobs, 'held'");
  await Bun.sleep(50);
  expect(ga).toEqual([]);
  await b.query("COMMIT");
  await until(() => ga.length === 1);
  await b.query("NOTIFY later, 'x'");
  await b.query("BEGIN");
  await b.query("NOTIFY jobs, 'rolled back'");
  await b.query("ROLLBACK");
  await Bun.sleep(50);
  expect(ga.map((n) => n.payload)).toEqual(["held"]);
});

test("HTTP: listen streams NOTIFYs from HTTP and pgwire, and refuses LISTEN in queries", async () => {
  const db = `rt-http-${Date.now()}`;
  const t = client.tenant(db);
  const got: Notification[] = [];
  const sub = await t.listen(["jobs", "Mixed Case"], (n) => got.push(n));
  await t.query("select pg_notify('jobs', $1)", ["from http"]);
  const w = await connect(db);
  await w.query(`NOTIFY "Mixed Case", 'from pgwire'`);
  await t.query("select pg_notify('ignored', 'x')");
  await until(() => got.length === 2);
  expect(got).toEqual([
    { channel: "jobs", payload: "from http" },
    { channel: "Mixed Case", payload: "from pgwire" },
  ]);
  const err = await t.query("LISTEN jobs").catch((e) => e);
  expect(err).toBeInstanceOf(BlobgresError);
  expect(err.status).toBe(400);
  sub.close();
  expect(await sub.closed).toBeUndefined();
  await until(() => host["slots"].get(db)!.unit.subscriptions === 0);
  await expect(t.listen([], () => {})).rejects.toThrow(/channels/);
});

test("HTTP listen survives a Postgres restart", async () => {
  const db = `rt-restart-${Date.now()}`;
  const t = client.tenant(db);
  const got: Notification[] = [];
  const sub = await t.listen("jobs", (n) => got.push(n));
  await (host["slots"].get(db)!.unit as LocalTenant).engine.close();
  await t.query("select pg_notify('jobs', 'after restart')");
  await until(() => got.length === 1);
  sub.close();
});

test("live: pushes a new result after writes that change it", async () => {
  const db = `rt-live-${Date.now()}`;
  const t = client.tenant(db);
  await t.exec("create table todos(id serial primary key, title text); create table other(x int)");
  const seen: QueryResult<{ n: number }>[] = [];
  const sub = await t.live<{ n: number }>("select count(*)::int n from todos where title like $1", ["%"], (r) => seen.push(r));
  expect(seen.map((r) => r.rows[0].n)).toEqual([0]);
  await t.query("insert into todos(title) values ('a')");
  await until(() => seen.length === 2);
  const w = await connect(db);
  await w.query("insert into todos(title) values ('b')");
  await until(() => seen.length === 3);
  // A write that leaves the result alone sends nothing.
  await t.query("insert into other values (1)");
  await Bun.sleep(100);
  expect(seen.map((r) => r.rows[0].n)).toEqual([0, 1, 2]);
  sub.close();
  await sub.closed;
  await until(() => host["slots"].get(db)!.unit.subscriptions === 0);

  // Each run is read-only, and a bad query fails before the stream starts.
  await expect(t.live("select nextval('todos_id_seq')", [], () => {})).rejects.toThrow(/read-only/);
  await expect(t.live("select * from missing", [], () => {})).rejects.toThrow(/missing/);
});

test("live: dropping the table ends the stream with an error", async () => {
  const db = `rt-live-drop-${Date.now()}`;
  const t = client.tenant(db);
  await t.exec("create table items(id int)");
  let closedWith: Error | undefined;
  const sub = await t.live("select * from items", [], () => {}, { onClose: (e) => (closedWith = e) });
  await t.exec("drop table items");
  const e = await sub.closed;
  expect(e?.message).toMatch(/items/);
  expect(closedWith).toBe(e);
});
