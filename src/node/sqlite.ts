import { createRequire } from "node:module";

/** SQLite on either runtime: bun:sqlite in Bun, node:sqlite in Node 22.13 and later. */
export interface Sqlite {
  exec(sql: string): void;
  /** Prepared once per text. */
  query(sql: string): Statement;
  close(): void;
}
export interface Statement {
  all(...bind: any[]): unknown[];
  /** The first row, or null. */
  get(...bind: any[]): any;
  run(...bind: any[]): { changes: number | bigint };
}

const load = createRequire(import.meta.url);
/** Statements kept per database. The engine uses a few dozen fixed texts. */
const PREPARED = 200;

/** Node stores every number as REAL (5 becomes 5.0) and older versions refuse booleans and undefined. */
const bind = (v: any) =>
  typeof v === "number" ? (Number.isSafeInteger(v) ? BigInt(v) : v) : typeof v === "boolean" ? BigInt(v) : v === undefined ? null : v;

/** Node before 26 warns that its SQLite is experimental, in every thread. */
function nodeSqlite() {
  const warn = process.emitWarning;
  process.emitWarning = () => {};
  try {
    return load("node:sqlite") as typeof import("node:sqlite");
  } finally {
    process.emitWarning = warn;
  }
}

export function openSqlite(path: string, o: { readonly?: boolean } = {}): Sqlite {
  if (process.versions.bun) {
    const { Database } = load("bun:sqlite") as typeof import("bun:sqlite");
    return new Database(path, o.readonly ? { readonly: true } : { create: true }) as unknown as Sqlite;
  }
  const { DatabaseSync } = nodeSqlite();
  // Bun leaves foreign keys to a PRAGMA; Node turns them on.
  const db = new DatabaseSync(path, { readOnly: !!o.readonly, enableForeignKeyConstraints: false });
  let open = true;
  const prepared = new Map<string, Statement>();
  return {
    exec: (sql) => void db.exec(sql),
    query(sql) {
      let s = prepared.get(sql);
      if (!s) {
        const stmt = db.prepare(sql);
        s = { all: (...b) => stmt.all(...b.map(bind)), get: (...b) => stmt.get(...b.map(bind)) ?? null, run: (...b) => stmt.run(...b.map(bind)) };
        if (prepared.size >= PREPARED) prepared.delete(prepared.keys().next().value!);
        prepared.set(sql, s);
      }
      return s;
    },
    close() {
      if (open) db.close();
      open = false;
    },
  };
}
