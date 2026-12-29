import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import pg from "pg";
import { TenantHost } from "../src/node/host";
import { hostServe, listenPgWire, tlsSource } from "../src/node/pgwire";
import { proxyPgWire } from "../src/node/pgwire-proxy";
import { Router } from "../src/node/router";
import { LocalProcessSpawner } from "../src/node/spawners";
import { MemoryStore } from "../src/replication/blobstore";
import { copiesFromStdin } from "../src/engine/tenant-engine";
import { createClient } from "../src/client/index";

const host = new TenantHost({ BLOBGRES_TOKEN: "secret", BLOBGRES_AUTO_CREATE: "1", BLOBGRES_TENANT_IDLE_MS: "0" }, { store: null });
const cleanup: (() => unknown)[] = [];
afterAll(async () => {
  for (const f of cleanup.reverse()) await f();
  await host.shutdown();
});

const dir = mkdtempSync(join(tmpdir(), "pgwire-tls-"));
function makeCert(name: string) {
  const cert = join(dir, `${name}.crt`);
  const key = join(dir, `${name}.key`);
  const r = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", `/CN=${name}`]);
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return { cert, key };
}
const hasOpenssl = Bun.which("openssl") !== null;

/** Send raw bytes to a TCP port and collect what comes back until the server closes. */
async function exchange(port: number, bytes: Uint8Array, waitMs = 3000) {
  return new Promise<Buffer>((resolve) => {
    const chunks: Buffer[] = [];
    const s = net.connect(port, "127.0.0.1", () => s.write(bytes));
    s.on("data", (d: Buffer) => chunks.push(d));
    const done = () => resolve(Buffer.concat(chunks));
    s.on("close", done);
    s.on("error", done);
    setTimeout(() => (s.destroy(), done()), waitMs);
  });
}
const startup = (database: string) => {
  const body = Buffer.from(`user\0app\0database\0${database}\0\0`);
  const b = Buffer.alloc(8 + body.length);
  b.writeUInt32BE(b.length, 0);
  b.writeInt32BE(196608, 4);
  body.copy(b, 8);
  return b;
};
const sslRequest = () => {
  const b = Buffer.alloc(8);
  b.writeUInt32BE(8, 0);
  b.writeInt32BE(80877103, 4);
  return b;
};

test("copiesFromStdin ignores comments and string literals", () => {
  expect(copiesFromStdin("copy t from stdin")).toBe(true);
  expect(copiesFromStdin("COPY t (a, b) FROM STDIN WITH (FORMAT csv)")).toBe(true);
  expect(copiesFromStdin("copy t from/**/stdin")).toBe(true);
  expect(copiesFromStdin("copy t to stdout")).toBe(false);
  expect(copiesFromStdin("select 'copy t from stdin'")).toBe(false);
  expect(copiesFromStdin("-- copy t from stdin\nselect 1")).toBe(false);
  expect(copiesFromStdin("copy t to stdout; select 'from stdin'")).toBe(false);
});

test.skipIf(!hasOpenssl)("TLS: sslmode=require connects, plaintext is refused", async () => {
  const { cert, key } = makeCert("one");
  const w = await listenPgWire(host, { port: 0, hostname: "127.0.0.1", tlsCert: cert, tlsKey: key });
  cleanup.push(() => w.stop());
  const c = new pg.Client({ host: "127.0.0.1", port: w.port, database: "tls", user: "app", password: "secret", ssl: { rejectUnauthorized: false } });
  await c.connect();
  expect((await c.query("select 1 + 1 n")).rows[0].n).toBe(2);
  expect((c as any).connection.stream.encrypted).toBe(true);
  await c.end();

  const plain = new pg.Client({ host: "127.0.0.1", port: w.port, database: "tls", user: "app", password: "secret" });
  await expect(plain.connect()).rejects.toThrow(/TLS is required/);

  // Bytes pipelined after an SSLRequest would be read as if they came over TLS.
  const got = await exchange(w.port, Buffer.concat([sslRequest(), startup("tls")]));
  expect(got.toString()).toContain("unencrypted data after SSL request");

  if (Bun.which("psql")) {
    // Async: the server runs in this process.
    const p = Bun.spawn(["psql", `postgres://app:secret@127.0.0.1:${w.port}/tls?sslmode=require`, "-tAc", "select 'ok'"], { stderr: "pipe" });
    expect((await new Response(p.stdout).text()).trim()).toBe("ok");
  }
}, 60_000);

test("ssl=require without a certificate refuses to start", async () => {
  await expect(listenPgWire(host, { port: 0, hostname: "127.0.0.1" })).rejects.toThrow(/BLOBGRES_PGWIRE_TLS_CERT/);
});

test("ssl=prefer allows plaintext and still answers an SSLRequest with TLS", async () => {
  const w = await listenPgWire(host, { port: 0, hostname: "127.0.0.1", ssl: "prefer", ...(hasOpenssl ? makeCert("pref") : {}) });
  cleanup.push(() => w.stop());
  const c = new pg.Client({ host: "127.0.0.1", port: w.port, database: "pref", user: "app", password: "secret" });
  await c.connect();
  expect((await c.query("select 1 n")).rows[0].n).toBe(1);
  await c.end();
}, 60_000);

test.skipIf(!hasOpenssl)("a renewed certificate file is picked up without a restart", () => {
  const a = makeCert("a");
  const b = makeCert("b");
  const cert = join(dir, "live.crt");
  const key = join(dir, "live.key");
  writeFileSync(cert, readFileSync(a.cert));
  writeFileSync(key, readFileSync(a.key));
  const src = tlsSource(cert, key)!;
  const first = src();
  expect(first).not.toBeNull();
  expect(src()).toBe(first);
  writeFileSync(cert, readFileSync(b.cert));
  writeFileSync(key, readFileSync(b.key));
  const later = new Date(Date.now() + 5000);
  utimesSync(cert, later, later);
  utimesSync(key, later, later);
  const second = src();
  expect(second).not.toBe(first);
  // Inline, base64 (as stored in Fly secrets).
  const b64 = (f: string) => "base64:" + readFileSync(f).toString("base64");
  expect(tlsSource(b64(a.cert), b64(a.key))!()).not.toBeNull();
  // A half-written renewal keeps the last good pair.
  writeFileSync(key, "-----BEGIN PRIVATE KEY-----\nbroken\n");
  utimesSync(key, new Date(Date.now() + 9000), new Date(Date.now() + 9000));
  expect(src()).toBe(second);
});

test("startup limits: oversized startup packet, and no startup at all", async () => {
  const w = await listenPgWire(host, { port: 0, hostname: "127.0.0.1", ssl: "off", startupTimeoutMs: 300 });
  cleanup.push(() => w.stop());
  const big = Buffer.alloc(8);
  big.writeUInt32BE(1 << 20, 0);
  big.writeInt32BE(196608, 4);
  expect((await exchange(w.port, big)).toString()).toContain("invalid message length");
  const t0 = Date.now();
  expect((await exchange(w.port, new Uint8Array())).toString()).toContain("timeout waiting for startup");
  expect(Date.now() - t0).toBeLessThan(2500);
});

test("the startup limit doesn't count the time to open the database", async () => {
  const w = await listenPgWire(host, { port: 0, hostname: "127.0.0.1", ssl: "off", startupTimeoutMs: 200 });
  cleanup.push(() => w.stop());
  // A database not opened yet: booting Postgres takes longer than 200ms.
  const c = new pg.Client({ host: "127.0.0.1", port: w.port, database: `fresh${Date.now()}`, user: "app", password: "secret" });
  await c.connect();
  expect((await c.query("select 1 n")).rows[0].n).toBe(1);
  await c.end();
}, 60_000);

test("COPY FROM STDIN over HTTP is refused instead of hanging the process", async () => {
  const t = host.api("copyhttp");
  await t.exec("copyhttp", "create table t(n int); insert into t values (1)");
  const r = await t.exec("copyhttp", "copy t from stdin");
  expect(r.ok).toBe(false);
  expect(!r.ok && r.error.message).toMatch(/COPY FROM STDIN is not supported/);
  const after = await t.query("copyhttp", "select count(*)::int c from t");
  expect(after.ok && (after.result.rows[0] as any).c).toBe(1);
}, 60_000);

test("a connection inside a transaction when its database is fenced frees the session", async () => {
  const w = await listenPgWire(host, { port: 0, hostname: "127.0.0.1", ssl: "off" });
  cleanup.push(() => w.stop());
  const c = new pg.Client({ host: "127.0.0.1", port: w.port, database: "fenced", user: "app", password: "secret" });
  c.on("error", () => {});
  await c.connect();
  await c.query("create table t(n int)");
  await c.query("begin");
  await c.query("insert into t values (1)");
  const engine = (host as any).slot("fenced").unit.engine;
  engine.fencedReason = "test takeover";
  await expect(c.query("select 1")).rejects.toThrow(/fenced/);
  // The lock is free: HTTP answers (with the fenced error) instead of waiting forever.
  const r = await Promise.race([host.api("fenced").query("fenced", "select 1"), Bun.sleep(5000).then(() => "hung")]);
  expect(r).not.toBe("hung");
  expect((r as any).ok).toBe(false);
  engine.fencedReason = undefined;
}, 60_000);

test("Postgres restarting under a connection with prepared statements ends it with 57P01", async () => {
  const w = await listenPgWire(host, { port: 0, hostname: "127.0.0.1", ssl: "off" });
  cleanup.push(() => w.stop());
  const { MemoryStore } = await import("../src/replication/blobstore");
  const h = new TenantHost({ BLOBGRES_TOKEN: "secret", BLOBGRES_AUTO_CREATE: "1", BLOBGRES_TENANT_IDLE_MS: "0", BLOBGRES_REPLICATION_DELAY_MS: "600000" }, { store: new MemoryStore() });
  const hw = await listenPgWire(h, { port: 0, hostname: "127.0.0.1", ssl: "off" });
  cleanup.push(() => h.shutdown());
  cleanup.push(() => hw.stop());
  await h.api("rs").exec("rs", "create table t(n int); insert into t values (1);");
  const named = new pg.Client({ host: "127.0.0.1", port: hw.port, database: "rs", user: "app", password: "secret" });
  const plain = new pg.Client({ host: "127.0.0.1", port: hw.port, database: "rs", user: "app", password: "secret" });
  await named.connect();
  await plain.connect();
  named.on("error", () => {});
  const q = { name: "count_t", text: "select count(*)::int c from t" };
  expect((await named.query(q)).rows[0].c).toBe(1);
  expect((await plain.query("select count(*)::int c from t")).rows[0].c).toBe(1);
  // Eviction closes Postgres (its buffers may hold pages being dropped).
  const ev = await h.api("rs").evict("rs", {});
  expect(ev.ok).toBe(true);
  await expect(named.query(q)).rejects.toMatchObject({ code: "57P01" });
  // A connection with no session state carries on.
  expect((await plain.query("select count(*)::int c from t")).rows[0].c).toBe(1);
  await plain.end();
}, 120_000);

test("pgwire over a WebSocket, through the local proxy", async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", ...hostServe(host) });
  cleanup.push(() => server.stop(true));
  const proxy = await proxyPgWire({ url: `http://127.0.0.1:${server.port}`, port: 0 });
  cleanup.push(() => proxy.stop());
  // HTTP still works on the same port.
  const health = await fetch(`http://127.0.0.1:${server.port}/healthz`);
  expect(health.status).toBe(200);

  const pool = new pg.Pool({ host: "127.0.0.1", port: proxy.port, database: "ws", user: "app", password: "secret", max: 2 });
  await pool.query("create table t(n int)");
  const c = await pool.connect();
  await c.query("begin");
  await c.query("insert into t values (1)");
  await c.query("rollback");
  c.release();
  await pool.query("insert into t values ($1)", [2]);
  expect((await pool.query("select array_agg(n) a from t")).rows[0].a).toEqual([2]);
  // A result far over Bun's 16MB WebSocket backpressure limit, then a pipelined query after it.
  const big = await pool.query("select repeat('x', 1000) s from generate_series(1, 25000)");
  expect(big.rows.length).toBe(25000);
  expect(big.rows[24999].s).toHaveLength(1000);
  expect((await pool.query("select 2 n")).rows[0].n).toBe(2);

  await pool.end();

  const bad = new pg.Client({ host: "127.0.0.1", port: proxy.port, database: "ws", user: "app", password: "nope" });
  await expect(bad.connect()).rejects.toThrow(/password authentication failed/);
}, 60_000);

test("the WebSocket endpoint serves only the database in its URL", async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", ...hostServe(host) });
  cleanup.push(() => server.stop(true));
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/v1/tenants/one/pgwire`);
  ws.binaryType = "arraybuffer";
  const got = await new Promise<string>((resolve) => {
    let text = "";
    ws.onopen = () => ws.send(startup("other"));
    ws.onmessage = (e) => (text += Buffer.from(e.data as ArrayBuffer).toString());
    ws.onclose = () => resolve(text);
  });
  expect(got).toContain(`serves database "one" only`);
});

test("the router checks the password, starts a host, and relays pgwire to it", async () => {
  const spawner = new LocalProcessSpawner({ entry: join(import.meta.dir, "../src/node/main.ts"), env: { BLOBGRES_TOKEN: "secret", BLOBGRES_AUTO_CREATE: "1", BLOBGRES_TENANT_IDLE_MS: "0" } });
  cleanup.push(() => spawner.stopAll());
  const router = new Router({ store: new MemoryStore(), spawner, secret: "secret", autoCreate: true });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 255, ...router.serve() });
  cleanup.push(() => server.stop(true));
  const proxy = await proxyPgWire({ url: `http://127.0.0.1:${server.port}`, port: 0 });
  cleanup.push(() => proxy.stop());
  const opts = { host: "127.0.0.1", port: proxy.port, database: "routed", user: "app" };

  const http = (token: string) =>
    fetch(`http://127.0.0.1:${server.port}/v1/tenants/routed/query`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ sql: "select 1 n" }),
    });
  expect((await http("nope")).status).toBe(401);
  expect(router.stats.spawned).toBe(0);

  const bad = new pg.Client({ ...opts, password: "nope" });
  await expect(bad.connect()).rejects.toThrow(/password authentication failed/);
  expect(router.stats.spawned).toBe(0);

  const c = new pg.Client({ ...opts, password: "secret" });
  await c.connect();
  await c.query("create table t(n int)");
  await c.query("begin");
  await c.query("insert into t values (1), (2)");
  await c.query("commit");
  expect((await c.query("select sum(n)::int s from t")).rows[0].s).toBe(3);
  await c.end();
  expect(router.stats.spawned).toBe(1);

  // The host dies: the next connection goes to a replacement.
  const ref = JSON.parse(new TextDecoder().decode((await router.o.store.get("tenants/routed/OWNER"))!.body));
  spawner.crash(ref);
  await Bun.sleep(200);
  const again = new pg.Client({ ...opts, password: "secret" });
  await again.connect();
  expect((await again.query("select 1 n")).rows[0].n).toBe(1);
  await again.end();
  expect(router.stats.spawned).toBe(2);
  expect((await http("secret")).status).toBe(200);

  // listen streams pass through the router unbuffered; pgwire notifications through the relay.
  const routed = createClient({ url: `http://127.0.0.1:${server.port}`, token: "secret" }).tenant("routed");
  const streamed: string[] = [];
  const sub = await routed.listen("jobs", (n) => streamed.push(n.payload));
  const l = new pg.Client({ ...opts, password: "secret" });
  await l.connect();
  const wired: string[] = [];
  l.on("notification", (n) => wired.push(n.payload!));
  await l.query("LISTEN jobs");
  await routed.query("select pg_notify('jobs', 'routed')");
  for (let i = 0; i < 150 && (!streamed.length || !wired.length); i++) await Bun.sleep(20);
  expect(streamed).toEqual(["routed"]);
  expect(wired).toEqual(["routed"]);
  sub.close();
  await l.end();
}, 120_000);
