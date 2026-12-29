import { test, expect } from "bun:test";
import { TenantHost } from "../src/node/host";

const ok = async (p: Promise<any>) => {
  const r = await p;
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.result;
};

test("BLOBGRES_MEMORY_MB: a third to shared_buffers, the cache gets what the heap leaves", async () => {
  const h = new TenantHost({ BLOBGRES_TOKEN: "t", BLOBGRES_AUTO_CREATE: "1", BLOBGRES_MEMORY_MB: "240" } as any, { store: null });
  const a = h.api("m");
  expect((await ok(a.query("m", "show shared_buffers"))).rows[0].shared_buffers).toBe("80MB");
  const s = await ok(a.status("m"));
  // Stock PGlite starts its heap at 128MB; 80MB of shared_buffers grows it.
  expect(s.cacheBytes).toBe(Math.max(16 * 2 ** 20, 240 * 2 ** 20 - s.wasmHeapBytes));
  // A heap that grows past the budget leaves the 16MB floor.
  await ok(a.exec("m", "set maintenance_work_mem = '256MB'; create table t as select g, md5(g::text) v from generate_series(1, 300000) g; create index on t(v)"));
  const after = await ok(a.status("m"));
  expect(after.wasmHeapBytes).toBeGreaterThan(s.wasmHeapBytes);
  expect(after.cacheBytes).toBe(Math.max(16 * 2 ** 20, 240 * 2 ** 20 - after.wasmHeapBytes));
  await h.shutdown();
}, 120_000);

test("BLOBGRES_POSTGRESQL_CONF overrides the shared_buffers share; no budget keeps the fixed cache", async () => {
  const h = new TenantHost({ BLOBGRES_TOKEN: "t", BLOBGRES_AUTO_CREATE: "1", BLOBGRES_MEMORY_MB: "240", BLOBGRES_POSTGRESQL_CONF: "shared_buffers=16MB" } as any, { store: null });
  expect((await ok(h.api("m").query("m", "show shared_buffers"))).rows[0].shared_buffers).toBe("16MB");
  await h.shutdown();
  const plain = new TenantHost({ BLOBGRES_TOKEN: "t", BLOBGRES_AUTO_CREATE: "1" } as any, { store: null });
  expect((await ok(plain.api("m").query("m", "show shared_buffers"))).rows[0].shared_buffers).toBe("8MB");
  expect((await ok(plain.api("m").status("m"))).cacheBytes).toBe(16 * 2 ** 20);
  await plain.shutdown();
}, 120_000);

test("on the host, BLOBGRES_MEMORY_MB is split between open tenants", async () => {
  const h = new TenantHost({ BLOBGRES_TOKEN: "t", BLOBGRES_AUTO_CREATE: "1", BLOBGRES_MEMORY_MB: "600" } as any, { store: null });
  const a = h.api("a");
  expect((await ok(a.query("a", "show shared_buffers"))).rows[0].shared_buffers).toBe("200MB");
  const alone = await ok(a.status("a"));
  expect(alone.cacheBytes).toBe(600 * 2 ** 20 - alone.wasmHeapBytes);
  // A second tenant halves the share: it boots with half the shared_buffers, and the first
  // tenant's cache shrinks right away, before its next request.
  const b = h.api("b");
  expect((await ok(b.query("b", "show shared_buffers"))).rows[0].shared_buffers).toBe("100MB");
  const shared = await ok(a.status("a"));
  expect(shared.cacheBytes).toBe(Math.max(16 * 2 ** 20, 300 * 2 ** 20 - shared.wasmHeapBytes));
  expect(shared.cacheBytes).toBeLessThan(alone.cacheBytes);
  await h.shutdown();
}, 120_000);
