import { test, expect, afterAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { PGlite } from "@electric-sql/pglite";
import { DEFAULT_POSTGRESQL_CONF } from "../src/config";
import { DOStorageFS } from "../src/fs/do-storage-fs";
import { interruptibleWasm } from "../src/node/interrupts";
import { bunSqliteStorage } from "../src/node/sqlite-storage";
import { cancelBuffer, Interrupts } from "../src/wasm/interrupts";
import { createClient } from "../src/client/index";
import { TenantHost, type HostEnv } from "../src/node/host";
import { hostServe, listenPgWire } from "../src/node/pgwire";
import { proxyPgWire } from "../src/node/pgwire-proxy";

const stops: (() => unknown)[] = [];
afterAll(async () => {
  for (const f of stops) await f();
});
/** As `main.ts host` runs it: one thread per database. */
async function server(env: Partial<HostEnv> = {}) {
  const host = new TenantHost({ BLOBGRES_TOKEN: "t", BLOBGRES_AUTO_CREATE: "1", BLOBGRES_DATA_DIR: mkdtempSync(join(tmpdir(), "blobgres-")), ...env });
  const wire = await listenPgWire(host, { port: 0, hostname: "127.0.0.1", ssl: "off" });
  const http = Bun.serve({ port: 0, hostname: "127.0.0.1", ...hostServe(host) });
  stops.push(() => (wire.stop(), http.stop(true), host.stop(500)));
  const client = createClient({ url: String(http.url), token: "t" });
  const connect = async (database: string, o: pg.ClientConfig = {}) => {
    const c = new pg.Client({ host: "127.0.0.1", port: wire.port, database, user: "app", password: "t", ...o });
    c.on("error", () => {});
    await c.connect();
    return c;
  };
  return { host, http, wire, client, connect };
}
const SLOW = "select count(*) from generate_series(1, 200000000)";
/** Handles an error after another: Postgres sets its timers again each time. */
const ERRORS = "do $$ begin loop begin perform 1/0; exception when others then null; end; end loop; end $$";
const timed = async <T,>(p: Promise<T>) => {
  const t = performance.now();
  const v = await p.then((r) => ({ r, e: undefined }), (e) => ({ r: undefined, e }));
  return { ...v, ms: performance.now() - t };
};

for (const threads of ["1", "0"]) {
  test(`statement timeouts end a running query (BLOBGRES_THREADS=${threads})`, async () => {
    const { client, connect } = await server({ BLOBGRES_THREADS: threads });
    const db = client.tenant("a");
    await db.exec("create table t(n int)");
    const c = await connect("a", { statement_timeout: 200 });
    for (const q of [SLOW, "select pg_sleep(20)", "do $$ begin loop end loop; end $$", ERRORS]) {
      const r = await timed(c.query(q));
      expect(r.e).toMatchObject({ code: "57014", message: "canceling statement due to statement timeout" });
      expect(r.ms).toBeLessThan(1500);
      expect(r.ms).toBeGreaterThan(150);
    }
    // The connection, its transaction handling and other sessions go on as usual.
    expect((await c.query("select 1 a")).rows).toEqual([{ a: 1 }]);
    await c.query("begin");
    await c.query("insert into t values (1)");
    expect((await timed(c.query(SLOW))).e.code).toBe("57014");
    await c.query("rollback");
    expect((await db.query("select count(*)::int c from t")).rows).toEqual([{ c: 0 }]);
    // Over HTTP, for one request.
    const r = await timed(db.transaction([{ sql: "set local statement_timeout = 200" }, { sql: SLOW }]));
    expect(r.e).toMatchObject({ status: 400, code: "57014" });
    expect(r.ms).toBeLessThan(1500);
    await c.end();
  });
}

test("a cancel request ends the query it names, and only that one", async () => {
  const { client, connect, http } = await server();
  await client.tenant("a").query("select 1");
  const proxy = await proxyPgWire({ url: String(http.url), port: 0 });
  stops.push(() => proxy.stop());
  for (const port of [undefined, proxy.port]) {
    const o = port ? { port } : {};
    const [a, b] = [await connect("a", o), await connect("a", o)];
    const cancel = async (c: any, key = c.secretKey) => {
      const s = await Bun.connect({ hostname: "127.0.0.1", port: c.port, socket: { data() {} } });
      const m = Buffer.alloc(16);
      m.writeInt32BE(16, 0);
      m.writeInt32BE(80877102, 4);
      m.writeInt32BE(c.processID, 8);
      m.writeInt32BE(key, 12);
      s.write(m);
    };
    const run = timed(a.query(SLOW));
    await Bun.sleep(150);
    await cancel(a, 12345); // wrong key
    await cancel(b); // runs nothing
    await Bun.sleep(150);
    await cancel(a);
    const r = await run;
    expect(r.e).toMatchObject({ code: "57014", message: "canceling statement due to user request" });
    expect(r.ms).toBeGreaterThan(290);
    expect(r.ms).toBeLessThan(1500);
    const s = timed(a.query("select pg_sleep(20)"));
    await Bun.sleep(100);
    await cancel(a);
    expect((await s).ms).toBeLessThan(1500);
    // One that comes too late does not hit the next query.
    await cancel(a);
    await Bun.sleep(50);
    expect((await a.query("select count(*)::int c from generate_series(1, 100000)")).rows).toEqual([{ c: 100000 }]);
    expect((await b.query("select 1 a")).rows).toEqual([{ a: 1 }]);
    await a.end();
    await b.end();
  }
});

test("a long query in one database does not hold up others, or the host", async () => {
  const { client, connect, http } = await server();
  await Promise.all(["a", "b"].map((d) => client.tenant(d).query("select 1")));
  const c = await connect("a", { statement_timeout: 1500 });
  const slow = timed(c.query(SLOW));
  await Bun.sleep(50);
  for (let i = 0; i < 5; i++) {
    expect((await timed(client.tenant("b").query("select 1"))).ms).toBeLessThan(150);
    expect((await timed(fetch(new URL("/healthz", http.url)))).ms).toBeLessThan(150);
  }
  expect((await slow).e.code).toBe("57014");
  await c.end();
});

test("a database's thread dying is an unknown outcome for its requests, and nothing else", async () => {
  const { host, client } = await server();
  const db = client.tenant("a");
  await db.exec("create table t(n int); insert into t values (1)");
  await client.tenant("b").query("select 1");
  const running = timed(db.query("select pg_sleep(20)"));
  await Bun.sleep(100);
  (host["slots"].get("a")!.unit as any).worker.terminate();
  expect((await running).e).toMatchObject({ code: "OUTCOME_UNKNOWN" });
  expect((await db.query("select n from t")).rows).toEqual([{ n: 1 }]);
  expect((await client.tenant("b").query("select 1 a")).rows).toEqual([{ a: 1 }]);
});

test("streams, notifications and settings work across threads", async () => {
  const { client, connect, host } = await server();
  const db = client.tenant("a");
  await db.exec("create table t(n int)");
  const got: string[] = [], counts: number[] = [];
  const l = await db.listen("ch", (n) => void got.push(n.payload));
  const q = await db.live<{ c: number }>("select count(*)::int c from t", [], (r) => void counts.push(r.rows[0].c));
  const c = await connect("a", { options: "-c search_path=pg_catalog" });
  const seen: string[] = [];
  c.on("notification", (n) => void seen.push(n.payload!));
  await c.query("listen ch");
  await db.exec("insert into t values (1); notify ch, 'x'");
  await Bun.sleep(500);
  expect([got, counts, seen]).toEqual([["x"], [0, 1], ["x"]]);
  expect((await c.query("show search_path")).rows[0].search_path).toBe("pg_catalog");
  expect(host["slots"].get("a")!.unit.subscriptions).toBe(3);
  l.close();
  q.close();
  await c.end();
  for (let i = 0; i < 100 && host["slots"].get("a")!.unit.subscriptions; i++) await Bun.sleep(10);
  expect(host["slots"].get("a")!.unit.subscriptions).toBe(0);
  // Idle: closed, its thread gone, and opened again on demand.
  await host.closeIdle(0);
  expect(host["slots"].size).toBe(0);
  expect((await db.query("select n from t")).rows).toEqual([{ n: 1 }]);
});

test("transaction and idle timeouts end the connection, not the database", async () => {
  const { client, connect } = await server();
  const db = client.tenant("a");
  await db.exec("create table t(n int)");
  const other = await connect("a");
  const ended = (c: pg.Client) => new Promise<any>((r) => c.once("error", r));
  const cases: [string, string, (c: pg.Client) => Promise<unknown>][] = [
    ["transaction_timeout=200", "25P04", (c) => c.query(SLOW)],
    ["idle_in_transaction_session_timeout=200", "25P03", () => Bun.sleep(2000)],
    ["idle_session_timeout=200", "57P05", (c) => c.query("rollback").then(() => Bun.sleep(2000))],
  ];
  for (const [option, code, act] of cases) {
    const c = await connect("a", { options: `-c ${option}` });
    await c.query("begin");
    await c.query("insert into t values (1)");
    const error = await Promise.race([ended(c), act(c).then(() => null, (e) => e)]);
    expect([option, error?.code]).toEqual([option, code]);
    await expect(c.query("select 1")).rejects.toThrow();
    expect((await db.query("select count(*)::int c from t")).rows).toEqual([{ c: 0 }]);
    expect((await other.query("select 1 a")).rows).toEqual([{ a: 1 }]);
  }
  // Over HTTP too.
  await expect(db.transaction([{ sql: "set local transaction_timeout = 200" }, { sql: SLOW }])).rejects.toMatchObject({ code: "25P04" });
  await db.exec("insert into t values (2)");
  expect((await db.query("select n from t")).rows).toEqual([{ n: 2 }]);
  await other.end();
});

test("after a crash, a query may run past the 10 seconds at which recovery would report progress", async () => {
  const storage = bunSqliteStorage(":memory:") as any;
  const boot = async () => {
    const interrupts = new Interrupts(new Int32Array(cancelBuffer()));
    const fs = new DOStorageFS(storage);
    const module = await interruptibleWasm();
    interrupts.attach(fs, module);
    const pg = await PGlite.create({ fs, pgliteWasmModule: module, postgresqlconf: [...DEFAULT_POSTGRESQL_CONF] } as any);
    return { interrupts, pg };
  };
  const a = await boot();
  await a.pg.exec("create table t(a int); insert into t values (1)");
  const { interrupts, pg } = await boot(); // the first one never shut down
  interrupts.begin(7);
  expect((await pg.query("select pg_sleep(11), (select a from t) a")).rows).toMatchObject([{ a: 1 }]);
  interrupts.end();
}, 30_000);
