import { test, expect } from "bun:test";
import { MemoryStore } from "../src/replication/blobstore";
import { TenantHost, type HostEnv } from "../src/node/host";
import { createClient } from "../src/client/index";
import type { RpcResult } from "../src/types";

type Q = (sql: string, params?: unknown[]) => Promise<any[]>;

const ok = async <T,>(p: Promise<RpcResult<T>>): Promise<T> => {
  const r = await p;
  if (!r.ok) throw new Error(`rpc failed: ${JSON.stringify(r.error)}`);
  return r.result;
};
const host = (store: MemoryStore, env: Partial<HostEnv> = {}) =>
  new TenantHost({ BLOBGRES_TOKEN: "t", BLOBGRES_AUTO_CREATE: "1", BLOBGRES_TENANT_IDLE_MS: "0", BLOBGRES_REPLICATION_DELAY_MS: "600000", ...env }, { store });
const nodeQ = (h: TenantHost, tenant: string): Q => async (sql, params) => (await ok(h.api(tenant).query(tenant, sql, params))).rows as any[];

const totals = async (q: Q) =>
  Object.fromEntries((await q(`select customer, total::int, n::int from order_totals order by customer`)).map((r) => [r.customer, [r.total, r.n]]));

async function checkCrypto(q: Q) {
  await q(`create extension if not exists pgcrypto`);
  const [d] = await q(`select encode(digest('abc', 'sha256'), 'hex') h, length(gen_random_bytes(16)) n`);
  expect(d).toEqual({ h: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", n: 16 });
  const [c] = await q(`select crypt('pw', h) = h good, crypt('nope', h) = h bad from (select crypt('pw', gen_salt('bf', 4)) h) s`);
  expect(c).toEqual({ good: true, bad: false });
  const [p] = await q(`select pgp_sym_decrypt(pgp_sym_encrypt('secret', 'k'), 'k') v`);
  expect(p.v).toBe("secret");
}

async function checkUuidv7(q: Q) {
  await q(`create extension if not exists pg_uuidv7`);
  const [u] = await q(`select uuid_generate_v7()::text id, extract(epoch from now() - uuid_v7_to_timestamptz(uuid_generate_v7())) < 5 recent`);
  expect(u.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-/);
  expect(u.recent).toBe(true);
}

async function checkStatStatements(q: Q) {
  await q(`create extension if not exists pg_stat_statements`);
  await q(`select 4242 as marker`);
  const rows = await q(`select calls::int from pg_stat_statements where query like '%marker%' and query not like '%pg_stat_statements%'`);
  expect(rows[0]?.calls).toBeGreaterThanOrEqual(1);
}

async function checkTextsearch(q: Q) {
  await q(`create extension if not exists pg_textsearch`);
  await q(`create table posts(id int primary key, body text not null)`);
  await q(`insert into posts values (1, 'postgres on durable objects'), (2, 'replicate pages to object storage'), (3, 'bake bread at home')`);
  await q(`create index posts_bm25 on posts using bm25 (body) with (text_config = 'english')`);
  const rows = await q(`select id from posts order by body <@> 'object storage' limit 2`);
  expect(rows[0].id).toBe(2);
  // A bound parameter is plain text: name the index (or cast to bm25query) or the planner refuses it.
  const bound = await q(`select id from posts order by body <@> to_bm25query($1, 'posts_bm25') limit 2`, ["object storage"]);
  expect(bound[0].id).toBe(2);
}

/** pg_ivm: create_immv builds the view and its triggers; plain DML on the base table keeps it current. */
async function checkIvm(q: Q) {
  await q(`create extension if not exists pg_ivm`);
  await q(`create table orders(id int primary key, customer text not null, amount int not null)`);
  await q(`insert into orders values (1, 'ada', 10), (2, 'ada', 5), (3, 'bob', 7)`);
  await q(`select pgivm.create_immv('order_totals', 'select customer, sum(amount) total, count(*) n from orders group by customer')`);
  expect(await totals(q)).toEqual({ ada: [15, 2], bob: [7, 1] });
  await q(`insert into orders values (4, 'cy', 1)`);
  await q(`update orders set amount = 20 where id = 1`);
  await q(`delete from orders where id = 3`);
  expect(await totals(q)).toEqual({ ada: [25, 2], cy: [1, 1] });
}

test("pgcrypto, pg_uuidv7, pg_stat_statements, pg_textsearch on the Node host", async () => {
  const h = host(new MemoryStore());
  const q = nodeQ(h, "x");
  await checkCrypto(q);
  await checkUuidv7(q);
  await checkStatStatements(q);
  await checkTextsearch(q);
  await h.shutdown();
});

test("pg_ivm: the view follows DML, rollbacks and a restore from object storage", async () => {
  const store = new MemoryStore();
  const h = host(store);
  const q = nodeQ(h, "ivm");
  await checkIvm(q);
  const api = h.api("ivm");
  const failed = await api.transaction("ivm", [
    { sql: `insert into orders values (5, 'dee', 3)` },
    { sql: `insert into orders values (5, 'dee', 3)` },
  ]);
  expect(failed.ok).toBe(false);
  expect(await totals(q)).toEqual({ ada: [25, 2], cy: [1, 1] });
  await ok(api.replicate("ivm"));
  await h.shutdown();

  // The triggers live in the catalog, so a restored tenant keeps maintaining the view.
  const fresh = host(store);
  const r = nodeQ(fresh, "ivm");
  expect(await totals(r)).toEqual({ ada: [25, 2], cy: [1, 1] });
  await r(`insert into orders values (6, 'bob', 2)`);
  expect(await totals(r)).toEqual({ ada: [25, 2], bob: [2, 1], cy: [1, 1] });
  expect(Number((await r(`select pgivm.refresh_immv('order_totals', true) n`))[0].n)).toBe(3);
  await fresh.shutdown();
});

// Requires `wrangler dev` of example/ on :8787, or BLOBGRES_URL and BLOBGRES_TOKEN for a deployed Worker. Skipped otherwise.
// Runs the Workers build: bundled tars with stubbed .so files and precompiled modules.
const url = process.env.BLOBGRES_URL ?? "http://127.0.0.1:8787";
const up = await fetch(`${url}/healthz`).then((r) => r.ok, () => false);

test.skipIf(!up)("every new extension on the Workers build", async () => {
  const t = createClient({ url, token: process.env.BLOBGRES_TOKEN ?? "dev-token" }).tenant(`ext-${Date.now()}`);
  await t.create();
  const q: Q = async (sql, params) => (await t.query(sql, params)).rows as any[];
  await checkCrypto(q);
  await checkUuidv7(q);
  await checkStatStatements(q);
  await checkTextsearch(q);
  await checkIvm(q);
});
