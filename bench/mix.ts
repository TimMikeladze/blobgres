/**
 * The app workload from docs/workloads.md: seed a users/posts/comments/docs/sessions schema over the HTTP API,
 * then run the request mix closed-loop or open-loop. Used by bench/workload.ts (CLI) and
 * test/cloudflare-bench.test.ts.
 */
import { createClient, BlobgresError } from "../src/client/index";

export const PROFILES = {
  hobby: { users: 1_000, posts: 10_000, comments: 50_000, docs: 5_000, dim: 384, rate: 5, bm25: true },
  // On Cloudflare HNSW inserts over 384-d vectors pass 30s per 250 near 24k rows (docs/workloads.md).
  // A BM25 index over 500k titles grows the WASM heap past 180MB however it is built, which resets
  // the Durable Object; this profile leaves the index and the "bm25 search" op out.
  medium: { users: 50_000, posts: 500_000, comments: 2_000_000, docs: 20_000, dim: 384, rate: 50, bm25: false },
  tiny: { users: 100, posts: 1_000, comments: 5_000, docs: 500, dim: 384, rate: 5, bm25: true },
};
export type Profile = (typeof PROFILES)[keyof typeof PROFILES];

export type Sample = { op: string; ms: number; server: number; err?: string };
export type Stats = { n: number; p50: number; p95: number; p99: number };
export type Summary = {
  run: string;
  requests: number;
  perSec: number;
  errors: number;
  firstError?: string;
  /** Requests whose response had no Server-Timing header. */
  untimed: number;
  client: Stats | null;
  server: Stats | null;
  ops: Record<string, { client: Stats; server: Stats | null }>;
};

const WORDS = ["postgres", "wasm", "vector", "replica", "object", "storage", "durable", "worker", "index", "query", "bucket", "tenant"];
const word = (g: string) => `(array[${WORDS.map((w) => `'${w}'`).join(",")}])[1 + (${g}) % ${WORDS.length}]`;

function stats(xs: number[]): Stats | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const q = (f: number) => +s[Math.min(s.length - 1, Math.floor(s.length * f))].toFixed(1);
  return { n: s.length, p50: q(0.5), p95: q(0.95), p99: q(0.99) };
}

export function workload(opts: { url: string; token: string; db: string; profile: Profile; log?: (o: Record<string, unknown>) => void }) {
  const { url, token, db, profile: p } = opts;
  const log = opts.log ?? (() => {});
  const t = createClient({ url, token, timeoutMs: 600_000 }).tenant(db);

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
    await t.create();
    await t.exec(`
      create extension if not exists vector;
      create extension if not exists pg_trgm;
      create extension if not exists pgcrypto;
      create extension if not exists pg_uuidv7;
      create extension if not exists pg_textsearch;
      create extension if not exists pg_ivm;
      create extension if not exists pg_stat_statements;
      create table users(id serial primary key, name text not null, email text not null unique, created_at timestamptz not null default now());
      create table posts(id serial primary key, user_id int not null, title text not null, body text not null,
        views int not null default 0, created_at timestamptz not null default now());
      create table comments(id serial primary key, post_id int not null, user_id int not null,
        body text not null, created_at timestamptz not null default now());
      create table docs(id serial primary key, emb vector(${p.dim}) not null);
      create table sessions(id uuid primary key default uuid_generate_v7(), user_id int not null,
        token_hash bytea not null unique, created_at timestamptz not null default now());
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
    // One session per user; the client knows user g's token as 't' || g.
    await batches("sessions", p.users, 50_000, (lo, hi) =>
      `insert into sessions(user_id, token_hash) select g, digest('t' || g, 'sha256') from generate_series(${lo}, ${hi}) g`);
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
    if (p.bm25) await steps("bm25 index", [`create index if not exists posts_title_bm25 on posts using bm25 (title) with (text_config = 'english')`]);
    // pg_ivm keeps post_stats current inside every comment insert, so "add comment" pays for it.
    await steps("comment counts view", [
      `select pgivm.create_immv('post_stats', 'select post_id, count(*) comments from comments group by post_id')
       where not exists (select from pg_class where relname = 'post_stats')`,
    ]);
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
  const ALL_OPS: [string, number, (t: Tenant) => Promise<unknown>][] = [
    ["get post", 30, (t) => t.query(`select id, user_id, title, body, views, created_at from posts where id = $1`, [rnd(maxPost)])],
    ["user's posts", 18, (t) => t.query(`select id, title, created_at from posts where user_id = $1 order by created_at desc limit 20`, [rnd(p.users)])],
    ["post with comments", 14, (t) => t.query(
      `select c.id, c.body, c.created_at, u.name from comments c join users u on u.id = c.user_id
       where c.post_id = $1 order by c.created_at desc limit 20`, [rnd(p.posts)])],
    ["feed", 9, (t) => t.query(
      `select p.id, p.title, p.created_at, u.name from posts p join users u on u.id = p.user_id order by p.created_at desc limit 20`)],
    ["add comment", 9, (t) => t.query(`insert into comments(post_id, user_id, body) values ($1, $2, $3)`, [rnd(p.posts), rnd(p.users), "nice post"])],
    ["check session", 5, (t) => t.query(
      `select s.user_id, u.name from sessions s join users u on u.id = s.user_id where s.token_hash = digest($1, 'sha256')`, [`t${rnd(p.users)}`])],
    ["bump views", 5, (t) => t.query(`update posts set views = views + 1 where id = $1`, [rnd(p.posts)])],
    ["title search", 3, (t) => t.query(`select id, title from posts where title ilike $1 limit 20`, [`%${WORDS[rnd(WORDS.length) - 1].slice(0, 5)}%`])],
    ["bm25 search", 2, (t) => t.query(`select id, title from posts order by title <@> to_bm25query($1, 'posts_title_bm25') limit 10`, [`${WORDS[rnd(WORDS.length) - 1]} ${WORDS[rnd(WORDS.length) - 1]}`])],
    ["comment count", 2, (t) => t.query(`select comments from post_stats where post_id = $1`, [rnd(p.posts)])],
    ["similar docs", 2, (t) => t.query(`select id from docs order by emb <=> $1 limit 10`, [vec()])],
    ["new session", 1, (t) => t.query(
      `insert into sessions(user_id, token_hash) values ($1, digest(encode(gen_random_bytes(16), 'hex'), 'sha256')) returning id`, [rnd(p.users)])],
  ];
  const OPS = ALL_OPS.filter(([op]) => p.bm25 || op !== "bm25 search");
  const total = OPS.reduce((s, o) => s + o[1], 0);
  function pick() {
    let r = Math.random() * total;
    for (const o of OPS) if ((r -= o[1]) < 0) return o;
    return OPS[0];
  }

  function summarize(run: string, samples: Sample[], wallMs: number): Summary {
    const ok = samples.filter((s) => !s.err);
    const errors = samples.filter((s) => s.err);
    const ops: Summary["ops"] = {};
    for (const [op] of OPS) {
      const mine = ok.filter((s) => s.op === op);
      const client = stats(mine.map((s) => s.ms));
      if (client) ops[op] = { client, server: stats(mine.map((s) => s.server).filter((x) => x >= 0)) };
    }
    const summary: Summary = {
      run, requests: samples.length, perSec: +(samples.length / (wallMs / 1000)).toFixed(1), errors: errors.length,
      firstError: errors[0]?.err, untimed: ok.filter((s) => !(s.server >= 0)).length,
      client: stats(ok.map((s) => s.ms)), server: stats(ok.map((s) => s.server).filter((x) => x >= 0)), ops,
    };
    const { ops: _, ...head } = summary;
    log(head);
    for (const [op, o] of Object.entries(ops)) log({ run, op, ...o.client, serverP50: o.server?.p50 ?? null, serverP99: o.server?.p99 ?? null });
    return summary;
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

  async function closedLoop(conc: number, seconds: number) {
    const samples: Sample[] = [];
    const t0 = performance.now();
    const end = t0 + seconds * 1000;
    await Promise.all(Array.from({ length: conc }, async () => {
      const c = timedClient();
      while (performance.now() < end) await one(samples, c);
    }));
    return summarize(`closed c=${conc}`, samples, performance.now() - t0);
  }

  /** Requests arrive at `rate`/s whether or not earlier ones finished (latency includes queueing). */
  async function openLoop(rate: number, seconds: number) {
    const samples: Sample[] = [];
    const pending: Promise<void>[] = [];
    const t0 = performance.now();
    for (let i = 0; i < rate * seconds; i++) {
      const wait = t0 + (i * 1000) / rate - performance.now();
      if (wait > 0) await Bun.sleep(wait);
      pending.push(one(samples));
    }
    await Promise.all(pending);
    return summarize(`open ${rate}/s`, samples, performance.now() - t0);
  }

  async function status(label: string) {
    const s: any = await t.status();
    const out = {
      status: label, heapMB: s.wasmHeapBytes ? Math.round(s.wasmHeapBytes / 2 ** 20) : null,
      cacheMB: s.cacheBytes ? Math.round(s.cacheBytes / 2 ** 20) : null,
      databaseMB: Math.round(s.databaseBytes / 2 ** 20), storedMB: Math.round(s.storedBytes / 2 ** 20),
      billedRows: s.billedRows, fs: s.fs, replication: { lastError: s.replication?.lastError, deltas: s.replication?.deltas },
    };
    log(out);
    return out;
  }

  /** The statements that took the most time inside Postgres, from pg_stat_statements. */
  async function statements(limit = 8) {
    const { rows } = await t.query<Record<string, unknown>>(
      `select calls::int, round(total_exec_time::numeric, 1)::float8 total_ms, round(mean_exec_time::numeric, 2)::float8 mean_ms,
         left(regexp_replace(query, '\\s+', ' ', 'g'), 90) query
       from pg_stat_statements where query not like '%pg_stat_statements%' order by total_exec_time desc limit $1`, [limit]);
    for (const r of rows) log({ statement: r.query, calls: r.calls, totalMs: r.total_ms, meanMs: r.mean_ms });
    return rows;
  }

  /** Reads the highest post id, so "get post" also reaches rows added after the seed. */
  async function ready() {
    maxPost = Number((await t.query<{ m: number }>(`select max(id)::int m from posts`)).rows[0].m);
  }

  return { tenant: t, seed: () => timed("total seed", seed), finish: () => timed("total seed", finish), ready, closedLoop, openLoop, status, statements };
}
