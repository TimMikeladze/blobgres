import { createHash } from "node:crypto";
import { createClient, type ClientOptions, type TenantClient } from "../client/index";
import { Catalog, duration, expired, kinds, Problem, readonly, validName, type Entry } from "./catalog";
import { checkBackup } from "../replication/integrity";
import type { BlobStore } from "../replication/blobstore";
import type { History } from "../types";
import { diff, scan, tables } from "./schema";
import { statementCount } from "../server/sql";
import { nonFinite } from "../server/encoding";
import { EVENT_STREAM_HEADERS } from "../engine/events";

export interface Options {
  upstream: ClientOptions;
  token: string;
  file: string;
  store?: Pick<BlobStore, "get">;
  maxDatabases?: number;
  maxConcurrent?: number;
  maxPerDatabase?: number;
  maxBodyBytes?: number;
}

const message = (e: unknown) => e instanceof Error ? e.message : "Operation failed";
const checked = (n: number) => {
  if (!Number.isSafeInteger(n) || n < 1) throw new Error("Limits must be positive integers");
  return n;
};
const STUDIO_ROWS = 1000;
const stamp = () => new Date().toISOString();
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
type Body = Record<string, any>;
/** What a grant may GET; the rest of its routes are POSTs. */
const READS = new Set(["status", "history"]);

function restoreTime(at: unknown) {
  if (at === "yesterday") return Date.now() - 86400000;
  const iso = /^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;
  const match = typeof at === "string" && iso.exec(at);
  const time = match ? Date.parse(match[0]) : NaN;
  if (!match || !Number.isFinite(time) || new Date(match[1]).toISOString().slice(0, 10) !== match[1] || time > Date.now())
    throw new Problem(400, "Expected a retained version, UTC date or past ISO timestamp with a time zone");
  return time;
}

function displayed(d: Entry): Entry {
  return d.state === "ready" && expired(d) ? { ...d, state: "expired" } : d;
}

export class Management {
  readonly catalog: Catalog;
  readonly limits;
  private readonly clients;
  private active = 0;
  private readonly users = new Map<string, number>();
  private readonly creating = new Set<string>();
  private sweeping = false;
  private checking = new Set<string>();
  private readonly sessions = new Map<() => void, () => boolean>();

  constructor(readonly options: Options) {
    if (!options.upstream.token || options.token === options.upstream.token) throw new Error("Use separate upstream and management tokens");
    this.limits = {
      maxDatabases: checked(options.maxDatabases ?? 100),
      maxConcurrent: checked(options.maxConcurrent ?? 8),
      maxPerDatabase: checked(options.maxPerDatabase ?? 4),
      maxBodyBytes: checked(options.maxBodyBytes ?? 2 ** 20),
    };
    this.catalog = new Catalog(options.file, options.token);
    const { db } = this.catalog;
    const backend = options.store ? "embedded" : new URL(options.upstream.url).href.replace(/\/+$/, "");
    db.query("INSERT OR IGNORE INTO settings VALUES('backend',?)").run(backend);
    if (!db.query("SELECT 1 FROM settings WHERE key='backend' AND value=?").get(backend)) {
      db.close();
      throw new Error("Catalog belongs to a different upstream. Check BLOBGRES_UPSTREAM and BLOBGRES_CATALOG_DIR");
    }
    this.clients = createClient(options.upstream);
  }

  private client(d: Entry) { return this.clients.tenant(d.id); }

  // Include pgwire sessions in admission and keep their backing database alive while in use.
  reserve(id: string) {
    const n = this.users.get(id) ?? 0;
    if (this.active >= this.limits.maxConcurrent || n >= this.limits.maxPerDatabase)
      throw new Problem(429, "Concurrency quota reached");
    this.active++;
    this.users.set(id, n + 1);
    return () => {
      this.active--;
      const left = this.users.get(id)! - 1;
      if (left) this.users.set(id, left);
      else this.users.delete(id);
    };
  }

  session(d: Entry, token: string, close: () => void) {
    if (!this.catalog.authorized(token, d)) throw new Problem(401, "Invalid database credential");
    const release = this.reserve(d.id);
    const valid = () => {
      const current = this.catalog.find(d.name);
      return current?.id === d.id && this.catalog.authorized(token, current);
    };
    this.sessions.set(close, valid);
    return { valid, release: () => { if (this.sessions.delete(close)) release(); } };
  }

  checkSessions() {
    for (const [close, valid] of this.sessions) if (!valid()) close();
  }

  private async use<T>(d: Entry, fn: (db: TenantClient) => Promise<T>) {
    const release = this.reserve(d.id);
    try { return await fn(this.client(d)); }
    finally { release(); }
  }

  private async refresh(d: Entry) {
    const status = await this.client(d).status();
    this.catalog.db.query("UPDATE databases SET storedBytes=?,databaseBytes=coalesce(?,databaseBytes) WHERE id=?").run(status.storedBytes, status.databaseBytes, d.id);
    return status;
  }

  async create(body: Body) {
    const name = validName(body.name);
    const from = body.from == null ? null : validName(body.from);
    const kind = body.kind ?? (from ? "branch" : "database");
    if (!kinds.includes(kind) || (kind === "database") !== !from || name === from)
      throw new Problem(400, "Provide a distinct source for branches, snapshots, templates, previews and workspaces");
    const ttl = body.ttlSeconds == null ? (["preview", "workspace"].includes(kind) ? 86400 : null) : duration(body.ttlSeconds);
    const requestId = body.requestId ?? crypto.randomUUID();
    if (typeof requestId !== "string" || !requestId || requestId.length > 200) throw new Problem(400, "Invalid requestId");
    const at = body.at ?? null;
    if (at !== null && (!from || !Number.isSafeInteger(at) || at < 0)) throw new Problem(400, "Expected a source version");
    const spec = JSON.stringify({ name, from, at, ttl, kind });
    const { db } = this.catalog;
    let d = db.query<Entry, [string]>("SELECT * FROM databases WHERE requestId=?").get(requestId);
    if (d && d.spec !== spec) throw new Problem(409, "Request ID already used for a different operation");
    if (d && body.sourceId !== undefined && d.parentId !== body.sourceId) throw new Problem(409, "Source identity changed");
    if (d?.state === "ready" && !expired(d)) return d;
    if (d && (expired(d) || !["creating", "error"].includes(d.state))) throw new Problem(410, "Lease expired");
    if (this.creating.has(name)) throw new Problem(409, "Creation in progress");
    if (db.query("SELECT 1 FROM retired WHERE requestId=?").get(requestId)) throw new Problem(410, "Database has been retired");
    const parent = from ? this.catalog.get(from) : null;
    if (kind === "preview" && parent?.kind !== "template") throw new Problem(409, "Previews require a template");
    if (body.sourceId !== undefined && parent?.id !== body.sourceId) throw new Problem(409, "Source identity changed");
    if (d && d.parentId !== (parent?.id ?? null)) throw new Problem(409, "Source identity changed");
    if (!d) {
      if (this.catalog.find(name)) throw new Problem(409, "Database name already in use");
      if (this.catalog.list().length >= this.limits.maxDatabases) throw new Problem(429, "Database quota reached");
      const id = "bg_" + crypto.randomUUID();
      const expires = ttl ? new Date(Date.now() + ttl * 1000).toISOString() : null;
      db.query(`INSERT INTO databases(id,name,kind,parent,parentId,createdAt,expiresAt,state,requestId,spec)
              VALUES(?,?,?,?,?,?,?,'creating',?,?)`).run(id, name, kind, from, parent?.id ?? null, stamp(), expires, requestId, spec);
      d = this.catalog.get(name, false);
    }
    const id = d.id;
    this.creating.add(name);
    try {
      if (parent && d.version === null) {
        const child = await this.use(parent, p => p.fork(id, { at: at ?? undefined, operationId: id }));
        db.query("UPDATE databases SET version=? WHERE id=?").run(child.version, id);
      }
      await this.use(d, async target => {
        await target.create();
        await target.query("select 1");
        if (readonly(d!)) await target.detach();
        else await target.replicate();
        await this.refresh(d!);
      });
      if (expired(d)) throw new Problem(410, "Lease expired during creation");
      db.query("UPDATE databases SET state='ready',createdAt=?,error=NULL WHERE id=?").run(stamp(), id);
      this.catalog.event(id, "created", name);
      return this.catalog.get(name, false);
    } catch (e) {
      db.query("UPDATE databases SET state='error',error=? WHERE id=?").run(message(e), id);
      throw e;
    } finally { this.creating.delete(name); }
  }

  private async remove(d: Entry) {
    if (this.creating.has(d.name) || this.users.has(d.id)) return;
    if (this.catalog.find(d.name)?.id !== d.id) return;
    this.catalog.db.query("UPDATE databases SET state='deleting' WHERE id=?").run(d.id);
    try {
      await this.use(d, db => db.destroy());
      this.catalog.retire(d);
    } catch (e) {
      this.catalog.db.query("UPDATE databases SET state='expired',error=? WHERE id=?").run(message(e), d.id);
      throw e;
    }
  }

  async sweep() {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      this.checkSessions();
      const { db } = this.catalog;
      db.query("DELETE FROM grants WHERE expiresAt<=?").run(stamp());
      for (const { id } of db.query<{id:string}, []>("SELECT id FROM checks").all()) {
        if (!this.checking.has(id)) await this.cleanCheck(id).catch(e => this.catalog.event(id, "cleanup failed", message(e)));
      }
      for (const d of this.catalog.list()) {
        if (expired(d) || d.state === "deleting" || d.state === "expired") {
          await this.remove(d).catch(e => this.catalog.event(d.id, "cleanup failed", message(e)));
          continue;
        }
        if (d.state !== "ready") continue;
        const policy = db.query<{intervalSeconds:number;retainSeconds:number;due:number}, [string, number]>(
          "SELECT * FROM policies WHERE db=? AND due<=?").get(d.id, Date.now());
        if (!policy) continue;
        const key = "auto-" + d.id + "-" + policy.due;
        try {
          await this.create({ name: key, requestId: key, from: d.name, kind: "snapshot", ttlSeconds: policy.retainSeconds });
          db.query("UPDATE policies SET due=? WHERE db=? AND due=?").run(Date.now() + policy.intervalSeconds * 1000, d.id, policy.due);
        } catch (e) {
          // A failed point can expire while the service is offline. Keep scheduling future points.
          if (e instanceof Problem && e.status === 410)
            db.query("UPDATE policies SET due=? WHERE db=? AND due=?").run(Date.now(), d.id, policy.due);
          this.catalog.event(d.id, "backup failed", message(e));
        }
      }
    } finally { this.sweeping = false; }
  }

  private snapshots(d: Entry) {
    return this.catalog.list()
      .filter(s => s.parentId === d.id && s.kind === "snapshot" && s.state === "ready" && !expired(s))
      .map(({ id, name, version, createdAt, expiresAt }) => ({ id, name, version, createdAt, expiresAt }));
  }

  private async restore(d: Entry, body: Body) {
    if (body.sourceId !== undefined && body.sourceId !== d.id) throw new Problem(409, "Source identity changed");
    const at = body.at;
    const requestId = body.requestId ?? crypto.randomUUID();
    const name = validName(body.name);
    const snapshotId = body.snapshotId;
    if ((at === undefined) === (snapshotId === undefined) || (snapshotId !== undefined && typeof snapshotId !== "string"))
      throw new Problem(400, "Specify exactly one of at or snapshotId");
    const requested = JSON.stringify({ at, name, snapshotId });
    const { db } = this.catalog;
    if (typeof requestId !== "string" || !requestId || requestId.length > 200) throw new Problem(400, "Invalid requestId");
    type Point = { from: string; id: string; at?: number; time: number | null };
    const saved = db.query<{ source:string; requested:string; selected:string }, [string]>("SELECT * FROM restores WHERE requestId=?");
    if (!saved.get(requestId)) {
      let point: Point | undefined;
      const snapshots: Point[] = this.snapshots(d).map(s => ({ from: s.name, id: s.id, time: Date.parse(s.createdAt) }));
      if (snapshotId !== undefined) {
        // Detached snapshots are usable when the original host or its HEAD is unavailable.
        point = snapshots.find(s => s.id === snapshotId);
      } else {
        const time = Number.isSafeInteger(at) ? null : restoreTime(at);
        const { versions } = await this.use(d, db => db.history());
        const choices: Point[] = versions.map(v => ({ from: d.name, id: d.id, at: v.hi, time: v.at ? Date.parse(v.at) : null }));
        if (time === null) point = choices.find(p => p.at === at);
        else point = [...choices, ...snapshots].filter(p => p.time !== null && p.time <= time).sort((a, b) => b.time! - a.time!)[0];
      }
      if (!point) throw new Problem(409, "No retained restore point for that version or time");
      db.query("INSERT OR IGNORE INTO restores VALUES(?,?,?,?)").run(requestId, d.id, requested, JSON.stringify(point));
    }
    const plan = saved.get(requestId)!;
    if (plan.source !== d.id || plan.requested !== requested) throw new Problem(409, "Restore request changed");
    const selected: Point = JSON.parse(plan.selected);
    const existing = this.catalog.find(name);
    if (existing?.requestId !== requestId && this.catalog.find(selected.from)?.id !== selected.id)
      throw new Problem(409, "Selected restore point no longer exists");
    const database = await this.create({ name, from: selected.from, sourceId: selected.id, at: selected.at, requestId });
    return { database, point: { source: selected.from, version: database.version,
      at: selected.time === null ? null : new Date(selected.time).toISOString() } };
  }

  private async cleanCheck(id: string) {
    await this.clients.tenant(id).destroy();
    this.catalog.db.query("DELETE FROM checks WHERE id=?").run(id);
  }

  private async verify(d: Entry) {
    const name = "verify-" + crypto.randomUUID();
    this.catalog.db.query("INSERT INTO checks VALUES(?)").run(name);
    this.checking.add(name);
    try {
      const copy = await this.client(d).fork(name, { operationId: name });
      const integrity = this.options.store ? await checkBackup(this.options.store, "tenants/" + name) : null;
      const tables = await scan(copy);
      const rows = tables.reduce((n, table) => n + BigInt(String(table.rows)), 0n);
      const { db } = this.catalog;
      db.transaction(() => {
        db.query("UPDATE databases SET verifiedAt=? WHERE id=?").run(stamp(), d.id);
        db.query("INSERT OR REPLACE INTO verification VALUES(?,?,?,?,?,?)")
          .run(d.id, copy.version, tables.length, rows.toString(), integrity?.objects ?? null, integrity?.legacyPacks ?? null);
        this.catalog.event(d.id, "verified", String(copy.version));
      })();
      return { ok: true, version: copy.version, tables, integrity };
    } catch (e) {
      this.catalog.event(d.id, "verification failed", message(e));
      throw e;
    } finally {
      try { await this.cleanCheck(name); }
      finally { this.checking.delete(name); }
    }
  }

  private async migrate(body: Body) {
    const name = validName(body.name);
    if (!Array.isArray(body.targets) || !body.targets.length || !Array.isArray(body.statements) ||
      !body.statements.length || body.statements.some((s: unknown) => typeof s !== "string" || !s.trim()))
      throw new Problem(400, "Specify targets and a non-empty array of SQL statements");
    const targets = Array.from(new Set<string>(body.targets.map(validName))).map(n => this.catalog.get(n));
    if (targets.some(readonly)) throw new Problem(409, "Saved copies cannot be migrated");
    const digest = hash(JSON.stringify(body.statements));
    const results = [];
    const planned = targets.map(d => {
      const applied = this.catalog.db.query<{hash:string}, [string,string]>("SELECT hash FROM migrations WHERE db=? AND name=?").get(d.id, name);
      if (applied && applied.hash !== digest) throw new Problem(409, "Migration changed after application on " + d.name);
      return { d, applied };
    });
    for (const { d, applied } of planned) {
      if (!applied && !body.dryRun) {
        if (this.catalog.get(d.name).id !== d.id) throw new Problem(409, "Target identity changed");
        await this.use(d, db => db.transaction(body.statements.map((sql: string) => ({ sql })), { idempotencyKey: "fleet:" + name }));
        this.catalog.db.query("INSERT OR IGNORE INTO migrations VALUES(?,?,?,?)").run(d.id, name, digest, stamp());
        this.catalog.event(d.id, "migrated", name);
      }
      results.push({ database: d.name, status: applied ? "skipped" : body.dryRun ? "pending" : "applied" });
    }
    return { results };
  }

  /** Forks under the names people gave them. */
  private named(history: History): History {
    const aliases = new Map(this.catalog.list().map(row => [row.id, row.name]));
    return { ...history, forks: history.forks.map(key => aliases.get(key) ?? key) };
  }

  /**
   * Pass a listen or live stream through. Like a pgwire connection it counts towards the
   * quotas while it is open, and ends when its credential or database does.
   */
  private async stream(d: Entry, token: string, action: string, body: Body, signal: AbortSignal) {
    const ac = new AbortController();
    const session = this.session(d, token, () => ac.abort());
    const end = () => { ac.abort(); session.release(); };
    signal.addEventListener("abort", end, { once: true });
    try {
      const { url, token: upstream } = this.options.upstream;
      const res = await fetch(url.replace(/\/+$/, "") + "/v1/tenants/" + d.id + "/" + action, {
        method: "POST", signal: ac.signal, body: JSON.stringify(body),
        headers: { authorization: "Bearer " + upstream, "content-type": "application/json", accept: "text/event-stream" },
      });
      if (!res.ok || !res.body) {
        const error = ((await res.json().catch(() => null)) as any)?.error ?? { message: "Upstream error" };
        end();
        return Response.json({ error }, { status: res.status });
      }
      const reader = res.body.getReader();
      return new Response(new ReadableStream<Uint8Array>({
        async pull(c) {
          const r = await reader.read().catch(() => null);
          if (r && !r.done) return c.enqueue(r.value);
          // Tell the subscriber why, unless the database already did.
          if (!r && !session.valid()) c.enqueue(new TextEncoder().encode(
            'event: error\ndata: {"message":"Credential no longer active","code":"28000"}\n\n'));
          end();
          c.close();
        },
        cancel: end,
      }, { highWaterMark: 0 }), { headers: EVENT_STREAM_HEADERS });
    } catch (e) {
      end();
      throw e;
    }
  }

  /** Before exiting: let running operations finish, then end streams and connections. */
  async drain(ms: number) {
    const deadline = Date.now() + ms;
    while (this.active > this.sessions.size && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
    for (const close of [...this.sessions.keys()]) close();
  }

  private queryable(d: Entry) {
    const live = this.catalog.get(d.name);
    if (readonly(live)) throw new Problem(409, "Fork the saved copy before using SQL");
    return live;
  }

  // The console's SQL tab. One statement keeps duplicate column names by using array rows.
  private sql(d: Entry, body: Body) {
    if (typeof body.sql !== "string" || !body.sql.trim()) throw new Problem(400, "Expected SQL text");
    const text: string = body.sql;
    return this.use(d, async db => {
      const t = performance.now();
      let failed = true;
      try {
        const results = statementCount(text) === 1 ? [await db.query(text, [], { rowMode: "array" })]
          : (await db.exec(text)).map(r => ({ ...r, rows: r.rows.map(row => r.fields.map(f => row[f.name])) }));
        failed = false;
        return {
          ms: performance.now() - t,
          results: results.map(r => ({ fields: r.fields, rows: r.rows.slice(0, STUDIO_ROWS), rowCount: r.rows.length, affectedRows: r.affectedRows })),
        };
      } finally { this.catalog.record(d, performance.now() - t, failed); }
    });
  }

  private async route(req: Request) {
    const path = new URL(req.url).pathname;
    const token = req.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1] ?? "";
    const sql = /^\/v1\/tenants\/([\w.-]+)\/(query|exec|transaction|listen|live|status|history)$/.exec(path);
    const post = req.method === "POST";
    if (sql && req.method === (READS.has(sql[2]) ? "GET" : "POST")) {
      const d = this.catalog.find(sql[1]);
      if (!d || !this.catalog.authorized(token, d)) throw new Problem(401, "Invalid database credential");
      const body = post ? await this.body(req) : {};
      if (!this.catalog.authorized(token, this.catalog.get(d.name)) || this.catalog.get(d.name).id !== d.id)
        throw new Problem(401, "Credential no longer active");
      if (sql[2] === "listen" || sql[2] === "live") return this.stream(d, token, sql[2], body, req.signal);
      if (sql[2] === "status") return this.use(d, async db => ({ ...await db.status(), tenant: d.name }));
      if (sql[2] === "history") return this.use(d, async db => this.named(await db.history()));
      return this.use(d, async db => {
        const t = performance.now();
        let failed = true;
        try {
          const opts = { rowMode: body.rowMode, idempotencyKey: body.idempotencyKey };
          const result = sql[2] === "query" ? await db.query(body.sql, body.params, opts)
            : sql[2] === "exec" ? await db.exec(body.sql) : await db.transaction(body.statements, opts);
          failed = false;
          return result;
        } finally { this.catalog.record(d, performance.now() - t, failed); }
      });
    }
    if (!this.catalog.isAdmin(token)) throw new Problem(401, "Invalid management token");
    const body = post ? await this.body(req) : {};
    const { db } = this.catalog;
    if (req.method === "GET" && path === "/api/events") return { events: db.query("SELECT * FROM events ORDER BY rowid DESC LIMIT 100").all() };
    if (post && path === "/api/migrate") return this.migrate(body);
    if (path === "/api/databases") {
      if (post) return { database: await this.create(body) };
      if (req.method === "GET") return { databases: this.catalog.list().map(displayed), limits: this.limits };
    }
    const m = /^\/api\/databases\/([\w.-]+)(?:\/([a-z]+))?$/.exec(path);
    if (!m) throw new Problem(404, "Unknown route");
    const d = this.catalog.get(m[1], false);
    const action = m[2];
    if (req.method === "GET" && action === "points") {
      const snapshots = this.snapshots(d);
      if (expired(d) || d.state !== "ready") return { snapshots, versions: [], historyError: "Database is inactive" };
      try {
        const { versions } = await this.use(d, db => db.history());
        return { snapshots, versions, historyError: null };
      } catch (e) { return { snapshots, versions: [], historyError: message(e) }; }
    }
    if (req.method === "GET" && action === "schema") return this.use(this.queryable(d), async db => ({ tables: await tables(db) }));
    if (post && action === "sql") return this.sql(this.queryable(d), body);
    if (!post && req.method === "GET" && !action) {
      const extra = {
        verification: db.query("SELECT version,tables,rows,objects,legacyPacks FROM verification WHERE db=?").get(d.id),
        policy: db.query("SELECT * FROM policies WHERE db=?").get(d.id),
        grants: db.query("SELECT id,expiresAt FROM grants WHERE db=? AND expiresAt>?").all(d.id, stamp()),
      };
      if (d.state !== "ready" || expired(d)) return { database: displayed(d), ...extra, status: null, history: { versions: [], forks: [] } };
      return this.use(d, async client => {
        const status = await this.refresh(d), history = this.named(await client.history());
        return { database: this.catalog.get(d.name, false), status, history, ...extra };
      });
    }
    if (!post) throw new Problem(405, "Expected POST");
    if (action === "expire") {
      if (body.confirm !== d.id || this.creating.has(d.name)) throw new Problem(409, "Confirm the current database ID");
      db.query("UPDATE databases SET state='expired',expiresAt=? WHERE id=?").run(stamp(), d.id);
      this.checkSessions();
      await this.remove(d);
      return { pending: !!this.catalog.find(d.name) };
    }
    this.catalog.get(d.name);
    switch (action) {
      case "detach": {
        if (!d.parentId || readonly(d) || body.confirm !== d.id)
          throw new Problem(409, "Confirm the current writable branch ID");
        const result = await this.use(d, db => db.detach());
        this.catalog.event(d.id, "detached", d.name);
        return result;
      }
      case "grant":
        if (body.databaseId !== undefined && body.databaseId !== d.id) throw new Problem(409, "Database identity changed");
        return this.catalog.grant(d, body.ttlSeconds ?? 3600);
      case "revoke": {
        if (typeof body.id !== "string") throw new Problem(400, "Specify the grant ID");
        db.query("DELETE FROM grants WHERE db=? AND id=?").run(d.id, body.id);
        this.checkSessions();
        this.catalog.event(d.id, "revoked", body.id);
        return { ok: true };
      }
      case "policy": {
        if (body.enabled === false) db.query("DELETE FROM policies WHERE db=?").run(d.id);
        else {
          const interval = duration(body.intervalSeconds), retain = duration(body.retainSeconds);
          if (interval < 60 || retain <= interval || readonly(d)) throw new Problem(400, "Use a writable source, interval >= 60 seconds and retention longer than the interval");
          db.query("INSERT OR REPLACE INTO policies VALUES(?,?,?,?)").run(d.id, interval, retain, Date.now());
        }
        this.catalog.event(d.id, "policy");
        return { ok: true };
      }
      case "diff": {
        const other = this.catalog.get(body.to);
        return { changes: await this.use(d, first => this.use(other, second => diff(first, second))) };
      }
      case "restore": return this.restore(d, body);
      case "verify": return this.use(d, () => this.verify(d));
      default: throw new Problem(404, "Unknown route");
    }
  }

  private async body(req: Request): Promise<Body> {
    if (Number(req.headers.get("content-length")) > this.limits.maxBodyBytes) throw new Problem(413, "Request too large");
    const bytes = await req.arrayBuffer();
    if (bytes.byteLength > this.limits.maxBodyBytes) throw new Problem(413, "Request too large");
    if (!bytes.byteLength) return {};
    const data = JSON.parse(new TextDecoder().decode(bytes));
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Problem(400, "Expected a JSON object");
    return data;
  }

  fetch = async (req: Request) => {
    const headers = { "cache-control": "no-store" };
    try {
      const result = await this.route(req);
      return result instanceof Response ? result
        : new Response(JSON.stringify(result, nonFinite), { headers: { ...headers, "content-type": "application/json" } });
    } catch (e: any) {
      const status = e instanceof SyntaxError ? 400 : e.status || 500;
      return Response.json({ error: { message: message(e), code: e.code, detail: e.detail, hint: e.hint, position: e.position, retryable: e.retryable } }, { status, headers });
    }
  };
}
