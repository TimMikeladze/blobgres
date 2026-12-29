// Run with bun docs/audit-repro.ts. Uses disposable, in-memory databases only.
// The observations are descriptive. Expected behavior and pass criteria are in audit.md.
import pg from "pg";
import { createClient, type TenantClient } from "../src/client/index";
import { TenantHost } from "../src/node/host";
import { listenPgWire } from "../src/node/pgwire";
import { Router } from "../src/node/router";
import { MemoryStore } from "../src/replication/blobstore";

function host(store: MemoryStore | null, journal = false) {
  return new TenantHost({
    BLOBGRES_TOKEN: "local",
    BLOBGRES_AUTO_CREATE: "1",
    BLOBGRES_REPLICATION_DELAY_MS: "600000",
    BLOBGRES_REPLICATION_SLICE_MS: "25000",
    BLOBGRES_TENANT_IDLE_MS: "0",
    BLOBGRES_JOURNAL: journal ? "objects" : undefined,
  }, { store });
}

function client(server: TenantHost | Router) {
  return createClient({
    url: "http://local.test", token: "local",
    fetch: ((url: string, init: RequestInit) => server.fetch(new Request(url, init))) as typeof fetch,
  }).tenant("demo");
}

const seed = "create table t(id int primary key); insert into t values (1)";
const rows = async (db: TenantClient) => (await db.query("select id from t order by id")).rows;
const error = (e: Error) => e.message;
const report = (id: string, data: unknown) => console.log("OBS", id, JSON.stringify(data));
// Use one background slice. Explicit replicate() does not run the journal trim in tick().
const tick = (h: TenantHost) => (h as any).slots.get("demo").unit.engine.tick();

async function snapshot() {
  const store = new MemoryStore();
  const snapshotHost = host(store, true);
  const db = client(snapshotHost);
  await db.exec(seed);
  const put = store.put.bind(store);
  let injected = false;
  store.put = async (key, body, cond) => {
    if (!injected && key.includes("/n/")) {
      injected = true;
      for (const from of [2, 10002]) {
        await db.query("insert into t select generate_series($1::int,$2::int)", [from, from + 9999]);
      }
    }
    return put(key, body, cond);
  };
  await tick(snapshotHost);
  if (!injected) throw new Error("Snapshot never uploaded a node table");
  const count = async (d: TenantClient) => (await d.query("select count(*)::int as n from t")).rows[0].n;
  report("J1", { live: await count(db), recovered: await count(client(host(store, true))).catch(error) });
}

async function takeover() {
  const store = new MemoryStore();
  const old = client(host(store, true));
  const next = host(store, true);
  const db = client(next);
  await old.exec(seed);
  await old.replicate();
  await old.query("insert into t values (2)");
  const child = await db.fork("cold").then(rows, error);
  report("B3", { child, parent: await rows(db) });
  await db.query("insert into t values (3)");
  await tick(next);
  const stale = await old.query("insert into t values (4) returning id").catch(error);
  report("J2", { stale, recovered: await rows(client(host(store, true))) });
}

async function duplicate() {
  const db = client(host(new MemoryStore()));
  await db.exec(seed);
  const branch = await db.fork("child");
  const conflict = await db.fork("child").then(() => "success", error);
  const { forks } = await db.history();
  await db.query("insert into t values (2)");
  await db.replicate({ base: true });
  report("B1", { conflict, forks, restored: await rows(branch).catch(error) });
}

async function historical() {
  const db = client(host(new MemoryStore()));
  await db.exec(seed);
  await db.replicate();
  await db.exec("create table second(id int); insert into second values(3)");
  const branch = await db.fork("child");
  await db.query("insert into t values (2)");
  await db.replicate({ base: true });
  const { versions } = await branch.history();
  const restored = await branch.fork("earlier", { at: versions[0].hi }).then(rows).catch(error);
  report("B2", { versions: versions.length, restored });
  const refused = await db.destroy().catch(error);
  report("B4", { refused, parent: await rows(db).catch(error) });
}

async function interrupted() {
  const store = new MemoryStore();
  const db = client(host(store));
  await db.exec(seed);
  const put = store.put.bind(store);
  let failed = false;
  store.put = async (key, body, cond) => {
    if (!failed && key.includes("/n/")) {
      failed = true;
      throw new Error("Injected node upload failure");
    }
    return put(key, body, cond);
  };
  const ship = () => db.replicate().then(() => "success", error);
  report("R1", { first: await ship(), retry: await ship(), again: await ship() });
}

async function http() {
  const h = host(null);
  const a = client(h), b = client(h);
  await a.exec(seed);
  const begin = await a.exec("begin").then(() => "accepted", error);
  const ack = await b.query("insert into t values (2) returning id");
  await a.exec("rollback").catch(error);
  report("T1", { begin, ack: ack.rows, remaining: await rows(b) });
  const batch = await a.transaction([{ sql: "insert into t values (3)" }, { sql: "commit" }, { sql: "select 1/0" }]).catch(error);
  report("T2", { batch, remaining: await rows(b) });
}

async function lostResponse() {
  const h = host(null);
  const db = client(h);
  await db.exec("create table t(id int)");
  let spawns = 0, sends = 0;
  const router = new Router({
    store: new MemoryStore(), secret: "local", autoCreate: true,
    spawner: { spawn: async () => ({ id: String(++spawns), startedAt: Date.now(), endpoint: "http://local.test" }) },
  });
  const previous = globalThis.fetch;
  // Both simulated owners see the same durable table. Only the first response is lost.
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const res = await h.fetch(new Request(url, init));
    if (++sends === 1 && res.ok) throw new Error("Injected lost response");
    return res;
  }) as typeof fetch;
  try {
    const result = await client(router).query("insert into t values(5) returning id").catch(error);
    report("T3", { result, sends, remaining: await rows(db) });
  } finally {
    globalThis.fetch = previous;
  }
}

async function sessions() {
  const wire = await listenPgWire(host(null), { port: 0, hostname: "127.0.0.1", ssl: "off" });
  const connect = () => new pg.Client({ host: "127.0.0.1", port: wire.port, database: "demo", user: "app", password: "local" });
  const a = connect(), b = connect();
  try {
    await a.connect();
    await b.connect();
    await a.query("set application_name='first'; create temp table local_demo(x int); insert into local_demo values (5)");
    const settings = (await b.query("show application_name")).rows;
    const temp = await b.query("select * from local_demo").then(r => r.rows, error);
    report("S1", { settings, temp });
  } finally {
    await Promise.allSettled([a.end(), b.end()]);
    wire.stop();
  }
}

const probes = { snapshot, takeover, duplicate, historical, interrupted, http, lostResponse, sessions };
const selected = process.argv[2] as keyof typeof probes | undefined;
if (selected) {
  if (!Object.hasOwn(probes, selected)) throw new Error("Unknown probe");
  await probes[selected]();
  // Discard the in-memory host without a final snapshot, as on process loss.
  process.exit(0);
}
// Separate processes keep WASM memory bounded and isolate the mock transport.
for (const name of Object.keys(probes)) {
  const p = Bun.spawn([process.execPath, import.meta.path, name], { stdout: "inherit", stderr: "inherit", timeout: 60000 });
  if (await p.exited !== 0) throw new Error(name + " failed to run");
}
