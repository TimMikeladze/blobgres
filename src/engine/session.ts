import type { PGlite } from "@electric-sql/pglite";
import { topLevelCommands } from "../server/sql";

/**
 * Settings of one user of the shared Postgres session (a pgwire connection, or HTTP). Postgres
 * keeps settings per session and a database has one session here, so each user's are put in
 * place when it takes its turn: `SET search_path` on one connection does not reach another.
 */
export interface SessionOwner {
  /** Settings that differ from the server's defaults, as of the owner's last turn. */
  settings?: Map<string, string>;
  /** Settings sent at startup: RESET returns to these, not to the server's defaults. */
  startup?: Map<string, string>;
}

const SETTINGS = /^(?:set|reset|discard|do|call)\b(?!\s+(?:local|transaction|constraints)\b)/i;
const SET_CONFIG = /\bset_config\s*\(/i;
const QUICK = /\b(?:set|reset|discard|do|call|set_config)\b/i;

/** Could this SQL change session settings? */
export function touchesSettings(sql: string): boolean {
  return QUICK.test(sql) && (SET_CONFIG.test(sql) || topLevelCommands(sql).some((s) => SETTINGS.test(s)));
}

/** Names like `app.user_id`, which pg_settings does not list. */
function customNames(sql: string): string[] {
  const out: string[] = [];
  const re = /\bset\s+(?:session\s+)?([a-z_][\w$]*\.[a-z_][\w$.]*)|\bset_config\s*\(\s*'([a-z_][\w$]*\.[a-z_][\w$.]*)'/gi;
  for (const m of sql.matchAll(re)) out.push((m[1] ?? m[2]).toLowerCase());
  return out;
}

const MS: Record<string, number> = { us: 0.001, ms: 1, s: 1000, min: 60_000, h: 3_600_000, d: 86_400_000 };
/** The two timeouts that run while Postgres is waiting for the client, in ms (as SHOW prints them: "5s", "0"). */
export function idleTimeouts(owner: SessionOwner) {
  const ms = (name: string) => {
    const m = /^(\d+)(us|ms|s|min|h|d)?$/.exec(owner.settings?.get(name) ?? "");
    return m ? Number(m[1]) * MS[m[2] ?? "ms"] : 0;
  };
  return { transaction: ms("idle_in_transaction_session_timeout"), session: ms("idle_session_timeout") };
}

/** Applied last, in this order: they can take away the right to change the others. */
const IDENTITY = ["session_authorization", "role"];

const READ = `
  select name k, pg_catalog.current_setting(name) v from pg_catalog.pg_settings where source = 'session' and context <> 'internal'
  union all select 'session_authorization', pg_catalog.current_setting('session_authorization') where session_user <> $2
  union all select 'role', pg_catalog.current_setting('role') where pg_catalog.current_setting('role') <> 'none'
  union all select n, pg_catalog.current_setting(n, true) from pg_catalog.unnest($1::text[]) n
    where coalesce(pg_catalog.current_setting(n, true), '') <> ''`;

export class SessionSettings {
  private at: { pg: PGlite; owner: SessionOwner } | null = null;
  private readonly custom = new Set<string>();

  /** The Postgres instance is gone, and its settings with it. */
  forget() {
    this.at = null;
  }

  /** Give `owner` the session: undo the previous owner's settings and put its own in place. */
  async enter(pg: PGlite, owner: SessionOwner) {
    const at = this.at;
    if (at?.pg === pg && at.owner === owner) return;
    this.at = null; // unknown until done
    // A new instance starts with settings of PGlite's own (search_path = public): undo those too.
    if (at?.pg !== pg || at.owner.settings?.size) await pg.exec("RESET SESSION AUTHORIZATION; RESET ROLE; RESET ALL");
    if (owner.settings?.size) await this.apply(pg, owner.settings);
    this.at = { pg, owner };
  }

  /** After SQL that may have changed settings (outside a transaction): note the owner's. */
  async note(pg: PGlite, owner: SessionOwner, sql: string) {
    for (const n of customNames(sql)) if (this.custom.size < 500) this.custom.add(n);
    let now = await this.read(pg);
    const lost = [...(owner.startup ?? [])].filter(([k]) => !now.has(k));
    if (lost.length) {
      await this.apply(pg, new Map(lost));
      now = await this.read(pg);
    }
    owner.settings = now;
  }

  /** Apply startup settings one by one; the first invalid one throws Postgres's error. */
  async start(pg: PGlite, owner: SessionOwner, settings: Record<string, string>) {
    const given = new Map(Object.entries(settings));
    try {
      for (const [k, v] of given) {
        if (k.includes(".")) this.custom.add(k);
        await pg.query("select pg_catalog.set_config($1, $2, false)", [k, v]);
      }
    } finally {
      // Also after a failure, so that the next owner's turn undoes what was applied.
      owner.settings = await this.read(pg);
    }
    owner.startup = new Map([...given].filter(([k]) => owner.settings!.has(k)));
  }

  private async read(pg: PGlite) {
    const { rows } = await pg.query<{ k: string; v: string }>(READ, [[...this.custom], "postgres"]);
    return new Map(rows.map((r) => [r.k, r.v]));
  }

  private async apply(pg: PGlite, settings: Map<string, string>) {
    const plain = [...settings].filter(([k]) => !IDENTITY.includes(k));
    const last = IDENTITY.filter((k) => settings.has(k)).map((k): [string, string] => [k, settings.get(k)!]);
    for (const [k, v] of [...plain, ...last]) {
      await pg.query("select pg_catalog.set_config($1, $2, false)", [k, v]).catch((e) =>
        console.warn(`[blobgres] could not restore setting ${k}`, String(e?.message ?? e)));
    }
  }
}
