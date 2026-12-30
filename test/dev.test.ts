import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { createClient } from "../src/client/index";

const BIN = join(import.meta.dir, "../bin/blobgres.mjs");
const cwd = mkdtempSync(join(tmpdir(), "blobgres-dev-"));
const running: Bun.Subprocess[] = [];
afterAll(() => running.forEach((p) => p.kill(9)));

function dev(...args: string[]) {
  const proc = Bun.spawn(["node", BIN, "dev", ...args], {
    cwd, env: { PATH: process.env.PATH!, HOME: process.env.HOME! }, stdout: "pipe", stderr: "pipe",
  });
  running.push(proc);
  return proc;
}
async function started(proc: ReturnType<typeof dev>) {
  let out = "";
  const decoder = new TextDecoder();
  for await (const chunk of proc.stdout) {
    out += decoder.decode(chunk);
    if (out.includes("Bucket")) break;
  }
  return { url: /http:\/\/localhost:\d+/.exec(out)![0], wire: Number(/127\.0\.0\.1:(\d+)/.exec(out)![1]), out };
}

test("npx blobgres dev: Node starts it, HTTP and Postgres answer, data survives a restart", async () => {
  const first = dev("--port", "0", "--pgwire-port", "0");
  const { url, wire, out } = await started(first);
  expect(out).toContain("dev-token");
  const db = createClient({ url, token: "dev-token" }).tenant("acme");
  await db.create();
  await db.exec("create table t(n int); insert into t values (1)");
  const c = new pg.Client({ host: "127.0.0.1", port: wire, database: "acme", user: "app", password: "dev-token" });
  await c.connect();
  expect((await c.query("select n from t")).rows).toEqual([{ n: 1 }]);
  await c.end();
  expect(readFileSync(join(cwd, ".blobgres/.gitignore"), "utf8")).toBe("*\n");

  // The same folder can't be opened twice, on any port.
  const second = dev("--port", "0", "--pgwire-port", "0");
  expect(await second.exited).toBe(1);
  expect(await new Response(second.stderr).text()).toContain("Another blobgres dev is using");

  const taken = dev("--port", new URL(url).port, "--data", "other");
  expect(await taken.exited).toBe(1);
  expect(await new Response(taken.stderr).text()).toContain("is in use. Pick another one");

  first.kill("SIGTERM");
  expect(await first.exited).toBe(0);
  const again = await started(dev("--port", "0", "--pgwire-port", "0"));
  const reopened = createClient({ url: again.url, token: "dev-token" }).tenant("acme");
  expect((await reopened.create()).created).toBe(false);
  expect((await reopened.query("select n from t")).rows).toEqual([{ n: 1 }]);
}, 40000);

test("without Bun the launcher says how to add it", async () => {
  const node = Bun.which("node")!;
  const proc = Bun.spawn([node, BIN, "dev"], { cwd, env: { PATH: "/nonexistent" }, stdout: "pipe", stderr: "pipe" });
  expect(await proc.exited).toBe(1);
  expect(await new Response(proc.stderr).text()).toContain("npm install bun");
});
