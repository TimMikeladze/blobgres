import { test, expect } from "bun:test";
import { createClient, type QueryResult } from "../src/client/index";
import { TenantHost } from "../src/node/host";
import { Router } from "../src/node/router";
import { MemoryStore } from "../src/replication/blobstore";

function host(store: MemoryStore | null = null) {
  return new TenantHost({
    BLOBGRES_TOKEN: "test", BLOBGRES_AUTO_CREATE: "1", BLOBGRES_TENANT_IDLE_MS: "0", BLOBGRES_REPLICATION_DELAY_MS: "600000",
    BLOBGRES_JOURNAL: store ? "objects" : undefined,
  }, { store });
}
function db(server: TenantHost | Router) {
  return createClient({ url: "http://local.test", token: "test",
    fetch: ((url: string, init: RequestInit) => server.fetch(new Request(url, init))) as typeof fetch,
  }).tenant("sql");
}

test("stateless HTTP leaves Postgres idle on success and failure", async () => {
  const h = host(), a = db(h), b = db(h);
  try {
    await a.exec("create table t(n int); create sequence s");
    await expect(a.query("/* /* nested */ */ start/**/transaction")).rejects.toMatchObject({ status: 400 });
    await expect(a.exec("begin; insert into t values (0); end and chain")).rejects.toMatchObject({ status: 400 });
    await expect(a.exec("begin; insert into t values (1); select 1/0; end")).rejects.toMatchObject({ code: "22012" });
    await b.query("insert into t values (2)");
    await expect(a.exec("rollback")).rejects.toMatchObject({ status: 400 });
    await a.exec("/* a */ begin; savepoint s; insert into t values(3); rollback to s; end; -- done");
    for (const sql of [";-- name\rcommit", "/* /*x*/ */END WORK", "abort", "rollback", "savepoint x",
      "release x", "start/**/transaction", "prepare/**/transaction 'x'", "select 1; commit"]) {
      await expect(a.transaction([{ sql: "select nextval('s')" }, { sql }])).rejects.toMatchObject({ status: 400 });
    }
    // A sequence increment would survive a rollback if validation ran too late.
    expect((await b.query("select is_called from s")).rows).toEqual([{ is_called: false }]);
    const [r] = await a.transaction([{ sql: "select $tag$;COMMIT;$tag$ as literal, case when true then 1 end n" }]);
    expect(r.rows).toEqual([{ literal: ";COMMIT;", n: 1 }]);
    expect((await b.query("select n from t")).rows).toEqual([{ n: 2 }]);
  } finally { await h.shutdown(); }
}, 30_000);

test("lost POST replies are ambiguous, keyed batches replay after journal takeover and cold restore", async () => {
  const store = new MemoryStore(), first = host(store), second = host(store);
  const router = new Router({ secret: "test", autoCreate: true, store: new MemoryStore(),
    spawner: { spawn: async () => ({ id: "one", endpoint: "http://local.test", startedAt: Date.now() }) },
  });
  const batch = [{ sql: "insert into t(n) values($1) returning n, random() as token", params: [1] }];
  const opts = { idempotencyKey: "key-1", rowMode: "array" as const };
  const original = globalThis.fetch;
  const replies: QueryResult[][] = [];
  try {
    await db(first).exec("create table t(n int)");
    await db(first).replicate();
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      const r = await first.fetch(new Request(url, init));
      replies.push(await r.json() as QueryResult[]);
      if (replies.length === 1) throw new Error("reply lost");
      return new Response(null, { status: 502 });
    }) as typeof fetch;
    await expect(db(router).transaction(batch, opts)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    await expect(db(router).query("insert into t values(2)")).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(replies).toHaveLength(2);
    globalThis.fetch = original;
    const b = db(second);
    expect(await b.transaction(batch, opts)).toEqual(replies[0]);
    await expect(b.transaction([{ ...batch[0], params: [3] }], opts)).rejects.toMatchObject({ status: 409 });
    await expect(b.transaction(batch, { ...opts, rowMode: "object" })).rejects.toMatchObject({ status: 409 });
    await expect(b.transaction(batch, { idempotencyKey: "" })).rejects.toMatchObject({ status: 400 });
    await b.evict();
    expect(await b.transaction(batch, opts)).toEqual(replies[0]);
    expect((await b.query("select n from t order by n")).rows).toEqual([{ n: 1 }, { n: 2 }]);
  } finally {
    globalThis.fetch = original;
    await Promise.allSettled([first.shutdown(), second.shutdown()]);
  }
}, 60_000);

test("bad request bodies cannot silently trigger maintenance or start Postgres", async () => {
  const h = host();
  try {
    for (const [path, body] of [
      ["%xx/query", "{}"], ["a/reset-from-remote", "{"], ["a/replicate", '{"detach":"false"}'],
      ["a/gc", '{"minAgeMs":-1}'], ["a/query", '{"params":{},"sql":"select 1"}'],
      ["a/query", '{"rowMode":"bad","sql":"select 1"}'], ["a/transaction", "null"],
    ]) {
      const res = await h.fetch(new Request("http://local.test/v1/tenants/" + path, {
        method: "POST", headers: { authorization: "Bearer test" }, body,
      }));
      expect(res.status, path).toBe(400);
    }
    expect((await db(h).status()).booted).toBe(false);
  } finally { await h.shutdown(); }
});
