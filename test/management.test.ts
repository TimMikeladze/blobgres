import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import pg from "pg";
import { Management } from "../src/manage/service";
import { LocalStore } from "../src/manage/local-store";
import { serveManagement } from "../src/manage/server";
import { TenantHost } from "../src/node/host";
import { hostServe } from "../src/node/pgwire";
import { proxyPgWire } from "../src/node/pgwire-proxy";

async function withService(fn: (m: Management, r: (path: string, body?: object, token?: string, expected?: number) => Promise<any>) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "manage-"));
  const store = new LocalStore(join(dir, "bucket.sqlite"));
  const host = new TenantHost({
    BLOBGRES_TOKEN: "upstream", BLOBGRES_DATA_DIR: dir, BLOBGRES_MAX_OPEN: "3",
    BLOBGRES_REPLICATION_DELAY_MS: "600000",
  }, { store });
  const upstream = Bun.serve({ port: 0, hostname: "127.0.0.1", ...hostServe(host) });
  const m = new Management({
    store, token: "admin", file: join(dir, "catalog.sqlite"), maxDatabases: 8, maxPerDatabase: 2,
    upstream: { url: String(upstream.url), token: "upstream" },
  });
  try {
    await fn(m, async (path, body, token = "admin", expected = 200) => {
      const response = await m.fetch(new Request("http://local" + path, {
        method: body ? "POST" : "GET", body: JSON.stringify(body), headers: { authorization: "Bearer " + token },
      }));
      const result = await response.json();
      expect(response.status, JSON.stringify(result)).toBe(expected);
      return result;
    });
  } finally {
    upstream.stop(true);
    await host.shutdown();
    m.catalog.db.close();
    store.db.close();
  }
}

const api = "/api/databases", query = "/v1/tenants/main/query";

test("managed branches, retained snapshots, offline verification, diff and resumable migration", () =>
  withService(async (m, r) => {
    await r(api, undefined, "wrong", 401);
    await r(api, { name: "main" });
    await r(query, { sql: "create table t(id int primary key)" });
    await r(query, { sql: "insert into t values(1)" });
    const source = { from: "main", kind: "template", name: "clean", requestId: "build" };
    const template = (await r(api, source)).database;
    expect((await r(api, source)).database.id).toBe(template.id);
    await r(api, { ...source, name: "other" }, "admin", 409);
    await r("/v1/tenants/clean/query", { sql: "select 1" }, "admin", 401);
    for (const kind of ["preview", "workspace"]) {
      const d = (await r(api, { name: kind, from: "clean", kind })).database;
      expect(d.expiresAt).toBeTruthy();
    }
    const payload = { name: "change", statements: ["alter table t add column v int"], targets: ["preview", "workspace"] };
    for (const status of ["pending", "applied", "skipped"]) {
      const result = await r("/api/migrate", { ...payload, dryRun: status === "pending" });
      expect(result.results.map((v: any) => v.status)).toEqual([status, status]);
    }
    await r("/api/migrate", { ...payload, statements: ["select 1"] }, "admin", 409);
    expect((await r(api + "/main/diff", { to: "preview" })).changes[0].key).toBe("column public.t.v");
    const verified = await r(api + "/main/verify", {});
    expect(verified.tables[0].rows).toBe("1");
    expect(verified.integrity.legacyPacks).toBe(0);
    expect(verified.integrity.inheritedBytes).toBeGreaterThan(0);
    expect(m.catalog.db.query("SELECT * FROM checks").all()).toEqual([]);
    await r(api, { from: "preview", name: "inherited" });
    await r("/api/migrate", { ...payload, targets: ["inherited"] });
    await r(api + "/main/policy", { intervalSeconds: 60, retainSeconds: 3600 });
    await m.sweep();
    expect(m.catalog.list().some(d => d.kind === "snapshot" && d.state === "ready")).toBe(true);
    const when = new Date().toISOString();
    await Bun.sleep(10);
    await r(query, { sql: "insert into t values(2)" });
    const plan = { at: when, name: "rescue", requestId: "rescue-once" };
    const result = await r(api + "/main/restore", plan);
    expect(result.point.at <= when).toBe(true);
    expect(await r(api + "/main/restore", plan)).toEqual(result);
    await r(api + "/main/restore", { ...plan, at: "1990-01-01" }, "admin", 409);
    expect((await r("/v1/tenants/rescue/query", { sql: "select * from t" })).rows).toEqual([{ id: 1 }]);
    expect((await r(query, { sql: "select * from t" })).rows).toHaveLength(2);
    await r(api + "/main/restore", { at: "1990-01-01", name: "no" }, "admin", 409);
  }), 120000);

test("grants follow database identity, expire and disconnect open pgwire sessions", () =>
  withService(async (m, r) => {
    const { database } = await r(api, { name: "main" });
    const grant = await r(api + "/main/grant", { ttlSeconds: 60 });
    await r(api, undefined, grant.token, 401);
    await r("/v1/tenants/unknown/query", { sql: "select 1" }, grant.token, 401);
    await r(query, { sql: "select 1" }, grant.token);
    const consoleServer = serveManagement(m, 0);
    const proxy = await proxyPgWire({ port: 0, url: String(consoleServer.server.url) });
    const c = new pg.Client({ user: "app", database: "main", host: "127.0.0.1", port: proxy.port, password: grant.token });
    c.on("error", () => {});
    try {
      await c.connect();
      expect((await c.query("select 19 as n")).rows[0].n).toBe(19);
      const ended = new Promise<void>(resolve => c.once("end", resolve));
      await r(api + "/main/revoke", { id: grant.id });
      await ended;
      await r(query, { sql: "select 1" }, grant.token, 401);
    } finally {
      await c.end();
      proxy.stop();
      consoleServer.stop();
    }
    const next = await r(api + "/main/grant", {});
    await r(api + "/main/expire", { confirm: "wrong" }, "admin", 409);
    await r(api + "/main/expire", { confirm: database.id });
    await r(api, { name: "main" });
    await r(query, { sql: "select 1" }, next.token, 401);
    m.catalog.db.exec("UPDATE databases SET expiresAt='2000-01-01'");
    await r(query, { sql: "select 1" }, "admin", 401);
    await m.sweep();
    expect(m.catalog.list()).toEqual([]);
  }), 60000);

test("request limits and resident tenant admission", () => withService(async (m, r) => {
  const { database } = await r(api, { name: "main" });
  const leases = [m.reserve(database.id), m.reserve(database.id)];
  await r(query, { sql: "select 1" }, "admin", 429);
  leases.forEach(fn => fn());
  await r(query, { sql: "select 1" });
  expect((await r(api)).databases[0].queries).toBe(1);
  m.limits.maxDatabases = 1;
  await r(api, { name: "excess" }, "admin", 429);
  const h = new TenantHost({ BLOBGRES_AUTO_CREATE: "1", BLOBGRES_MAX_OPEN: "1" }, { store: null });
  await h.api("one").query("one", "select 1");
  expect(await h.api("two").query("two", "select 1")).toMatchObject({ ok: false, error: { code: "53300" } });
  await h.shutdown();
}), 60000);

test("expired parents stay protected until the remaining branch is independent", () => withService(async (m, r) => {
  await r(api, { name: "main" });
  await r(query, { sql: "create table t(id int)" });
  const { database } = await r(api, { from: "main", name: "child" });
  m.catalog.db.exec("UPDATE databases SET expiresAt='2000-01-01' WHERE name='main'");
  await m.sweep();
  expect(m.catalog.find("main")?.state).toBe("expired");
  await r(api + "/child/detach", { confirm: "another-id" }, "admin", 409);
  await r(api + "/child/detach", { confirm: database.id });
  await m.sweep();
  expect(m.catalog.find("main")).toBeNull();
  expect((await r("/v1/tenants/child/query", { sql: "select * from t" })).rows).toEqual([]);
}), 60000);

test("RSS admission reserves a cold start before allocating a tenant", async () => {
  const h = new TenantHost({ BLOBGRES_AUTO_CREATE: "1", BLOBGRES_MAX_RSS_MB: "1" }, { store: null });
  expect(await h.api("one").query("one", "select 1")).toMatchObject({ ok: false, error: { code: "53300" } });
  await h.shutdown();
});

test("previews validate their template and grants bind to the requested physical database", () =>
  withService(async (m, r) => {
    await r(api, { name: "main" });
    await r(api, { name: "wrong", kind: "preview", from: "main" }, "admin", 409);
    expect(m.catalog.find("wrong")).toBeNull();
    const { database } = await r(api, { name: "seed", kind: "template", from: "main" });
    const options = { name: "pr", kind: "preview", from: "seed", requestId: "job" };
    await r(api, { ...options, sourceId: "stale" }, "admin", 409);
    const child = (await r(api, { ...options, sourceId: database.id })).database;
    await r(api + "/pr/grant", { databaseId: database.id }, "admin", 409);
    const grant = await r(api + "/pr/grant", { databaseId: child.id, ttlSeconds: 172800 });
    expect(grant.expiresAt).toBe(child.expiresAt);
    m.catalog.db.query("UPDATE databases SET expiresAt='2001-01-01' WHERE id=?").run(child.id);
    expect((await r(api + "/pr")).database.state).toBe("expired");
    await r(api + "/pr/grant", {}, "admin", 409);
    await m.sweep();
    expect((await r(api + "/seed")).history.forks).toEqual([]);
  }), 30000);

test("snapshot recovery works when the source cannot serve history and preserves the selected identity", () =>
  withService(async (m, r) => {
    const { database } = await r(api, { name: "main" });
    await r(query, { sql: "create table items(n int)" });
    await r(query, { sql: "insert into items values (42)" });
    const snap = (await r(api, { name: "safe", from: "main", kind: "snapshot" })).database;
    const key = "tenants/" + database.id + "/HEAD";
    const store = m.options.store!;
    const get = store.get.bind(store);
    store.get = async k => { if (k === key) throw new Error("source offline"); return get(k); };
    const points = await r(api + "/main/points");
    expect(points.historyError).toContain("source offline");
    expect(points.snapshots[0].id).toBe(snap.id);
    const restore = { name: "saved", snapshotId: snap.id, requestId: "restore-1" };
    const result = await r(api + "/main/restore", restore);
    expect(result.point.source).toBe("safe");
    expect((await r("/v1/tenants/saved/query", { sql: "select n from items" })).rows).toEqual([{ n: 42 }]);
    store.get = get;
    await r(api + "/main/restore", { ...restore, snapshotId: database.id }, "admin", 409);
    await r(api + "/main/restore", { name: "wrong", at: "2025-02-30" }, "admin", 400);
    await r(api + "/main/restore", { name: "wrong", at: "2025-04-01 05:05:05" }, "admin", 400);
    const verified = await r(api + "/saved/verify", {});
    expect((await r(api + "/saved")).verification).toMatchObject({ version: verified.version, tables: 1, rows: "1" });
  }), 45000);

test("console SQL runs statements, caps rows, reports error positions and browses the schema", () =>
  withService(async (m, r) => {
    await r(api, { name: "main" });
    const sql = (text: string, expected = 200) => r(api + "/main/sql", { sql: text }, "admin", expected);
    const created = await sql("create table items(id int primary key, label text); insert into items select g, 'n' || g from generate_series(1, 1200) g");
    expect(created.results.map((x: any) => x.affectedRows)).toEqual([0, 1200]);
    const dup = await sql("select 1 as a, 2 as a");
    expect(dup.results[0].rows).toEqual([[1, 2]]);
    expect(dup.results[0].fields.map((f: any) => f.name)).toEqual(["a", "a"]);
    const many = await sql("select id, label from items order by id; select count(*)::int as n from items");
    expect(many.results[0].rows.length).toBe(1000);
    expect(many.results[0].rowCount).toBe(1200);
    expect(many.results[0].rows[0]).toEqual([1, "n1"]);
    expect(many.results[1].rows).toEqual([[1200]]);
    const writes = await sql("update items set label = 'x' where id <= 3; delete from items where id = 1");
    expect(writes.results.map((x: any) => x.affectedRows)).toEqual([3, 1]);
    const failed = await sql("select nope from items", 400);
    expect(failed.error).toMatchObject({ code: "42703", position: "8" });
    await sql("  ", 400);
    expect(m.catalog.find("main")!.errors).toBe(1);
    const { tables } = await r(api + "/main/schema");
    expect(tables).toMatchObject([{ schema: "public", name: "items", kind: "r", columns: [
      { name: "id", type: "integer", nullable: false, key: true },
      { name: "label", type: "text", nullable: true, key: false },
    ] }]);
    await r(api, { name: "frozen", from: "main", kind: "snapshot" });
    await r(api + "/frozen/sql", { sql: "select 1" }, "admin", 409);
    await r(api + "/frozen/schema", undefined, "admin", 409);
    await r(api + "/main/sql", { sql: "select 1" }, "wrong", 401);
  }), 30000);
