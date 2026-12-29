import { Database } from "bun:sqlite";
import type { BlobStore } from "../replication/blobstore";

// A persistent bucket for the local CLI. Independent machines need an external object store.
export class LocalStore implements BlobStore {
  readonly db: Database;
  constructor(path: string) {
    this.db = new Database(path, { create: true });
    this.db.exec(`PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS objects(key TEXT PRIMARY KEY, body BLOB NOT NULL, etag TEXT NOT NULL, modified INTEGER NOT NULL)`);
  }

  async get(key: string) {
    return this.db.query<{ body: Uint8Array; etag: string }, [string]>("SELECT body,etag FROM objects WHERE key=?").get(key);
  }

  async getRange(key: string, offset: number, length: number) {
    return this.db.query<{ b: Uint8Array }, [number, number, string]>(
      "SELECT substr(body,?,?) b FROM objects WHERE key=?",
    ).get(offset + 1, length, key)?.b ?? null;
  }

  async put(key: string, body: Uint8Array, cond?: { ifMatch?: string; ifNoneMatch?: "*" }) {
    const etag = crypto.randomUUID();
    const now = Date.now();
    const result = cond?.ifMatch !== undefined
      ? this.db.query("UPDATE objects SET body=?,etag=?,modified=? WHERE key=? AND etag=?").run(body, etag, now, key, cond.ifMatch)
      : this.db.query(`INSERT OR ${cond?.ifNoneMatch ? "IGNORE" : "REPLACE"} INTO objects VALUES(?,?,?,?)`).run(key, body, etag, now);
    return result.changes ? etag : null;
  }

  async list(prefix: string) {
    return this.db.query<{ key: string; lastModified: number }, [string, string]>(
      "SELECT key,modified lastModified FROM objects WHERE key>=? AND key<? ORDER BY key",
    ).all(prefix, prefix + "\u{10ffff}");
  }

  async delete(keys: string[]) {
    this.db.transaction(() => {
      for (const k of keys) this.db.query("DELETE FROM objects WHERE key=?").run(k);
    })();
  }
}
