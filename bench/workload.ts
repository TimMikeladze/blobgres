/**
 * An app's load on one database: seed a users/posts/comments/docs schema, then run a request mix
 * closed-loop at a few concurrencies and open-loop at the profile's peak rate. See docs/workloads.md.
 *   bun bench/workload.ts <url> <token> [--profile hobby|medium] [--db name] [--keep] [--skip-seed | --finish-seed]
 *     [--seconds 20] [--conc 1,4,16] [--rate 5] [--docs N]
 */
import { createClient, BlobgresError } from "../src/client/index";

const argv = process.argv.slice(2);
const flag = (k: string, d?: string) => {
  const i = argv.indexOf(`--${k}`);
  return i < 0 ? d : argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : "1";
};
const [url = "http://127.0.0.1:8787", token = "dev-token"] = argv.filter((a, i) => !a.startsWith("--") && !argv[i - 1]?.startsWith("--"));

const PROFILES = {
  hobby: { users: 1_000, posts: 10_000, comments: 50_000, docs: 5_000, dim: 384, rate: 5 },
  // On Cloudflare HNSW inserts over 384-d vectors pass 30s per 250 near 24k rows (docs/workloads.md).
  medium: { users: 50_000, posts: 500_000, comments: 2_000_000, docs: 20_000, dim: 384, rate: 50 },
  tiny: { users: 100, posts: 1_000, comments: 5_000, docs: 500, dim: 384, rate: 5 },
};
const profileName = (flag("profile", "hobby") ?? "hobby") as keyof typeof PROFILES;
const p = { ...PROFILES[profileName] };
if (flag("docs")) p.docs = Number(flag("docs"));
const seconds = Number(flag("seconds", "20"));
const concs = (flag("conc", "1,4,16") ?? "").split(",").filter(Boolean).map(Number);
const rate = Number(flag("rate", String(p.rate)));
const db = flag("db", `wl-${profileName}-${Date.now()}`)!;
const t = createClient({ url, token, timeoutMs: 600_000 }).tenant(db);
const log = (o: Record<string, unknown>) => console.log(JSON.stringify(o));

const WORDS = ["postgres", "wasm", "vector", "replica", "object", "storage", "durable", "worker", "index", "query", "bucket", "tenant"];
const word = (g: string) => `(array[${WORDS.map((w) => `'${w}'`).join(",")}])[1 + (${g}) % ${WORDS.length}]`;

/** Runs each statement in its own request, retrying once after a Durable Object reset. */
function steps(name: string, sqls: string[]) {
  return timed(name, async () => {
    for (const sql of sqls) {
      try {
        await t.exec(sql);
      } catch (e: any) {
        if (!/reset|overloaded/i.test(String(e?.message))) throw e;
        log({ seed: name, retry: e.message });
        await t.exec(sql);
      }
    }
  });
}

async function timed<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const t0 = performance.now();
  const r = await fn();
  const s: any = await t.status();
  log({ seed: name, s: +((performance.now() - t0) / 1000).toFixed(1), heapMB: s.wasmHeapBytes >> 20, cacheMB: s.cacheBytes >> 20 });
  return r;
}

/** Insert rows [1, n] in batches with `sql(lo, hi)`. */
async function batches(name: string, n: number, size: number, sql: (lo: number, hi: number) => string) {
  await timed(name, async () => {
    for (let lo = 1; lo <= n; lo += size) await t.exec(sql(lo, Math.min(n, lo + size - 1)));
  });
}

async function seed() {
  await t.exec(`
    create extension if not exists vector;
    create extension if not exists pg_trgm;
    create table users(id serial primary key, name text not null, email text not null unique, created_at timestamptz not null default now());
    create table posts(id serial primary key, user_id int not null, title text not null, body text not null,
      views int not null default 0, created_at timestamptz not null default now());
    create table comments(id serial primary key, post_id int not null, user_id int not null,
      body text not null, created_at timestamptz not null default now());
    create table docs(id serial primary key, emb vector(${p.dim}) not null);
    -- Built before the load: on Cloudflare a request that writes for more than ~30s resets the
    -- Durable Object, and building the graph over existing rows is one long statement.
    create index on docs using hnsw (emb vector_cosine_ops);`);
  await batches("users", p.users, 50_000, (lo, hi) =>
    `insert into users(name, email) select 'user ' || g, 'u' || g || '@example.com' from generate_series(${lo}, ${hi}) g`);
  await batches("posts", p.posts, 50_000, (lo, hi) =>
    `insert into posts(user_id, title, body, created_at)
     select 1 + (g::bigint * 7919) % ${p.users}, ${word("g")} || ' ' || ${word("g / 7")} || ' ' || g, repeat(md5(g::text), 12),
       now() - make_interval(mins => ${p.posts} - g) from generate_series(${lo}, ${hi}) g`);
  await batches("comments", p.comments, 100_000, (lo, hi) =>
    `insert into comments(post_id, user_id, body, created_at)
     select 1 + (g::bigint * 104729) % ${p.posts}, 1 + (g::bigint * 13) % ${p.users}, repeat(md5(g::text), 3),
       now() - make_interval(secs => ${p.comments} - g) from generate_series(${lo}, ${hi}) g`);
  await batches("docs", p.docs, 250, (lo, hi) =>
    `insert into docs(emb) select (select array_agg(random() + d * 0 + g * 0) from generate_series(1, ${p.dim}) d)::vector
     from generate_series(${lo}, ${hi}) g`);
  await finish();
}

/** Constraints, indexes and statistics; `--finish-seed` runs only this, after a load that stopped. */
async function finish() {
  // Foreign keys go on after the load: checking each inserted row locks its parent row, which
  // rewrites a random parent page per row (see README, "Bulk loads"). One statement per request,
  // each safe to re-run: a request that writes past ~30s resets the Durable Object.
  const fk = (name: string, table: string, col: string, ref: string) =>
    `do $$ begin if not exists (select from pg_constraint where conname = '${name}') then
       alter table ${table} add constraint ${name} foreign key (${col}) references ${ref}; end if; end $$`;
  await steps("foreign keys", [
    fk("posts_user_fk", "posts", "user_id", "users"),
    fk("comments_post_fk", "comments", "post_id", "posts"),
    fk("comments_user_fk", "comments", "user_id", "users"),
  ]);
  await steps("btree indexes", [
    `create index if not exists posts_user_created on posts(user_id, created_at desc)`,
    `create index if not exists posts_created on posts(created_at desc)`,
    `create index if not exists comments_post_created on comments(post_id, created_at desc)`,
  ]);
  await steps("trigram index", [`create index if not exists posts_title_trgm on posts using gin (title gin_trgm_ops)`]);
  await steps("analyze + checkpoint", [`analyze`, `checkpoint`]);
}

const rnd = (n: number) => 1 + Math.floor(Math.random() * n);
const vec = () => `[${Array.from({ length: p.dim }, () => Math.random().toFixed(4)).join(",")}]`;
let maxPost = p.posts;

/** A client that remembers the server time (Server-Timing) of its last response. */
function timedClient() {
  const c = { server: NaN, t: null as unknown as ReturnType<ReturnType<typeof createClient>["tenant"]> };
  c.t = createClient({
    url, token, timeoutMs: 120_000,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await fetch(input, init);
      c.server = Number(/dur=([\d.]+)/.exec(res.headers.get("server-timing") ?? "")?.[1] ?? NaN);
      return res;
    }) as typeof fetch,
  }).tenant(db);
  return c;
}

type Tenant = ReturnType<typeof timedClient>["t"];
const OPS: [string, number, (t: Tenant) => Promise<unknown>][] = [
  ["get post", 35, (t) => t.query(`select id, user_id, title, body, views, created_at from posts where id = $1`, [rnd(maxPost)])],
  ["user's posts", 20, (t) => t.query(`select id, title, created_at from posts where user_id = $1 order by created_at desc limit 20`, [rnd(p.users)])],
  ["post with comments", 15, (t) => t.query(
    `select c.id, c.body, c.created_at, u.name from comments c join users u on u.id = c.user_id
     where c.post_id = $1 order by c.created_at desc limit 20`, [rnd(p.posts)])],
  ["feed", 10, (t) => t.query(
    `select p.id, p.title, p.created_at, u.name from posts p join users u on u.id = p.user_id order by p.created_at desc limit 20`)],
  ["add comment", 10, (t) => t.query(`insert into comments(post_id, user_id, body) values ($1, $2, $3)`, [rnd(p.posts), rnd(p.users), "nice post"])],
  ["bump views", 5, (t) => t.query(`update posts set views = views + 1 where id = $1`, [rnd(p.posts)])],
  ["title search", 3, (t) => t.query(`select id, title from posts where title ilike $1 limit 20`, [`%${WORDS[rnd(WORDS.length) - 1].slice(0, 5)}%`])],
  ["similar docs", 2, (t) => t.query(`select id from docs order by emb <=> $1 limit 10`, [vec()])],
];
const total = OPS.reduce((s, o) => s + o[1], 0);
function pick() {
  let r = Math.random() * total;
  for (const o of OPS) if ((r -= o[1]) < 0) return o;
  return OPS[0];
}

type Sample = { op: string; ms: number; server: number; err?: string };
function report(label: string, samples: Sample[], wallMs: number) {
  const q = (xs: number[], f: number) => +xs[Math.min(xs.length - 1, Math.floor(xs.length * f))].toFixed(1);
  const all = samples.filter((s) => !s.err).map((s) => s.ms).sort((a, b) => a - b);
  const srv = samples.filter((s) => !s.err && s.server >= 0).map((s) => s.server).sort((a, b) => a - b);
  const errors = samples.filter((s) => s.err);
  log({
    run: label, requests: samples.length, perSec: +(samples.length / (wallMs / 1000)).toFixed(1), errors: errors.length,
    p50: all.length ? q(all, 0.5) : null, p95: all.length ? q(all, 0.95) : null, p99: all.length ? q(all, 0.99) : null,
    server: srv.length ? { p50: q(srv, 0.5), p95: q(srv, 0.95), p99: q(srv, 0.99) } : null,
    firstError: errors[0]?.err,
  });
  for (const [op] of OPS) {
    const ok = samples.filter((s) => s.op === op && !s.err);
    const xs = ok.map((s) => s.ms).sort((a, b) => a - b);
    const sv = ok.map((s) => s.server).filter((x) => x >= 0).sort((a, b) => a - b);
    if (xs.length) log({ run: label, op, n: xs.length, p50: q(xs, 0.5), p95: q(xs, 0.95), p99: q(xs, 0.99), serverP50: sv.length ? q(sv, 0.5) : null, serverP99: sv.length ? q(sv, 0.99) : null });
  }
}

async function one(samples: Sample[], c = timedClient()) {
  const [op, , fn] = pick();
  const t0 = performance.now();
  c.server = NaN;
  try {
    await fn(c.t);
    samples.push({ op, ms: performance.now() - t0, server: c.server });
  } catch (e) {
    samples.push({ op, ms: performance.now() - t0, server: c.server, err: e instanceof BlobgresError ? `${e.status} ${e.message}` : String(e) });
  }
}

async function closedLoop(conc: number) {
  const samples: Sample[] = [];
  const t0 = performance.now();
  const end = t0 + seconds * 1000;
  await Promise.all(Array.from({ length: conc }, async () => {
    const c = timedClient();
    while (performance.now() < end) await one(samples, c);
  }));
  report(`closed c=${conc}`, samples, performance.now() - t0);
}

/** Requests arrive at `rate`/s whether or not earlier ones finished (latency includes queueing). */
async function openLoop(rate: number) {
  const samples: Sample[] = [];
  const pending: Promise<void>[] = [];
  const t0 = performance.now();
  for (let i = 0; i < rate * seconds; i++) {
    const due = t0 + (i * 1000) / rate;
    const wait = due - performance.now();
    if (wait > 0) await Bun.sleep(wait);
    pending.push(one(samples));
  }
  await Promise.all(pending);
  report(`open ${rate}/s`, samples, performance.now() - t0);
}

async function status(label: string) {
  const s: any = await t.status();
  log({
    status: label, heapMB: s.wasmHeapBytes ? Math.round(s.wasmHeapBytes / 2 ** 20) : null,
    cacheMB: s.cacheBytes ? Math.round(s.cacheBytes / 2 ** 20) : null,
    databaseMB: Math.round(s.databaseBytes / 2 ** 20), storedMB: Math.round(s.storedBytes / 2 ** 20),
    billedRows: s.billedRows, fs: s.fs, replication: { lastError: s.replication?.lastError, deltas: s.replication?.deltas },
  });
}

log({ url, db, profile: profileName, ...p, seconds, concs, rate });
if (argv.includes("--finish-seed")) await timed("total seed", finish);
else if (!argv.includes("--skip-seed")) await timed("total seed", seed);
maxPost = Number((await t.query<{ m: number }>(`select max(id)::int m from posts`)).rows[0].m);
await status("after seed");
for (const c of concs) await closedLoop(c);
if (rate > 0) await openLoop(rate);
await status("after load");
if (!argv.includes("--keep")) await t.destroy();
