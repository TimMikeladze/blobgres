import { test, expect, afterAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { createClient, tenantToken } from "../src/client/index";
import { LocalStore } from "../src/manage/local-store";
import { serveManagement } from "../src/manage/server";
import { Management } from "../src/manage/service";
import { TenantHost } from "../src/node/host";
import { hostServe } from "../src/node/pgwire";
import { proxyPgWire } from "../src/node/pgwire-proxy";
import { Router } from "../src/node/router";
import { LocalProcessSpawner } from "../src/node/spawners";
import { MemoryStore } from "../src/replication/blobstore";
import { handleRequest } from "../src/server/worker";

const stops: (() => unknown)[] = [];
afterAll(async () => {
  for (const f of stops) await f();
});
const MAIN = join(import.meta.dir, "../src/node/main.ts");
async function start(args: string[], env: Record<string, string>) {
  const proc = Bun.spawn([process.execPath, ...args], {
    env: { PATH: process.env.PATH!, HOME: process.env.HOME!, PORT: "0", ...env }, stdout: "pipe", stderr: "inherit",
  });
  stops.push(() => proc.kill(9));
  const reader = proc.stdout.getReader();
  let out = "";
  const line = async (re: RegExp) => {
    for (;;) {
      const m = re.exec(out);
      if (m) return m[1];
      const { value, done } = await reader.read();
      if (done) throw new Error("exited: " + out);
      out += new TextDecoder().decode(value);
    }
  };
  return { proc, line };
}
const connect = async (port: number, database: string, password = "t", extra: pg.ClientConfig = {}) => {
  const c = new pg.Client({ host: "127.0.0.1", port, database, user: "app", password, ...extra });
  c.on("error", () => {});
  await c.connect();
  return c;
};

test("SIGTERM: running requests finish, streams end, changes are shipped, exit code 0", async () => {
  const dir = mkdtempSync(join(tmpdir(), "blobgres-"));
  const bucket = join(dir, "bucket.sqlite");
  const { proc, line } = await start([MAIN, "host"], {
    BLOBGRES_TOKEN: "t", BLOBGRES_DATA_DIR: join(dir, "data"), BLOBGRES_LOCAL_STORE: bucket,
    BLOBGRES_REPLICATION_DELAY_MS: "600000", BLOBGRES_PGWIRE_PORT: "0", BLOBGRES_PGWIRE_SSL: "off", BLOBGRES_AUTO_CREATE: "1",
  }).then(async (p) => p);
  const url = `http://127.0.0.1:${await line(/LISTENING (\d+)/)}`;
  const db = createClient({ url, token: "t" }).tenant("db");
  await db.exec("create table t(n int)");
  const stream = await db.listen("ch", () => {});
  const running = db.query("insert into t select 1 from pg_sleep(1.5)");
  await Bun.sleep(300);
  const t = performance.now();
  proc.kill("SIGTERM");
  await Bun.sleep(100);
  // New work is refused while it stops: by the closed port, or with a retryable error.
  await expect(createClient({ url, token: "t" }).tenant("other").query("select 1")).rejects.toThrow();
  expect((await running).affectedRows).toBe(1);
  expect(((await stream.closed) as any)?.code).toBe("57P01");
  expect(await proc.exited).toBe(0);
  expect(performance.now() - t).toBeLessThan(6000);
  // The snapshot in the bucket has it all, without this host's disk.
  const h = new TenantHost({ BLOBGRES_TOKEN: "t" }, { store: new LocalStore(bucket) });
  expect((await h.api("db").query("db", "select count(*)::int c from t") as any).result.rows).toEqual([{ c: 1 }]);
  h.shutdown();
}, 30_000);

test("a query that never ends does not keep a host from stopping", async () => {
  const { proc, line } = await start([MAIN, "host"], { BLOBGRES_TOKEN: "t", BLOBGRES_AUTO_CREATE: "1", BLOBGRES_SHUTDOWN_MS: "2000", BLOBGRES_DATA_DIR: mkdtempSync(join(tmpdir(), "blobgres-")) });
  const db = createClient({ url: `http://127.0.0.1:${await line(/LISTENING (\d+)/)}`, token: "t" }).tenant("db");
  await db.exec("create table t(n int)");
  const running = db.exec("insert into t values (1); select count(*) from generate_series(1, 2000000000)").then(() => null, (e) => e);
  await Bun.sleep(300);
  const t = performance.now();
  proc.kill("SIGTERM");
  expect((await running)?.code).toBe("57014");
  expect(await proc.exited).toBe(0);
  expect(performance.now() - t).toBeLessThan(3000);
}, 30_000);

test("browsers may call every HTTP front end", async () => {
  const host = new TenantHost({ BLOBGRES_TOKEN: "t", BLOBGRES_AUTO_CREATE: "1" }, { store: null });
  const listed = new TenantHost({ BLOBGRES_TOKEN: "t", BLOBGRES_CORS_ORIGIN: "https://a.example, https://b.example" }, { store: null });
  const off = new TenantHost({ BLOBGRES_TOKEN: "t", BLOBGRES_CORS_ORIGIN: "off" }, { store: null });
  const router = new Router({ store: new MemoryStore(), secret: "t", spawner: { spawn: async () => { throw new Error("unused"); } } });
  stops.push(() => [host, listed, off].forEach((h) => h.shutdown()));
  const url = "http://x/v1/tenants/db/query";
  const pre = { method: "OPTIONS", headers: { origin: "https://b.example", "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" } };
  const worker = (r: Request) => handleRequest(r, { BLOBGRES_TOKEN: "t" } as any);
  for (const fetch of [host.fetch, router.fetch, worker]) {
    const res = await fetch(new Request(url, pre));
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-headers")).toContain("authorization");
    // Errors have to be readable, too.
    const denied = await fetch(new Request(url, { method: "POST", headers: { origin: "https://b.example" } }));
    expect([denied.status, denied.headers.get("access-control-allow-origin")]).toEqual([401, "*"]);
  }
  const live = await host.fetch(new Request("http://x/v1/tenants/db/live", { method: "POST", headers: { origin: "https://b.example", authorization: "Bearer t" }, body: '{"sql":"select 1"}' }));
  expect(live.headers.get("access-control-allow-origin")).toBe("*");
  await live.body!.cancel();
  const res = await listed.fetch(new Request(url, pre));
  expect([res.headers.get("access-control-allow-origin"), res.headers.get("vary")]).toEqual(["https://b.example", "Origin"]);
  const other = await listed.fetch(new Request(url, { ...pre, headers: { origin: "https://c.example" } }));
  expect(other.headers.get("access-control-allow-origin")).toBeNull();
  expect((await off.fetch(new Request(url, pre))).headers.get("access-control-allow-origin")).toBeNull();
});

test("a router starts hosts for existing databases only, and relays cancel requests", async () => {
  const dir = mkdtempSync(join(tmpdir(), "blobgres-"));
  const store = new LocalStore(join(dir, "bucket.sqlite"));
  const spawner = new LocalProcessSpawner({ entry: MAIN, env: { BLOBGRES_TOKEN: "t", BLOBGRES_LOCAL_STORE: join(dir, "bucket.sqlite"), BLOBGRES_JOURNAL: "objects" } });
  const router = new Router({ store, spawner, secret: "t" });
  const server = Bun.serve({ port: 0, idleTimeout: 255, ...router.serve() });
  const proxy = await proxyPgWire({ url: String(server.url), port: 0 });
  stops.push(() => (proxy.stop(), server.stop(true), spawner.stopAll()));
  const client = createClient({ url: String(server.url), token: "t" });
  await expect(client.tenant("nope").query("select 1")).rejects.toMatchObject({ status: 404, code: "3D000", missing: true });
  await expect(connect(proxy.port, "nope")).rejects.toMatchObject({ code: "3D000" });
  await expect(createClient({ url: String(server.url), token: await tenantToken("t", "nope") }).tenant("nope").create()).rejects.toMatchObject({ status: 401 });
  expect(router.stats.spawned).toBe(0);
  const [created] = await Promise.all([client.tenant("db").create(), client.tenant("db").query("select 1").catch((e) => e)]);
  expect(created).toEqual({ tenant: "db", created: true });
  await client.tenant("db").exec("create table t(n int); insert into t values (1)");

  const a = await connect(proxy.port, "db", "t", { options: "-c search_path=pg_catalog" });
  expect((await a.query("show search_path")).rows[0].search_path).toBe("pg_catalog");
  const t = performance.now();
  const running = a.query("select pg_sleep(20)").catch((e) => e);
  await Bun.sleep(200);
  const s = await Bun.connect({ hostname: "127.0.0.1", port: proxy.port, socket: { data() {} } });
  const m = Buffer.alloc(16);
  [16, 80877102, (a as any).processID, (a as any).secretKey].forEach((v, i) => m.writeInt32BE(v, i * 4));
  s.write(m);
  expect((await running).code).toBe("57014");
  expect(performance.now() - t).toBeLessThan(5000);
  await a.end();
  // The host's replacement finds what it left.
  spawner.crash((await router.owner("db")).ref);
  expect((await client.tenant("db").query("select n from t").catch(() => client.tenant("db").query("select n from t"))).rows).toEqual([{ n: 1 }]);
}, 60_000);

test("the console's service: grants reach every tenant route, and a connection leaves it usable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "manage-"));
  const { proc, line } = await start([join(import.meta.dir, "../src/manage/main.ts")], { BLOBGRES_CATALOG_DIR: dir, BLOBGRES_MANAGEMENT_TOKEN: "admin" });
  const url = await line(/console (http\S+)/);
  const api = async (path: string, body?: object, token = "admin", status = 200) => {
    const res = await fetch(new URL(path, url), { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) });
    const json: any = await res.json();
    expect([path, res.status, json.error?.message]).toEqual([path, status, undefined]);
    return json;
  };
  await api("/api/databases", { name: "main" });
  const grant = await api("/api/databases/main/grant", { ttlSeconds: 600 });
  const db = createClient({ url, token: grant.token }).tenant("main");
  await db.exec("create table t(x float8); insert into t values ('NaN')");
  expect((await api("/api/databases/main/sql", { sql: "select x from t" })).results[0].rows).toEqual([["NaN"]]);
  const got: string[] = [], seen: number[] = [];
  const listen = await db.listen("ch", (n) => void got.push(n.payload));
  await db.live<{ c: number }>("select count(*)::int c from t", [], (r) => void seen.push(r.rows[0].c));
  expect((await db.status()).tenant).toBe("main");
  await api("/api/databases", { name: "branch", from: "main" });
  expect((await db.history()).forks).toEqual(["branch"]);
  await db.exec("notify ch, 'hi'; insert into t values (1)");
  for (let i = 0; i < 100 && (seen.length < 2 || !got.length); i++) await Bun.sleep(20);
  expect([got, seen]).toEqual([["hi"], [1, 2]]);

  // What `blobgres connect` does: a proxy to the service, with the grant as its password.
  const proxy = await proxyPgWire({ url, port: 0 });
  stops.push(() => proxy.stop());
  const c = await connect(proxy.port, "main", grant.token, { options: "-c search_path=pg_catalog,public" });
  expect((await c.query("show search_path")).rows[0].search_path).toBe("pg_catalog,public");
  const shown = await api("/api/databases/main");
  expect(shown.status.booted).toBe(true);
  expect(shown.history.versions.length).toBeGreaterThan(0);
  expect((await api("/api/databases/main/sql", { sql: "select 1" })).results[0].rows).toEqual([[1]]);
  await c.query("begin");
  await api("/api/databases/main");
  await c.query("commit");

  // Streams and connections end with their grant.
  const pre = await fetch(new URL("/v1/tenants/main/query", url), { method: "OPTIONS", headers: { origin: "https://a.example" } });
  expect(pre.headers.get("access-control-allow-origin")).toBe("*");
  expect((await fetch(new URL("/api/databases", url), { headers: { origin: "https://a.example", authorization: "Bearer admin" } })).headers.get("access-control-allow-origin")).toBeNull();
  const dropped = new Promise((r) => c.on("end", () => r(null)));
  await api("/api/databases/main/revoke", { id: grant.id });
  expect(((await listen.closed) as any)?.code).toBe("28000");
  await dropped;
  await expect(db.status()).rejects.toMatchObject({ status: 401 });
  const t = performance.now();
  proc.kill("SIGTERM");
  expect(await proc.exited).toBe(0);
  expect(performance.now() - t).toBeLessThan(6000);
}, 60_000);
