import { test, expect } from "bun:test";
import { pgTable, serial, text, integer, boolean, timestamp, jsonb, bigint, vector, index } from "drizzle-orm/pg-core";
import { eq, sql, desc, cosineDistance } from "drizzle-orm";
import { createClient, BlobgresError } from "../src/client/index";
import { drizzleTenant } from "../src/client/drizzle";

// Requires `wrangler dev` of example/ on :8787 (BLOBGRES_TOKEN=dev-token). Skipped otherwise.
const url = process.env.BLOBGRES_URL ?? "http://127.0.0.1:8787";
const up = await fetch(`${url}/healthz`).then((r) => r.ok, () => false);
const client = createClient({ url, token: "dev-token" });

const users = pgTable("users", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  age: integer("age"),
  active: boolean("active").default(true),
  meta: jsonb("meta").$type<{ tags: string[] }>(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  big: bigint("big", { mode: "number" }),
});

test.skipIf(!up)("drizzle over HTTP, per tenant, with migrations-style batches", async () => {
  const tenantId = `drz-${Date.now()}`;
  const t = client.tenant(tenantId);
  await t.create();
  await t.transaction([
    { sql: `create table users(id serial primary key, name text not null, age int, active boolean default true, meta jsonb, created_at timestamptz not null default now(), big bigint)` },
    { sql: `create index on users(name)` },
  ]);
  const db = drizzleTenant(t, { schema: { users } });
  const inserted = await db.insert(users).values([
    { name: "ada", age: 36, meta: { tags: ["math"] }, big: 9007199254740991 },
    { name: "linus", age: 54, active: false, meta: { tags: ["kernel"] } },
  ]).returning();
  expect(inserted.length).toBe(2);
  expect(inserted[0].createdAt).toBeInstanceOf(Date);
  const rows = await db.select().from(users).where(eq(users.active, true));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ name: "ada", age: 36, active: true, meta: { tags: ["math"] }, big: 9007199254740991 });
  await db.update(users).set({ age: sql`${users.age} + 1` }).where(eq(users.name, "linus"));
  const [l] = await db.select({ age: users.age }).from(users).where(eq(users.name, "linus"));
  expect(l.age).toBe(55);
  const agg = await db.select({ n: sql<number>`count(*)::int` }).from(users);
  expect(agg[0].n).toBe(2);
  const ex = await db.execute(sql`select name from users order by id desc limit 1`);
  expect((ex as any).rows?.[0]?.name ?? (ex as any)[0]?.name).toBe("linus");
  // atomic batch: second statement fails -> nothing applied
  await expect(t.transaction([{ sql: `insert into users(name) values ('x')` }, { sql: `insert into nope values (1)` }])).rejects.toBeInstanceOf(BlobgresError);
  expect((await t.query<{ c: number }>(`select count(*)::int c from users`)).rows[0].c).toBe(2);
  // SQL errors come back structured
  try { await t.query(`select * from users where`); } catch (e: any) { expect(e.code).toBe("42601"); expect(e.status).toBe(400); }
}, 120_000);

const docs = pgTable("docs", {
  id: integer("id").primaryKey(),
  body: text("body").notNull(),
  emb: vector("emb", { dimensions: 3 }),
}, (t) => [index("docs_emb").using("hnsw", t.emb.op("vector_cosine_ops"))]);

test.skipIf(!up)("pgvector through drizzle and raw params", async () => {
  const t = client.tenant(`vec-${Date.now()}`);
  await t.create();
  await t.exec(`create extension if not exists vector; create table docs(id int primary key, body text not null, emb vector(3)); create index docs_emb on docs using hnsw (emb vector_cosine_ops);`);
  const db = drizzleTenant(t, { schema: { docs } });
  await db.insert(docs).values([
    { id: 1, body: "x axis", emb: [1, 0, 0] },
    { id: 2, body: "y axis", emb: [0, 1, 0] },
  ]);
  // A plain JS array binds to a vector parameter without drizzle too.
  await t.query(`insert into docs values ($1, $2, $3)`, [3, "mostly x", [0.9, 0.1, 0]]);
  // Float32Array goes over JSON as a plain array.
  await t.query(`insert into docs values ($1, $2, $3)`, [4, "z axis", new Float32Array([0, 0, 1])]);
  const q = [1, 0.05, 0];
  const near = await db.select({ id: docs.id, emb: docs.emb, d: cosineDistance(docs.emb, q) }).from(docs).orderBy(cosineDistance(docs.emb, q)).limit(2);
  expect(near.map((r) => r.id)).toEqual([1, 3]);
  expect(near[0].emb).toEqual([1, 0, 0]);
}, 120_000);

test.skipIf(!up)("tenants are isolated and run concurrently", async () => {
  const ids = Array.from({ length: 6 }, (_, i) => `iso-${Date.now()}-${i}`);
  await Promise.all(ids.map(async (id, i) => {
    const t = client.tenant(id);
    await t.create();
    await t.exec(`create table k(v int); insert into k select generate_series(1, ${(i + 1) * 100});`);
  }));
  const counts = await Promise.all(ids.map(async (id) => (await client.tenant(id).query<{ c: number }>(`select count(*)::int c from k`)).rows[0].c));
  expect(counts).toEqual([100, 200, 300, 400, 500, 600]);
}, 300_000);

test.skipIf(!up)("auth and validation", async () => {
  const bad = createClient({ url, token: "nope" }).tenant("x");
  await expect(bad.query("select 1")).rejects.toMatchObject({ status: 401 });
  await expect(client.tenant("../etc").query("select 1")).rejects.toMatchObject({ status: 400 });
});

import { migrateTenant } from "../src/client/drizzle";
const posts = pgTable("posts", { id: serial("id").primaryKey(), title: text("title").notNull(), publishedAt: timestamp("published_at", { withTimezone: true }), views: integer("views").notNull().default(0) });

test.skipIf(!up)("drizzle-kit migrations apply per tenant, idempotently", async () => {
  const t = client.tenant(`mig-${Date.now()}`);
  await t.create();
  const db = drizzleTenant(t, { schema: { posts } });
  await migrateTenant(db, t, { migrationsFolder: new URL("./fixtures/drizzle", import.meta.url).pathname });
  await migrateTenant(db, t, { migrationsFolder: new URL("./fixtures/drizzle", import.meta.url).pathname }); // no-op
  await db.insert(posts).values({ title: "hello", publishedAt: new Date("2026-01-02T03:04:05Z") });
  const [p] = await db.select().from(posts);
  expect(p).toMatchObject({ title: "hello", views: 0 });
  expect(p.publishedAt?.toISOString()).toBe("2026-01-02T03:04:05.000Z");
}, 120_000);

test.skipIf(!up)("destroy removes the tenant everywhere", async () => {
  const id = `del-${Date.now()}`;
  const t = client.tenant(id);
  await t.create();
  await t.exec(`create table x(v int); insert into x values (42);`);
  await t.replicate();
  const wrong = await fetch(`${url}/v1/tenants/${id}/destroy`, { method: "POST", headers: { authorization: "Bearer dev-token" }, body: JSON.stringify({ confirm: "wrong" }) });
  expect(wrong.status).toBe(400);
  expect((await t.query<{ v: number }>(`select v from x`)).rows[0].v).toBe(42); // still there
  const r = await t.destroy();
  expect(r.destroyed).toBe(id);
  expect(r.objectsDeleted).toBeGreaterThan(0);
  // a fresh database comes up empty (nothing restored from the bucket)
  await expect(t.query(`select * from x`)).rejects.toMatchObject({ code: "3D000" });
  await t.create();
  await expect(t.query(`select * from x`)).rejects.toMatchObject({ code: "42P01" });
}, 120_000);

test.skipIf(!up)("fork over HTTP: isolation, point-in-time, destroy guards, detach", async () => {
  const id = `fk-${Date.now()}`;
  const main = client.tenant(id);
  await main.create();
  await main.exec(`create table t(id int primary key, v text); insert into t values (1,'a');`);
  await main.replicate();
  await main.exec(`insert into t values (2,'b');`);
  // fork the current state (includes the unreplicated write)
  const dev = await main.fork(`${id}-dev`);
  expect((await dev.query<{ v: string }>(`select string_agg(v, ',' order by id) v from t`)).rows[0].v).toBe("a,b");
  await dev.exec(`insert into t values (3,'dev')`);
  expect((await main.query<{ c: number }>(`select count(*)::int c from t`)).rows[0].c).toBe(2);
  // point in time: first version had only 'a'
  const h = await main.history();
  expect(h.forks).toEqual([`${id}-dev`]);
  const old = await main.fork(`${id}-old`, { at: h.versions[0].hi });
  expect((await old.query<{ v: string }>(`select string_agg(v, ',' order by id) v from t`)).rows[0].v).toBe("a");
  // fork target must be new; bad version rejected
  await expect(main.fork(`${id}-dev`)).rejects.toMatchObject({ status: 409 });
  await expect(main.fork(`${id}-x`, { at: 987654321 })).rejects.toMatchObject({ status: 400 });
  // parent with live forks can't be destroyed
  await expect(main.destroy()).rejects.toMatchObject({ status: 409 });
  // destroying one fork releases its pin; detaching the other releases its pin
  await old.destroy();
  await dev.detach();
  expect((await main.history()).forks).toEqual([]);
  await main.destroy();
  // the detached fork is fully independent
  expect((await dev.query<{ v: string }>(`select string_agg(v, ',' order by id) v from t`)).rows[0].v).toBe("a,b,dev");
  await dev.destroy();
}, 300_000);

import { tenantToken } from "../src/client/index";

test.skipIf(!up)("tenant tokens are limited to one tenant and to data routes", async () => {
  const id = `tok-${Date.now()}`;
  await client.tenant(id).create();
  await client.tenant(id).exec(`create table k(v int); insert into k values (7);`);
  const scoped = createClient({ url, token: await tenantToken("dev-token", id) });
  expect((await scoped.tenant(id).query<{ v: number }>(`select v from k`)).rows[0].v).toBe(7);
  await expect(scoped.tenant(`${id}-other`).query(`select 1`)).rejects.toMatchObject({ status: 401 });
  await expect(scoped.tenant(id).fork(`${id}-f`)).rejects.toMatchObject({ status: 403 });
  await expect(scoped.tenant(id).destroy()).rejects.toMatchObject({ status: 403 });
  expect((await scoped.tenant(id).history()).forks).toEqual([]);
  await client.tenant(id).destroy();
}, 120_000);

test.skipIf(!up)("tiering in workerd: evict to R2, fault back in, lazy fork and detach", async () => {
  const id = `tier-${Date.now()}`;
  const t = client.tenant(id);
  await t.create();
  await t.exec(`create table t(id int primary key, v text);
    insert into t select g, md5(g::text) || repeat(md5((g*3)::text), 5) from generate_series(1, 60000) g;
    create index on t(v);`);
  const sum = `select count(*)::int c, md5(string_agg(id::text || v, ',' order by id)) s from t`;
  const want = (await t.query(sum)).rows[0];
  const ev = await t.evict();
  expect(ev.chunks).toBeGreaterThan(50);
  let st = await t.status();
  expect(st.booted).toBe(false); // eviction shut Postgres down
  expect(st.tiering!.remoteChunks).toBeGreaterThan(50);
  // Point lookup: faults in a little. Full scan: converges, same answer.
  expect((await t.query(`select id from t where id = 4242`)).rows[0]).toEqual({ id: 4242 });
  st = await t.status();
  expect(st.tiering!.remoteChunks).toBeGreaterThan(20);
  expect((await t.query(sum)).rows[0]).toEqual(want);
  st = await t.status();
  expect(st.tiering!.fetch.requests).toBeGreaterThan(0);
  // Writes after eviction, replicated.
  await t.exec(`update t set v = 'x' where id % 1000 = 0`);
  const want2 = (await t.query(sum)).rows[0];
  await t.replicate();

  // Lazy fork: the child boots from indexes and pulls data on demand.
  const child = await t.fork(`${id}-c`);
  expect((await child.query(sum)).rows[0]).toEqual(want2);
  const cs = await child.status();
  expect(cs.tiering!.fetch.chunks).toBeGreaterThan(0);
  await child.exec(`insert into t values (9999999, 'child')`);
  await expect(t.destroy()).rejects.toThrow(/forks still read/);
  await child.detach();
  await t.destroy();
  expect((await child.query(`select count(*)::int c from t`)).rows[0].c).toBe(60001);
  // A cold restart of the detached child, with the parent gone: wipe its object and restore.
  await child.resetFromRemote();
  expect((await child.query(`select v from t where id = 9999999`)).rows[0].v).toBe("child");
  await child.destroy();
}, 600_000);

test.skipIf(!up)("psql-style pgwire through the Worker's WebSocket and pgwire-proxy", async () => {
  const pg = (await import("pg")).default;
  const { proxyPgWire } = await import("../src/node/pgwire-proxy");
  const proxy = await proxyPgWire({ url, port: 0 });
  const db = `wire-${Date.now()}`;
  await client.tenant(db).create();
  const opts = { host: "127.0.0.1", port: proxy.port, database: db, user: "app" };
  try {
    const bad = new pg.Client({ ...opts, password: "nope" });
    await expect(bad.connect()).rejects.toThrow(/password authentication failed/);

    const pool = new pg.Pool({ ...opts, password: "dev-token", max: 2 });
    await pool.query("create table t(n int)");
    const c = await pool.connect();
    await c.query("begin");
    await c.query("insert into t values (1)");
    // HTTP waits while the connection's transaction is open.
    let done = false;
    const http = client.tenant(db).query<{ c: number }>("select count(*)::int c from t").then((r) => ((done = true), r));
    await Bun.sleep(300);
    expect(done).toBe(false);
    await c.query("commit");
    expect((await http).rows[0].c).toBe(1);
    c.release();
    // Several 1MB WebSocket frames.
    const big = await pool.query("select repeat('x', 1000) s from generate_series(1, 5000)");
    expect(big.rows.length).toBe(5000);
    // A connection closed mid-transaction is rolled back.
    const d = await pool.connect();
    await d.query("begin");
    await d.query("insert into t values (2)");
    d.release(true);
    expect((await client.tenant(db).query<{ c: number }>("select count(*)::int c from t")).rows[0].c).toBe(1);
    await pool.end();
  } finally {
    proxy.stop();
  }
}, 120_000);

test.skipIf(!up)("Worker SQL boundaries and keyed batch retries", async () => {
  const t = client.tenant(`receipts-${Date.now()}`);
  await t.create();
  await t.exec("create table t(n int)");
  await expect(t.exec("begin")).rejects.toMatchObject({ status: 400 });
  const batch = [{ sql: "insert into t values(1) returning random() as original" }];
  await expect(t.transaction([...batch, { sql: "/* end */ COMMIT" }])).rejects.toMatchObject({ status: 400 });
  const opts = { idempotencyKey: "request" };
  const reply = await t.transaction(batch, opts);
  expect(await t.transaction(batch, opts)).toEqual(reply);
  await expect(t.transaction([{ sql: "select 1" }], opts)).rejects.toMatchObject({ status: 409 });
  expect((await t.query("select n from t")).rows).toEqual([{ n: 1 }]);
}, 60_000);

test.skipIf(!up)("LISTEN/NOTIFY and live queries through the Worker and Durable Object", async () => {
  const pg = (await import("pg")).default;
  const { proxyPgWire } = await import("../src/node/pgwire-proxy");
  const proxy = await proxyPgWire({ url, port: 0 });
  const db = `rt-${Date.now()}`;
  const t = client.tenant(db);
  await t.create();
  const c = new pg.Client({ host: "127.0.0.1", port: proxy.port, database: db, user: "app", password: "dev-token" });
  try {
    await t.exec("create table todos(id serial primary key, title text)");
    const streamed: string[] = [];
    const sub = await t.listen("jobs", (n) => streamed.push(n.payload));
    await c.connect();
    const wired: string[] = [];
    c.on("notification", (n) => wired.push(n.payload!));
    await c.query("LISTEN jobs");
    const counts: number[] = [];
    const live = await t.live<{ n: number }>("select count(*)::int n from todos", [], (r) => counts.push(r.rows[0].n));
    expect((await t.status()).subscriptions).toBe(3);
    await t.query("insert into todos(title) values ('a')");
    await c.query("NOTIFY jobs, 'from pgwire'");
    await t.query("select pg_notify('jobs', 'from http')");
    for (let i = 0; i < 200 && (streamed.length < 2 || wired.length < 2 || counts.length < 2); i++) await Bun.sleep(25);
    expect(streamed).toEqual(["from pgwire", "from http"]);
    expect(wired).toEqual(["from pgwire", "from http"]);
    expect(counts).toEqual([0, 1]);
    // The Durable Object notices closed streams when a ping write fails (every 10s): within ~20s.
    sub.close();
    live.close();
    let left = -1;
    for (let i = 0; i < 60 && left !== 1; i++) (left = (await t.status()).subscriptions), await Bun.sleep(500);
    expect(left).toBe(1);
  } finally {
    await c.end().catch(() => {});
    proxy.stop();
  }
}, 120_000);

test.skipIf(!up)("the Worker: unknown names, forks onto existing databases, NaN, CORS and pgwire settings", async () => {
  const id = `safe-${Date.now()}`;
  const [t, target] = [client.tenant(id), client.tenant(`${id}-target`)];
  await expect(t.query("select 1")).rejects.toMatchObject({ status: 404, code: "3D000", missing: true });
  await expect(t.status()).rejects.toMatchObject({ status: 404 });
  expect(await t.create()).toEqual({ tenant: id, created: true });
  expect(await t.create()).toEqual({ tenant: id, created: false });
  await target.create();
  await target.exec("create table t(v text); insert into t values ('precious')");
  await t.exec("create table t(v text); insert into t values ('parent')");
  await expect(t.fork(target.tenant)).rejects.toMatchObject({ status: 409 });
  expect((await target.query("select v from t")).rows).toEqual([{ v: "precious" }]);
  const seen: string[] = [];
  const live = await target.live<{ v: string }>("select v from t", [], (r) => void seen.push(r.rows[0].v));
  await target.replicate();
  await target.exec("update t set v = 'changed'");
  await target.resetFromRemote();
  for (let i = 0; i < 100 && seen.length < 3; i++) await Bun.sleep(20);
  live.close();
  expect(seen.at(-1)).toBe("precious");
  expect((await t.query("select 'NaN'::float8 a, $1::float8 b, $2::bytea = '\\x01ff' c", [Infinity, new Uint8Array([1, 255])])).rows).toEqual([{ a: NaN, b: Infinity, c: true }]);
  const pre = await fetch(`${url}/v1/tenants/${id}/query`, { method: "OPTIONS", headers: { origin: "https://app.example", "access-control-request-method": "POST" } });
  expect([pre.status, pre.headers.get("access-control-allow-origin")]).toEqual([204, "*"]);

  const pg = (await import("pg")).default;
  const { proxyPgWire } = await import("../src/node/pgwire-proxy");
  const proxy = await proxyPgWire({ url, port: 0 });
  try {
    const c = new pg.Client({ host: "127.0.0.1", port: proxy.port, database: id, user: "app", password: "dev-token", options: "-c search_path=pg_catalog" });
    c.on("error", () => {});
    await c.connect();
    expect((await c.query("show search_path")).rows).toEqual([{ search_path: "pg_catalog" }]);
    await c.query("begin");
    expect((await t.status()).booted).toBe(true);
    const ended = new Promise((r) => c.once("end", () => r(null)));
    await t.destroy();
    await ended;
    const again = new pg.Client({ host: "127.0.0.1", port: proxy.port, database: id, user: "app", password: "dev-token" });
    again.on("error", () => {});
    await expect(again.connect()).rejects.toMatchObject({ code: "3D000" });
  } finally {
    proxy.stop();
  }
  await target.destroy();
});

test.skipIf(!up)("the Worker: timeouts and cancel requests end a running query, and others are answered meanwhile", async () => {
  const pg = (await import("pg")).default;
  const { proxyPgWire } = await import("../src/node/pgwire-proxy");
  const id = `limits-${Date.now()}`;
  const db = client.tenant(id);
  await db.create();
  await db.exec("create table t(a int primary key, b text); insert into t select g, md5(g::text) from generate_series(1, 20000) g");
  const slow = "select count(*) from generate_series(1, 2000000000)";
  const proxy = await proxyPgWire({ url, port: 0 });
  const connect = async (o: object = {}) => {
    const c = new pg.Client({ host: "127.0.0.1", port: proxy.port, database: id, user: "app", password: "dev-token", ...o });
    c.on("error", () => {});
    await c.connect();
    return c as any;
  };
  const timed = async (p: Promise<unknown>) => {
    const t = performance.now();
    const e: any = await p.then(() => null, (e) => e);
    return { e, ms: performance.now() - t };
  };
  try {
    const c = await connect({ statement_timeout: 300 });
    // Also deep inside PL/pgSQL's exception blocks (setjmp).
    for (const q of [slow, "select pg_sleep(20)", "do $$ begin loop begin perform 1/0; exception when others then null; end; end loop; end $$"]) {
      const r = await timed(c.query(q));
      expect(r.e).toMatchObject({ code: "57014", message: "canceling statement due to statement timeout" });
      expect(r.ms).toBeGreaterThan(200);
      expect(r.ms).toBeLessThan(3000);
    }
    expect((await c.query("select count(*)::int n from t")).rows).toEqual([{ n: 20000 }]);
    const r = await timed(db.transaction([{ sql: "set local statement_timeout = 300" }, { sql: slow }]));
    expect(r.e).toMatchObject({ status: 400, code: "57014" });

    const [a, b] = [await connect(), await connect()];
    const running = timed(a.query(slow));
    await Bun.sleep(300);
    expect((await timed(db.status())).ms).toBeLessThan(1000);
    const cancel = async (pid: number, key: number) => {
      const s = await Bun.connect({ hostname: "127.0.0.1", port: proxy.port, socket: { data() {} } });
      const m = Buffer.alloc(16);
      m.writeInt32BE(16, 0);
      m.writeInt32BE(80877102, 4);
      m.writeInt32BE(pid, 8);
      m.writeInt32BE(key, 12);
      s.write(m);
    };
    await cancel(b.processID, b.secretKey); // runs nothing
    await cancel(a.processID, a.secretKey);
    const done = await running;
    expect(done.e).toMatchObject({ code: "57014", message: "canceling statement due to user request" });
    expect(done.ms).toBeLessThan(5000);
    expect((await a.query("select 1 a")).rows).toEqual([{ a: 1 }]);
    expect((await b.query("select 1 a")).rows).toEqual([{ a: 1 }]);
    await Promise.all([a.end(), b.end(), c.end()]);

    // Backups taken in the middle of statements restore to a consistent database.
    let writing = true;
    const writes = (async () => {
      for (let i = 0; i < 6; i++) await db.exec("update t set b = md5(b || a), a = a + 100000 * (case when a > 100000 then -1 else 1 end)");
      writing = false;
    })();
    for (let i = 0; writing; i++) await db.replicate({ base: i % 3 === 0 });
    await writes;
    const want = (await db.query("select md5(string_agg(a || b, ',' order by a)) h from t")).rows;
    await db.replicate();
    await db.resetFromRemote();
    expect((await db.query("select md5(string_agg(a || b, ',' order by a)) h from t")).rows).toEqual(want);
    expect((await db.query("select count(*)::int n from t where a between 1 and 300000")).rows).toEqual([{ n: 20000 }]);
  } finally {
    proxy.stop();
  }
  await db.destroy();
}, 120_000);
