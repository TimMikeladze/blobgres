import type { PGlite } from "@electric-sql/pglite";
import { quoteIdent } from "./notify";

/**
 * Autovacuum. Postgres runs it in background processes, which this build does not have, so
 * the engine picks tables by the same rules (autovacuum_* settings and storage parameters) and
 * runs VACUUM and ANALYZE itself between requests.
 */

/** Dead and modified row counts not yet cleaned up, per table: Postgres keeps them in memory only. */
export type Carried = Record<string, { dead: number; mod: number; ins: number }>;

interface Row {
  oid: string;
  schema: string;
  name: string;
  tuples: number;
  dead: number;
  mod: number;
  ins: number;
  toast_tuples: number;
  toast_dead: number;
  age: number;
  opts: string[] | null;
}

const TABLES = `
  select c.oid::text oid, n.nspname::text schema, c.relname::text as name, greatest(c.reltuples, 0)::float8 tuples,
    coalesce(s.n_dead_tup, 0)::float8 dead, coalesce(s.n_mod_since_analyze, 0)::float8 mod, coalesce(s.n_ins_since_vacuum, 0)::float8 ins,
    greatest(t.reltuples, 0)::float8 toast_tuples, coalesce(pg_catalog.pg_stat_get_dead_tuples(t.oid), 0)::float8 toast_dead,
    pg_catalog.age(c.relfrozenxid)::float8 age, c.reloptions::text[] opts
  from pg_catalog.pg_class c
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  left join pg_catalog.pg_stat_all_tables s on s.relid = c.oid
  left join pg_catalog.pg_class t on t.oid = c.reltoastrelid
  where c.relkind in ('r', 'm') and c.relpersistence <> 't'`;

const SETTINGS = `
  select name, setting from pg_catalog.pg_settings where name in ('autovacuum', 'track_counts', 'autovacuum_vacuum_threshold',
    'autovacuum_vacuum_scale_factor', 'autovacuum_vacuum_max_threshold', 'autovacuum_vacuum_insert_threshold',
    'autovacuum_vacuum_insert_scale_factor', 'autovacuum_analyze_threshold', 'autovacuum_analyze_scale_factor', 'autovacuum_freeze_max_age')`;

export interface VacuumTask {
  oid: string;
  table: string;
  sql: string;
}

/**
 * Tables that are due, most dead rows first, and the counts to carry over a restart. `carried` is
 * what was stored before this Postgres instance started.
 */
export async function dueTables(pg: PGlite, carried: Carried): Promise<{ tasks: VacuumTask[]; counts: Carried }> {
  const conf = Object.fromEntries((await pg.query<{ name: string; setting: string }>(SETTINGS)).rows.map((r) => [r.name, r.setting]));
  if (conf.autovacuum === "off" || conf.track_counts === "off") return { tasks: [], counts: {} };
  // A backend holds its counts back for up to a second, and would lose them with the instance.
  await pg.query("select pg_catalog.pg_stat_force_next_flush()");
  const { rows } = await pg.query<Row>(TABLES);
  const counts: Carried = {};
  const due: (VacuumTask & { dead: number })[] = [];
  for (const r of rows) {
    const o = Object.fromEntries((r.opts ?? []).map((x) => [x.slice(0, x.indexOf("=")), x.slice(x.indexOf("=") + 1)]));
    // A clean shutdown keeps Postgres's own counts, which then include what was carried.
    const was = carried[r.oid];
    const add = (now: number, before = 0) => (now >= before ? now : now + before);
    const dead = add(r.dead, was?.dead), mod = add(r.mod, was?.mod), ins = add(r.ins, was?.ins);
    if (dead || mod || ins) counts[r.oid] = { dead, mod, ins };
    const num = (k: string) => Number(o[`autovacuum_${k}`] ?? conf[`autovacuum_${k}`]);
    const limit = (t: string, f: string, tuples = r.tuples) => num(t) + num(f) * tuples;
    const cap = num("vacuum_max_threshold");
    const deadLimit = (tuples: number) => {
      const n = limit("vacuum_threshold", "vacuum_scale_factor", tuples);
      return cap >= 0 ? Math.min(n, cap) : n;
    };
    const freeze = r.age > num("freeze_max_age");
    const off = /^(off|false|no|0)$/i.test(o.autovacuum_enabled ?? "");
    const vacuum =
      freeze ||
      (!off &&
        (dead > deadLimit(r.tuples) ||
          r.toast_dead > deadLimit(r.toast_tuples) ||
          (num("vacuum_insert_threshold") >= 0 && ins > limit("vacuum_insert_threshold", "vacuum_insert_scale_factor"))));
    const analyze = !off && mod > limit("analyze_threshold", "analyze_scale_factor") && r.schema !== "pg_catalog";
    if (!vacuum && !analyze) continue;
    const table = `${quoteIdent(r.schema)}.${quoteIdent(r.name)}`;
    due.push({ oid: r.oid, table, dead: dead + r.toast_dead, sql: vacuum ? `VACUUM${analyze ? " (ANALYZE)" : ""} ${table}` : `ANALYZE ${table}` });
  }
  due.sort((a, b) => b.dead - a.dead);
  return { tasks: due.map(({ dead: _, ...t }) => t), counts };
}
