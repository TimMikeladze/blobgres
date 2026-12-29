import { test, expect } from "bun:test";
import { join } from "node:path";

// The package importing itself by name goes through "exports", as in an app that installed it.
test("every entry point can be imported in Node", () => {
  const code = `
    const main = await import("blobgres"), server = await import("blobgres/server"), client = await import("blobgres/client");
    await import("blobgres/client/drizzle"); await import("blobgres/client/kysely");
    const names = [main.TenantEngine, main.MemoryStore, server.handleRequest, server.TenantDatabase, client.createClient].map((x) => typeof x);
    const res = await server.default.fetch(new Request("http://x/healthz"), {});
    console.log(names.join(), res.status);`;
  const r = Bun.spawnSync(["node", "--input-type=module", "-e", code], { cwd: join(import.meta.dir, "..") });
  expect(r.stderr.toString()).toBe("");
  expect(r.stdout.toString().trim()).toBe("function,function,function,function,function 200");
});
