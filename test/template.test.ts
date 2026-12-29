import { test, expect, beforeAll } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { DOStorageFS } from "../src/fs/do-storage-fs";
import { createZstdCodec } from "../src/fs/codec";
import { buildTemplate, installTemplate } from "../src/fs/template";
import { TenantHost } from "../src/node/host";
import { MemoryStore } from "../src/replication/blobstore";
import { sqliteStorage, PG_CONF } from "./helpers";

let template: Uint8Array;

beforeAll(async () => {
  const fs = new DOStorageFS(sqliteStorage(), { codec: await createZstdCodec(19) });
  const pg = await PGlite.create({ fs, postgresqlconf: PG_CONF });
  await pg.query("CHECKPOINT");
  await pg.close();
  template = await buildTemplate(fs);
}, 120_000);

test("a database from the template boots without initdb, in a Durable Object's memory", async () => {
  // Every WebAssembly.Memory created while booting, with its starting size. initdb runs in a
  // second instance whose heap grows to ~190MB.
  const memories: { m: WebAssembly.Memory; initial: number }[] = [];
  const orig = WebAssembly.instantiate;
  (WebAssembly as any).instantiate = async (...a: any[]) => {
    const m = a[1]?.env?.memory;
    if (m instanceof WebAssembly.Memory) memories.push({ m, initial: m.buffer.byteLength });
    return (orig as any)(...a);
  };
  try {
    const fs = new DOStorageFS(sqliteStorage(), { codec: await createZstdCodec(1) });
    expect(await installTemplate(fs, template)).toBeGreaterThan(100);
    const pg = await PGlite.create({ fs, postgresqlconf: PG_CONF });
    await pg.exec("create table t(n int); insert into t select generate_series(1, 1000)");
    expect((await pg.query<{ c: number }>("select count(*)::int c from t")).rows[0].c).toBe(1000);
    await pg.close();
    expect(memories.length).toBe(1);
    expect(memories[0].m.buffer.byteLength).toBe(memories[0].initial);
  } finally {
    (WebAssembly as any).instantiate = orig;
  }
}, 120_000);

test("engine: a database from the template replicates and restores", async () => {
  const store = new MemoryStore();
  const env = { BLOBGRES_TOKEN: "t", BLOBGRES_AUTO_CREATE: "1", BLOBGRES_REPLICATION_DELAY_MS: "600000" };
  const ok = async (p: Promise<any>) => {
    const r = await p;
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    return r.result;
  };
  const a = new TenantHost(env, { store });
  a.template = template;
  await ok(a.api("acme").exec("acme", "create table t(id int primary key); insert into t values (1), (2)"));
  await ok(a.api("acme").replicate("acme"));
  await a.shutdown();
  // A new host with empty local storage restores from the bucket, not the template.
  const b = new TenantHost(env, { store });
  b.template = template;
  expect((await ok(b.api("acme").query("acme", "select count(*)::int c from t"))).rows[0].c).toBe(2);
  await b.shutdown();
}, 120_000);
