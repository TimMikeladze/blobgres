/** The local server under Node, as npm users run it. dist/ is what they get: `npm run build:dist` after a change. */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { createClient } from "../src/client/index";
import { openSqlite } from "../src/node/sqlite";
import { holdsDatabase } from "../src/node/sqlite-storage";

const node = Bun.which("node")!;
const SERVERS = { node: [node, join(import.meta.dir, "../dist/node/main.js")], bun: [process.execPath, join(import.meta.dir, "../src/node/main.ts")] };
const stops: (() => unknown)[] = [];
afterAll(async () => {
  for (const f of stops) await f();
});

async function run(cmd: string[], env: Record<string, string>, ready: RegExp) {
  const proc = Bun.spawn(cmd, { env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME!, ...env }, stdout: "pipe", stderr: "inherit" });
  stops.push(() => proc.kill(9));
  let out = "";
  const decoder = new TextDecoder();
  for await (const chunk of proc.stdout as unknown as AsyncIterable<Uint8Array>) {
    out += decoder.decode(chunk);
    if (ready.test(out)) return { proc, out };
  }
  throw new Error("exited: " + out);
}
async function host(runtime: keyof typeof SERVERS, dir = mkdtempSync(join(tmpdir(), "blobgres-node-"))) {
  const { proc, out } = await run([...SERVERS[runtime], "host"], {
    PORT: "0", BLOBGRES_TOKEN: "t", BLOBGRES_DATA_DIR: dir, BLOBGRES_AUTO_CREATE: "1", BLOBGRES_PGWIRE_PORT: "0", BLOBGRES_PGWIRE_SSL: "off",
  }, /PGWIRE \d+/);
  const port = Number(/LISTENING (\d+)/.exec(out)![1]);
  const url = `http://127.0.0.1:${port}`;
  const connect = async (database: string, wire = Number(/PGWIRE (\d+)/.exec(out)![1])) => {
    const c = new pg.Client({ host: "127.0.0.1", port: wire, database, user: "app", password: "t" });
    c.on("error", () => {});
    await c.connect();
    return c;
  };
  const stop = async () => (proc.kill("SIGTERM"), await proc.exited);
  return { dir, port, url, connect, stop, client: createClient({ url, token: "t" }) };
}
const SLOW = "select count(*) from generate_series(1, 200000000)";
const failure = (p: Promise<unknown>) => p.then(() => null, (e) => e);

test("timeouts and cancel requests end a running query while other databases answer", async () => {
  const { client, connect, url } = await host("node");
  await client.tenant("b").query("select 1");
  const [c, other] = [await connect("a"), await connect("a")];
  await c.query("set statement_timeout = 200");
  expect(await failure(c.query(SLOW))).toMatchObject({ code: "57014" });
  await c.query("set statement_timeout = 0");
  const running = failure(c.query(SLOW));
  await Bun.sleep(200);
  const t = performance.now();
  expect((await fetch(url + "/healthz")).status).toBe(200);
  await client.tenant("b").query("select 1");
  expect(performance.now() - t).toBeLessThan(1000);
  await new Promise<void>((resolve) => {
    const s = net.connect(Number((c as any).port), "127.0.0.1", () => {
      const b = Buffer.alloc(16);
      [16, 80877102, (c as any).processID, (c as any).secretKey].forEach((n, i) => b.writeInt32BE(n, i * 4));
      s.end(b, resolve);
    });
  });
  expect(await running).toMatchObject({ code: "57014" });
  expect((await other.query("select 1 a")).rows).toEqual([{ a: 1 }]);
  await Promise.all([c.end(), other.end()]);
}, 30_000);

test("streams, pgwire-proxy, large results and broken requests", async () => {
  const { client, connect, url, port, stop } = await host("node");
  const db = client.tenant("a");
  const heard: string[] = [];
  const stream = await db.listen("ch", (n: any) => void heard.push(n.payload ?? n));
  await db.query("select pg_notify('ch', 'hello')");
  for (let i = 0; i < 100 && !heard.length; i++) await Bun.sleep(20);
  expect(heard).toEqual(["hello"]);

  const proxy = await run([...SERVERS.node, "pgwire-proxy", url], { PORT: "0" }, /PGWIRE \d+/);
  const c = await connect("a", Number(/PGWIRE (\d+)/.exec(proxy.out)![1]));
  const text = "x".repeat(1_000_000);
  expect((await c.query("select $1::text v", [text])).rows[0].v).toBe(text);
  await c.end();
  expect((await db.query("select repeat('y', 5000000) v")).rows[0].v).toHaveLength(5_000_000);

  // None of these may take the server down, or leave a request hanging.
  const send = (s: string) => new Promise<string>((resolve) => {
    let got = "";
    const k = net.connect(port, "127.0.0.1", () => k.write(s));
    k.on("data", (d) => void (got += d)).on("error", () => {}).on("close", () => resolve(got));
  });
  expect(await send("GET / HTTP/1.1\r\nHost: a b\r\nConnection: close\r\n\r\n")).toStartWith("HTTP/1.1 400");
  const upgrade = "Connection: Upgrade\r\nUpgrade: websocket\r\n";
  expect(await send(`GET /v1/tenants/a/pgwire HTTP/1.1\r\nHost: a b\r\n${upgrade}\r\n`)).toStartWith("HTTP/1.1 400");
  expect(await send(`GET /nothing HTTP/1.1\r\nHost: x\r\n${upgrade}\r\n`)).toStartWith("HTTP/1.1 40");
  const cut = net.connect(port, "127.0.0.1", () => {
    cut.write("POST /v1/tenants/a/query HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer t\r\nContent-Length: 1000\r\n\r\n{");
    setTimeout(() => cut.destroy(), 50);
  });
  await new Promise((r) => cut.once("close", r));
  const left = new AbortController();
  const reading = fetch(`${url}/v1/tenants/a/query`, { method: "POST", signal: left.signal, headers: { authorization: "Bearer t" }, body: '{"sql":"select pg_sleep(0.3)"}' });
  setTimeout(() => left.abort(), 100);
  await expect(reading).rejects.toThrow();
  expect((await db.query("select 1 a")).rows).toEqual([{ a: 1 }]);

  expect(await stop()).toBe(0);
  expect(((await stream.closed) as any)?.code).toBe("57P01");
}, 30_000);

test("Node and Bun write the same database files", async () => {
  let dir: string | undefined;
  let n = 0;
  for (const runtime of ["node", "bun", "node"] as const) {
    const h = await host(runtime, dir);
    dir = h.dir;
    const db = h.client.tenant("a");
    if (!n) await db.exec("create table t(n int primary key, v text)");
    await db.query("insert into t select g, md5(g::text) from generate_series($1::int, $2::int) g", [n * 1000, n * 1000 + 999]);
    n++;
    expect((await db.query("select count(*)::int c, count(distinct v)::int d from t")).rows).toEqual([{ c: n * 1000, d: n * 1000 }]);
    expect(await h.stop()).toBe(0);
    // Node's SQLite would store whole numbers as REAL.
    const path = join(dir, "a.sqlite");
    // Whichever runtime closed it, the other sees a database here (a fork must not land on it).
    expect(holdsDatabase(path)).toBe(true);
    const file = openSqlite(path);
    expect(file.query("select k, v from fs_meta where typeof(v) = 'real'").all()).toEqual([]);
    expect(file.query("pragma integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    file.close();
  }
  expect(holdsDatabase(join(dir!, "missing.sqlite"))).toBe(false);
  openSqlite(join(dir!, "empty.sqlite")).close();
  expect(holdsDatabase(join(dir!, "empty.sqlite"))).toBe(false);
}, 40_000);
