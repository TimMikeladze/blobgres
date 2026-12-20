import { test, expect, afterAll } from "bun:test";
import { PROFILES, workload, type Summary } from "../bench/mix";

// The docs/workloads.md request mix against the Worker. `bun run verify` points BLOBGRES_URL at local
// workerd; set BLOBGRES_BENCH_URL and BLOBGRES_BENCH_TOKEN to run it against a deployed Worker.
// Local workerd doesn't enforce the 128MB or 30s limits, so its numbers only catch regressions.
const url = process.env.BLOBGRES_BENCH_URL ?? process.env.BLOBGRES_URL ?? "http://127.0.0.1:8787";
const token = process.env.BLOBGRES_BENCH_TOKEN ?? "dev-token";
const seconds = Number(process.env.BLOBGRES_BENCH_SECONDS ?? 3);
const name = (process.env.BLOBGRES_BENCH_PROFILE ?? "tiny") as keyof typeof PROFILES;
const profile = { ...PROFILES[name], docs: Number(process.env.BLOBGRES_BENCH_DOCS ?? (name === "tiny" ? 100 : PROFILES[name].docs)) };
const up = await fetch(`${url}/healthz`).then((r) => r.ok, () => false);

const lines: Record<string, unknown>[] = [];
const log = (o: Record<string, unknown>) => {
  lines.push(o);
  if (process.env.BLOBGRES_BENCH_VERBOSE) console.log(JSON.stringify(o));
};
const w = workload({ url, token, db: `bench-${name}-${Date.now()}`, profile, log });
const runs: Summary[] = [];

afterAll(async () => {
  if (!up) return;
  await w.tenant.destroy().catch(() => {});
  console.log(JSON.stringify({ url, profile: name, seconds, runs: runs.map(({ ops, ...r }) => r) }));
  if (process.env.BLOBGRES_BENCH_OUT) await Bun.write(process.env.BLOBGRES_BENCH_OUT, JSON.stringify({ url, profile: name, ...profile, seconds, lines }, null, 2));
});

function sane(r: Summary) {
  expect(r.firstError).toBeUndefined();
  expect(r.errors).toBe(0);
  // Every response passed through routeRequest, which sets Server-Timing.
  expect(r.untimed).toBe(0);
  expect(r.server!.p50).toBeLessThanOrEqual(r.client!.p50);
  runs.push(r);
}

test.skipIf(!up)("seeds the workload schema through the Worker", async () => {
  await w.seed();
  await w.ready();
  const { rows } = await w.tenant.query<{ users: number; posts: number; comments: number; docs: number; sessions: number; counted: number }>(
    `select (select count(*)::int from users) users, (select count(*)::int from posts) posts,
            (select count(*)::int from comments) comments, (select count(*)::int from docs) docs,
            (select count(*)::int from sessions) sessions, (select sum(comments)::int from post_stats) counted`);
  expect(rows[0]).toEqual({
    users: profile.users, posts: profile.posts, comments: profile.comments, docs: profile.docs,
    sessions: profile.users, counted: profile.comments,
  });
}, 600_000);

test.skipIf(!up)("closed loop at concurrency 1 and 8 without errors", async () => {
  const one = await w.closedLoop(1, seconds);
  sane(one);
  expect(one.requests).toBeGreaterThanOrEqual(5);
  const eight = await w.closedLoop(8, seconds);
  sane(eight);
  // Requests queue on one Durable Object, but eight clients still finish more than one.
  expect(eight.requests).toBeGreaterThan(one.requests);
}, 120_000 + seconds * 2_000);

test.skipIf(!up)("open loop at the profile rate keeps up", async () => {
  const r = await w.openLoop(profile.rate * 2, seconds);
  sane(r);
  expect(r.requests).toBe(profile.rate * 2 * seconds);
  // Arrivals are paced, so a database that keeps up finishes close to the offered rate.
  expect(r.perSec).toBeGreaterThan(profile.rate);
  // About one request in eleven adds a comment; the closed loops sent hundreds.
  // post_stats (pg_ivm) was maintained by every concurrent insert: it still matches a full count.
  const { rows } = await w.tenant.query<{ c: number; counted: number; drift: number }>(
    `select (select count(*)::int from comments) c, (select sum(comments)::int from post_stats) counted,
       (select count(*)::int from (select post_id, count(*) n from comments group by post_id) a
          full join post_stats s using (post_id) where a.n is distinct from s.comments) drift`);
  expect(rows[0].c).toBeGreaterThan(profile.comments);
  expect(rows[0].counted).toBe(rows[0].c);
  expect(rows[0].drift).toBe(0);
  const s = await w.status("after load");
  expect(s.replication.lastError ?? null).toBeNull();
  // pg_stat_statements is preloaded and saw the mix.
  expect((await w.statements()).length).toBeGreaterThan(5);
}, 120_000 + seconds * 2_000);
