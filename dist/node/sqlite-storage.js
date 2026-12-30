import { existsSync } from "node:fs";
import { openSqlite } from "./sqlite.js";
/** A SQLite file with the same synchronous surface as Durable Object storage. ":memory:" for ephemeral. */
export function sqliteStorage(path = ":memory:") {
    const db = openSqlite(path);
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    let depth = 0;
    return {
        db,
        sql: {
            exec(q, ...b) {
                const stmt = db.query(q);
                const rows = /^\s*(SELECT|WITH|PRAGMA)/i.test(q) ? stmt.all(...b) : (stmt.run(...b), []);
                return { toArray: () => rows };
            },
        },
        transactionSync(fn) {
            if (depth > 0) {
                depth++;
                try {
                    return fn();
                }
                finally {
                    depth--;
                }
            }
            depth++;
            db.exec("BEGIN");
            try {
                const r = fn();
                db.exec("COMMIT");
                return r;
            }
            catch (e) {
                db.exec("ROLLBACK");
                throw e;
            }
            finally {
                depth--;
            }
        },
        dropAll() {
            for (const r of db.query(`SELECT name FROM sqlite_master WHERE type='table'`).all()) {
                db.exec(`DROP TABLE IF EXISTS "${r.name}"`);
            }
            // A retired preview will never reuse its tenant file's free pages.
            if (path !== ":memory:")
                db.exec("VACUUM; PRAGMA wal_checkpoint(TRUNCATE)");
        },
    };
}
/** Is there a database in this file? Unless that can't be told otherwise, reads it without creating or locking anything. */
export function holdsDatabase(path) {
    if (!existsSync(path))
        return false;
    // macOS's SQLite, which Bun uses, can't open a file read-only after another one closed it cleanly.
    return holds(path, true) ?? holds(path, false) ?? true;
}
function holds(path, readonly) {
    let db;
    try {
        db = openSqlite(path, { readonly });
        const n = db.query("SELECT count(*) n FROM (SELECT 1 FROM fs_node LIMIT 2)").get();
        return n.n > 1; // the root directory alone is an empty file system
    }
    catch (e) {
        if (/unable to open/.test(String(e)))
            return null;
        // No table: nothing was ever stored. Anything else (locked, damaged) is not ours to judge.
        return !/no such table/.test(String(e));
    }
    finally {
        db?.close();
    }
}
