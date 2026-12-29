import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { DOStorageFS } from "../src/fs/do-storage-fs";
import { bunSqliteStorage } from "../src/node/sqlite-storage";
import { Interrupts, localFlags, requestCancel } from "../src/wasm/interrupts";
import { Suspension } from "../src/wasm/suspend";

/**
 * The Workers build of Postgres under a clock like Cloudflare's: it leaves out the time spent
 * computing, moves on by the length of a timer that was waited for, and catches up with the real
 * time only now and then. (Local workerd's clock is right all the time, so e2e-client.test.ts
 * doesn't cover this.)
 */
test("suspended queries: timeouts, sleeping and cancel requests with a clock that leaves out computing", async () => {
  const real = { now: Date.now, setTimeout: globalThis.setTimeout };
  const load = (f: string) => WebAssembly.compile(readFileSync(join(import.meta.dir, "../src/wasm/generated", f)));
  const flags = localFlags();
  const suspension = new Suspension(await load("trampolines.wasm"));
  const interrupts = new Interrupts(flags, suspension);
  const fs = new DOStorageFS(bunSqliteStorage(":memory:") as any);
  interrupts.attach(fs, await load("pglite.wasm"));
  const pg = await PGlite.create({ fs });
  suspension.attach(pg);
  let clock = real.now();
  let turns = 0;
  let caughtUp = real.now();
  /** The longest the thread was busy without letting events in. */
  let longest = 0;
  let turned = performance.now();
  Date.now = () => clock;
  globalThis.setTimeout = ((f: () => void, ms: number) =>
    (longest = Math.max(longest, performance.now() - turned), real.setTimeout(() => {
      turned = performance.now();
      // Never ahead, whoever else has timers running (leftovers of other tests do).
      clock = Math.max(clock, Math.min(real.now(), clock + (ms ?? 0)));
      if (real.now() - caughtUp > 1000) clock = caughtUp = real.now();
      turns++;
      f();
    }, ms))) as typeof setTimeout;
  const run = async (sql: string) => {
    clock = Math.max(clock, real.now());
    const t = (turned = performance.now());
    interrupts.begin(7);
    const r = await pg.exec(sql).then((r) => r.at(-1)!.rows, (e) => `${e.code} ${e.message}`);
    interrupts.end();
    return { r, ms: performance.now() - t };
  };
  try {
    const timeout = "57014 canceling statement due to statement timeout";
    const slow = "select count(*) from generate_series(1, 2000000000)";
    await run("create table t(a int primary key, b text); insert into t select g, md5(g::text) from generate_series(1, 50000) g");
    await run("set statement_timeout = 300");
    for (const sql of [
      slow,
      "select pg_sleep(20)",
      "do $$ begin loop end loop; end $$",
      "do $$ begin loop begin perform 1/0; exception when others then null; end; end loop; end $$",
      "select count(*) from t a, t b where a.b || b.b = 'x'",
    ]) {
      const { r, ms } = await run(sql);
      expect([sql, r]).toEqual([sql, timeout]);
      expect(ms).toBeGreaterThan(200);
      expect(ms).toBeLessThan(2500); // late, by what the clock is behind
    }
    await run("set statement_timeout = 0");
    const slept = await run("select pg_sleep(0.4)");
    expect(slept.ms).toBeGreaterThan(300);
    expect(slept.ms).toBeLessThan(1500);
    real.setTimeout(() => requestCancel(flags, 7), 200);
    const cancelled = await run(slow);
    expect(cancelled.r).toBe("57014 canceling statement due to user request");
    expect(cancelled.ms).toBeLessThan(1000);
    expect(longest).toBeLessThan(700); // requests, and cancel requests, wait no longer than this
    // Nothing is lost or mixed up in a result that comes in pieces, across suspensions and errors.
    turns = 0;
    const { r } = await run("select a, repeat(b, 20) b, (select count(*)::int from generate_series(1, 200)) c from t order by b, a");
    expect(turns).toBeGreaterThan(0);
    const rows = r as { a: number; b: string; c: number }[];
    expect(rows.length).toBe(50000);
    const { rows: md5 } = await pg.query<{ a: number; b: string }>("select a, b from t");
    const want = new Map(md5.map((x) => [x.a, x.b.repeat(20)]));
    expect(rows.every((x) => x.c === 200 && want.get(x.a) === x.b)).toBe(true);
    // A short query is not suspended at all.
    turns = 0;
    expect((await run("select count(*)::int n from t")).r as unknown).toEqual([{ n: 50000 }]);
    expect((await run("select 1/0")).r).toBe("22012 division by zero");
    expect((await run("select 1 a")).r as unknown).toEqual([{ a: 1 }]);
    expect(turns).toBeLessThan(20);
  } finally {
    Date.now = real.now;
    globalThis.setTimeout = real.setTimeout;
    await pg.close();
  }
}, 60_000);
