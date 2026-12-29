import { test, expect, afterAll } from "bun:test";
import { sql as dsql, eq } from "drizzle-orm";
import { pgTable, integer, customType, doublePrecision, bigint, text } from "drizzle-orm/pg-core";
import { createClient } from "../src/client/index";
import { drizzleTenant } from "../src/client/drizzle";
import { kyselyTenant } from "../src/client/kysely";
import { TenantHost } from "../src/node/host";

const host = new TenantHost({ BLOBGRES_TOKEN: "t", BLOBGRES_AUTO_CREATE: "1", BLOBGRES_TENANT_IDLE_MS: "0", BLOBGRES_LIVE_DEBOUNCE_MS: "10" }, { store: null });
afterAll(() => host.shutdown());
const db = createClient({ url: "http://x", token: "t", fetch: ((u: string, i: RequestInit) => host.fetch(new Request(u, i))) as typeof fetch }).tenant("v");
const raw = async (action: string, body: object) =>
  (await host.fetch(new Request(`http://x/v1/tenants/v/${action}`, { method: "POST", headers: { authorization: "Bearer t" }, body: JSON.stringify(body) }))).json() as any;

test("NaN and infinities survive both ways", async () => {
  const q = "select 'NaN'::float8 a, 'Infinity'::float4 b, '-Infinity'::float8 c, 1.5::float8 d, null::float8 e, array['NaN','Infinity',1]::float8[] f, 'NaN'::text g, 'NaN'::numeric h";
  const want = { a: NaN, b: Infinity, c: -Infinity, d: 1.5, e: null, f: [NaN, Infinity, 1], g: "NaN", h: "NaN" };
  expect((await db.query(q)).rows).toEqual([want]);
  expect((await db.exec(q))[0].rows).toEqual([want]);
  expect((await db.query<unknown>(q, [], { rowMode: "array" })).rows).toEqual([Object.values(want)]);
  expect((await db.transaction([{ sql: q }], { idempotencyKey: "k" }))[0].rows).toEqual([want]);
  expect((await db.transaction([{ sql: q }], { idempotencyKey: "k" }))[0].rows).toEqual([want]);
  expect((await raw("query", { sql: q })).rows[0]).toMatchObject({ a: "NaN", b: "Infinity", c: "-Infinity" });
  expect((await db.query("select $1::float8 a, $2::float8 b, $3::float8[] c", [NaN, -Infinity, [NaN, 1]])).rows).toEqual([{ a: NaN, b: -Infinity, c: [NaN, 1] }]);
  await db.exec("create table f(id int primary key, x float8)");
  await db.query("insert into f values (1, $1)", [NaN]);
  expect((await db.query("select x::text, x is null n from f")).rows).toEqual([{ x: "NaN", n: false }]);
});

test("a live query notices a change between NaN, infinity and null", async () => {
  const seen: unknown[] = [];
  const sub = await db.live<{ x: number }>("select x from f", [], (r) => void seen.push(r.rows[0].x));
  for (const v of ["'Infinity'", "null", "'NaN'"]) {
    const n = seen.length;
    await db.exec(`update f set x = ${v}`);
    for (let i = 0; i < 200 && seen.length === n; i++) await Bun.sleep(10);
  }
  sub.close();
  expect(seen).toEqual([NaN, Infinity, null, NaN]);
});

test("bytes, bigints and typed arrays as parameters", async () => {
  const bytes = new Uint8Array([0, 1, 254, 255]);
  const big = 9223372036854775807n;
  for (const b of [bytes, Buffer.from(bytes), bytes.buffer, "\\x0001feff"]) {
    expect((await db.query("select encode($1::bytea, 'hex') h", [b])).rows).toEqual([{ h: "0001feff" }]);
  }
  expect((await db.query("select $1::int8::text a, $2::numeric::text b, $3::int8[]::text c", [big, big * 10n, [1n, big]])).rows)
    .toEqual([{ a: `${big}`, b: `${big}0`, c: `{1,${big}}` }]);
  expect((await db.query("select encode(($1::bytea[])[2], 'hex') h", [[bytes, bytes]])).rows).toEqual([{ h: "0001feff" }]);
  expect((await db.query("select $1::float4[] a", [new Float32Array([1, 2.5])])).rows).toEqual([{ a: [1, 2.5] }]);
  expect((await db.query("select $1::jsonb a", [{ n: 1n, d: new Date(0), list: [1] }])).rows).toEqual([{ a: { n: "1", d: "1970-01-01T00:00:00.000Z", list: [1] } }]);
  // Clients in other languages, and Buffers serialized by JSON.stringify.
  expect((await raw("query", { sql: "select encode($1::bytea, 'hex') h", params: [Buffer.from(bytes)] })).rows).toEqual([{ h: "0001feff" }]);
  expect((await raw("query", { sql: "select $1::bytea", params: [{ a: 1 }] })).error.code).toBe("22P02");
});

test("through Drizzle and Kysely", async () => {
  const bytea = customType<{ data: Uint8Array }>({ dataType: () => "bytea" });
  const t = pgTable("d", { id: integer().primaryKey(), raw: bytea(), n: bigint({ mode: "bigint" }), x: doublePrecision(), s: text() });
  const d = drizzleTenant(db);
  await d.execute(dsql`create table d(id int primary key, raw bytea, n int8, x float8, s text)`);
  await d.insert(t).values({ id: 1, raw: new Uint8Array([1, 255]), n: 9007199254740993n, x: NaN, s: "NaN" });
  const [row] = await d.select().from(t).where(eq(t.n, 9007199254740993n));
  expect(row).toMatchObject({ id: 1, x: NaN, s: "NaN" });
  expect(BigInt(row.n!)).toBe(9007199254740993n);
  expect((await d.execute(dsql`select encode(raw, 'hex') h from d`)) as any).toEqual([{ h: "01ff" }]);
  const k = kyselyTenant<{ d: { id: number; raw: Uint8Array; n: bigint; x: number } }>(db);
  await k.insertInto("d").values({ id: 2, raw: new Uint8Array([2]), n: 5n, x: Infinity }).execute();
  expect(await k.selectFrom("d").select(["id", "x"]).where("n", "=", 5n).execute()).toEqual([{ id: 2, x: Infinity }]);
});

test("exec reports each statement's own row count", async () => {
  await db.exec("create table c(n int)");
  const r = await db.exec("insert into c values (1),(2); insert into c values (1),(2),(3); insert into c values (1); select 1; update c set n = 0; delete from c where n = 5");
  expect(r.map((x) => x.affectedRows)).toEqual([2, 3, 1, 0, 6, 0]);
});

test("routine bodies and rules with semicolons are one statement", async () => {
  await db.query(`create function twice(a int) returns int language sql begin atomic select a; select case when a > 0 then a * 2 else 0 end; end`);
  expect((await db.query("select twice(4) t")).rows).toEqual([{ t: 8 }]);
  await db.exec("create table src(n int); create table log1(n int); create table log2(n int)");
  await db.query("create or replace rule r as on insert to src do also (insert into log1 values (new.n); insert into log2 values (new.n))");
  await db.query("insert into src values (7)");
  expect((await db.query("select (select n from log1) a, (select n from log2) b")).rows).toEqual([{ a: 7, b: 7 }]);
  await db.exec(`create procedure p() begin atomic insert into log1 values (1); insert into log1 values (2); end; call p(); select 1`);
  expect((await db.query("select count(*)::int c from log1")).rows).toEqual([{ c: 3 }]);
  await db.transaction([{ sql: "create or replace function f() returns int begin atomic select 1; end" }]);
  // Still refused: two statements where one is allowed, and transactions left open.
  await expect(db.query("select 1; select 2")).rejects.toMatchObject({ status: 400 });
  await expect(db.exec("begin; select 1")).rejects.toMatchObject({ status: 400 });
});
