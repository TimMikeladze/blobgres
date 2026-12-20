import { Database } from "bun:sqlite";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const kinds = ["database", "branch", "template", "snapshot", "preview", "workspace"] as const;
export interface Entry {
  name: string;
  id: string;
  kind: typeof kinds[number];
  parent: string | null;
  parentId: string | null;
  version: number | null;
  createdAt: string;
  expiresAt: string | null;
  state: "ready" | "creating" | "expired" | "deleting" | "error";
  error: string | null;
  storedBytes: number | null;
  databaseBytes: number | null;
  verifiedAt: string | null;
  queries: number;
  errors: number;
  avgMs: number | null;
  lastQueryAt: string | null;
  requestId: string;
  spec: string;
}

export class Problem extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function validName(value: unknown): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value))
    throw new Problem(400, "Invalid database name");
  return value;
}

export function duration(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 315360000)
    throw new Problem(400, "ttlSeconds must be between 1 and 315360000");
  return value;
}

const digest = (s: string) => createHash("sha256").update(s).digest();
export const expired = (d: Entry, now = Date.now()) => !!d.expiresAt && Date.parse(d.expiresAt) <= now;
export const readonly = (d: Entry) => d.kind === "snapshot" || d.kind === "template";

export class Catalog {
  readonly db: Database;
  private readonly admin: Buffer;

  constructor(file: string, token: string) {
    if (!token) throw new Error("A management token is required");
    this.admin = digest(token);
    this.db = new Database(file, { create: true });
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS databases(
        id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, kind TEXT NOT NULL, parent TEXT, parentId TEXT, version INTEGER,
        createdAt TEXT NOT NULL, expiresAt TEXT, state TEXT NOT NULL, error TEXT, storedBytes INTEGER, databaseBytes INTEGER,
        verifiedAt TEXT, queries INTEGER NOT NULL DEFAULT 0, errors INTEGER NOT NULL DEFAULT 0, avgMs REAL, lastQueryAt TEXT,
        requestId TEXT UNIQUE NOT NULL, spec TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS grants(
        id TEXT PRIMARY KEY, db TEXT REFERENCES databases(id) ON DELETE CASCADE, hash BLOB UNIQUE NOT NULL, expiresAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events(at TEXT NOT NULL, db TEXT NOT NULL, action TEXT NOT NULL, detail TEXT);
      CREATE TABLE IF NOT EXISTS migrations(db TEXT, name TEXT, hash TEXT NOT NULL, appliedAt TEXT NOT NULL, PRIMARY KEY(db,name));
      CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS verification(db TEXT PRIMARY KEY REFERENCES databases(id) ON DELETE CASCADE,
        version INTEGER NOT NULL, tables INTEGER NOT NULL, rows TEXT NOT NULL, objects INTEGER, legacyPacks INTEGER);
      CREATE TABLE IF NOT EXISTS checks(id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS restores(requestId TEXT PRIMARY KEY, source TEXT, requested TEXT, selected TEXT);
      CREATE TABLE IF NOT EXISTS retired(requestId TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS policies(db TEXT PRIMARY KEY REFERENCES databases(id) ON DELETE CASCADE,
        intervalSeconds INTEGER, retainSeconds INTEGER, due INTEGER);`);
  }

  isAdmin(token: string) {
    return !!token && timingSafeEqual(this.admin, digest(token));
  }

  authorized(token: string, d: Entry) {
    if (!token || d.state !== "ready" || expired(d) || readonly(d)) return false;
    return this.isAdmin(token) || !!this.db.query("SELECT 1 FROM grants WHERE db=? AND hash=? AND expiresAt>?")
      .get(d.id, digest(token), new Date().toISOString());
  }

  grant(d: Entry, seconds: number) {
    if (readonly(d)) throw new Problem(409, "Fork the saved copy before using SQL");
    const id = crypto.randomUUID(), token = "bg." + randomBytes(32).toString("base64url");
    const expiresAt = new Date(Math.min(Date.now() + duration(seconds) * 1000, d.expiresAt ? Date.parse(d.expiresAt) : Infinity)).toISOString();
    this.db.query("INSERT INTO grants VALUES(?,?,?,?)").run(id, d.id, digest(token), expiresAt);
    this.event(d.id, "grant", id);
    return { id, token, expiresAt };
  }

  event(id: string, action: string, detail: string | null = null) {
    this.db.query("INSERT INTO events VALUES(?,?,?,?)").run(new Date().toISOString(), id, action, detail);
  }

  find(name: string) {
    return this.db.query<Entry, [string]>("SELECT * FROM databases WHERE name=?").get(validName(name));
  }

  get(name: string, requireReady = true) {
    const d = this.find(name);
    if (!d) throw new Problem(404, "Database not found");
    if (requireReady && (d.state !== "ready" || expired(d))) throw new Problem(409, "Database is not active");
    return d;
  }

  list() {
    return this.db.query<Entry, []>("SELECT * FROM databases ORDER BY createdAt DESC, name").all();
  }

  record(d: Entry, ms: number, failed: boolean) {
    this.db.query(`UPDATE databases SET avgMs=(coalesce(avgMs,0)*queries+?)/(queries+1),
      queries=queries+1,errors=errors+?,lastQueryAt=? WHERE id=?`).run(ms, Number(failed), new Date().toISOString(), d.id);
  }

  retire(d: Entry) {
    this.db.transaction(() => {
      this.db.query("INSERT OR IGNORE INTO retired VALUES(?)").run(d.requestId);
      this.db.query("DELETE FROM databases WHERE id=?").run(d.id);
      this.event(d.id, "removed", d.name);
    })();
  }
}
