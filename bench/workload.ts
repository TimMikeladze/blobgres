/**
 * An app's load on one database: seed a users/posts/comments/docs schema, then run a request mix
 * closed-loop at a few concurrencies and open-loop at the profile's peak rate. See docs/workloads.md.
 *   bun bench/workload.ts <url> <token> [--profile hobby|medium|tiny] [--db name] [--keep] [--skip-seed | --finish-seed]
 *     [--seconds 20] [--conc 1,4,16] [--rate 5] [--docs N]
 */
import { PROFILES, workload } from "./mix";

const argv = process.argv.slice(2);
const flag = (k: string, d?: string) => {
  const i = argv.indexOf(`--${k}`);
  return i < 0 ? d : argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : "1";
};
const [url = "http://127.0.0.1:8787", token = "dev-token"] = argv.filter((a, i) => !a.startsWith("--") && !argv[i - 1]?.startsWith("--"));

const profileName = (flag("profile", "hobby") ?? "hobby") as keyof typeof PROFILES;
const p = { ...PROFILES[profileName] };
if (flag("docs")) p.docs = Number(flag("docs"));
const seconds = Number(flag("seconds", "20"));
const concs = (flag("conc", "1,4,16") ?? "").split(",").filter(Boolean).map(Number);
const rate = Number(flag("rate", String(p.rate)));
const db = flag("db", `wl-${profileName}-${Date.now()}`)!;
const log = (o: Record<string, unknown>) => console.log(JSON.stringify(o));
const w = workload({ url, token, db, profile: p, log });

log({ url, db, profile: profileName, ...p, seconds, concs, rate });
if (argv.includes("--finish-seed")) await w.finish();
else if (!argv.includes("--skip-seed")) await w.seed();
await w.ready();
await w.status("after seed");
for (const c of concs) await w.closedLoop(c, seconds);
if (rate > 0) await w.openLoop(rate, seconds);
await w.status("after load");
await w.statements();
if (!argv.includes("--keep")) await w.tenant.destroy();
