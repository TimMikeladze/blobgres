import { DurableObject } from "cloudflare:workers";
import { PGlite } from "@electric-sql/pglite";
import * as wasm from "../wasm/generated/index";
import manifest from "../wasm/generated/manifest.json";
import template from "../wasm/generated/template";
import { installWasmShim } from "../wasm/shim";
import { Interrupts, clearCancel, localFlags, requestCancel } from "../wasm/interrupts";
import { Suspension } from "../wasm/suspend";
import { bundledExtensions } from "../wasm/extensions";
import { fromDurableObjectStorage } from "../fs/storage";
import { DEFAULT_POSTGRESQL_CONF, INITIAL_MEMORY } from "../config";
import { TenantEngine } from "../engine/tenant-engine";
import type { RowMode, Statement, TransactionOptions } from "../types";
import { storeFromEnv, type PgliteEnv } from "./env";
import { PgWireConnection, pgwireTenant, type WireBackend } from "./pgwire";

/**
 * One Postgres database per Durable Object (one per tenant): a thin adapter that gives the
 * TenantEngine its storage (the object's SQLite), alarms, and blockConcurrencyWhile. Durable
 * Object storage is durable, so no commit journal is used here.
 */
export class TenantDatabase extends DurableObject<PgliteEnv> {
  private readonly engine: TenantEngine;
  /** Cancel requests for running queries, and the connections they may name. */
  private readonly flags = localFlags();
  private readonly connections = new Map<number, { secret: number; running: number }>();

  constructor(ctx: DurableObjectState, env: PgliteEnv) {
    super(ctx, env);
    installWasmShim(wasm.PRECOMPILED);
    const suspension = new Suspension(wasm.trampolines);
    const interrupts = new Interrupts(this.flags, suspension);
    this.engine = new TenantEngine(
      {
        storage: fromDurableObjectStorage(ctx.storage as any),
        store: storeFromEnv(env),
        exclusive: (fn) => ctx.blockConcurrencyWhile(fn),
        schedule: (ms) => void ctx.storage.setAlarm(Date.now() + ms),
        wipe: async () => {
          await ctx.storage.deleteAlarm();
          await ctx.storage.deleteAll();
        },
        interrupts,
        createPg: async (fs, extra) => {
          installWasmShim(wasm.PRECOMPILED);
          const names = (env.BLOBGRES_EXTENSIONS ?? manifest.extensions.join(",")).split(",").map((s) => s.trim()).filter(Boolean);
          interrupts.attach(fs, wasm.pgliteWasm);
          const pg = await PGlite.create({
            fs,
            pgliteWasmModule: wasm.pgliteWasm,
            initdbWasmModule: wasm.initdbWasm,
            fsBundle: new Blob([wasm.pgliteData]),
            initialMemory: INITIAL_MEMORY,
            postgresqlconf: [...DEFAULT_POSTGRESQL_CONF, ...extra],
            extensions: bundledExtensions(names, wasm.EXTENSION_BUNDLES),
          });
          suspension.attach(pg);
          return pg;
        },
        exists: (name) => env.TENANT_DB.get(env.TENANT_DB.idFromName(name)).exists(),
        zstdWasm: wasm.zstdWasm,
        template,
      },
      // 96MB of the isolate's 128MB for the WASM heap and chunk cache.
      { BLOBGRES_MEMORY_MB: "96", ...env, BLOBGRES_JOURNAL: undefined },
    );
  }

  alarm() {
    return this.engine.tick();
  }

  /**
   * pgwire over a WebSocket (the Worker forwards /v1/tenants/:db/pgwire upgrades here). The
   * connection authenticates itself with the Postgres password. Not hibernatable: a connection's
   * session lives in this object's memory, so the object stays awake while one is open.
   */
  async fetch(req: Request): Promise<Response> {
    const tenant = pgwireTenant(req);
    if (!tenant) return new Response("expected a pgwire WebSocket upgrade", { status: 426 });
    const engine = this.engine;
    const backend: WireBackend = {
      env: this.env,
      openWire: async (db, session) => {
        let closed = false;
        const pid = session.pid;
        const c = { secret: session.secret ?? 0, running: 0 };
        if (pid) this.connections.set(pid, c);
        return {
          start: (o) => engine.wireStart(db, session, o),
          cycle: async (bytes, o) => {
            c.running++;
            try {
              return await engine.wire(db, session, bytes, o);
            } finally {
              if (!--c.running && pid) clearCancel(this.flags, pid);
            }
          },
          close: async (statements) => {
            if (closed) return;
            closed = true;
            if (pid) this.connections.delete(pid);
            await engine.wireClose(db, session, statements);
          },
        };
      },
      cancel: (pid, secret) => {
        const c = this.connections.get(pid);
        if (c?.running && c.secret && c.secret === secret) requestCancel(this.flags, pid);
      },
    };
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    server.accept();
    const conn = new PgWireConnection(
      backend,
      {
        secure: true,
        // The Postgres byte stream can be cut anywhere; keep frames well under the message limit.
        write: (b) => {
          for (let i = 0; i < b.length; i += 1 << 20) server.send(b.subarray(i, i + (1 << 20)));
        },
        end: () => server.close(1000, "closed"),
      },
      {
        database: tenant,
        idleInTransactionMs: this.env.BLOBGRES_PGWIRE_IDLE_TX_MS ? Number(this.env.BLOBGRES_PGWIRE_IDLE_TX_MS) : undefined,
      },
    );
    // Binary frames can arrive as Blobs; read them in order.
    let inbox: Promise<void> = Promise.resolve();
    server.addEventListener("message", (e) => {
      const d = e.data as string | ArrayBuffer | Blob;
      inbox = inbox.then(async () =>
        conn.feed(typeof d === "string" ? new TextEncoder().encode(d) : new Uint8Array(d instanceof Blob ? await d.arrayBuffer() : d)),
      );
    });
    server.addEventListener("close", () => void inbox.then(() => conn.closed()));
    server.addEventListener("error", () => void inbox.then(() => conn.closed()));
    return new Response(null, { status: 101, webSocket: client });
  }

  query(tenant: string, sql: string, params: unknown[] = [], opts: { rowMode?: RowMode } = {}) {
    return this.engine.query(tenant, sql, params, opts);
  }
  exec(tenant: string, sql: string) {
    return this.engine.exec(tenant, sql);
  }
  transaction(tenant: string, statements: Statement[], opts: TransactionOptions = {}) {
    return this.engine.transaction(tenant, statements, opts);
  }
  listen(tenant: string, channels: string[]) {
    return this.engine.listen(tenant, channels);
  }
  live(tenant: string, q: { sql: string; params?: unknown[]; rowMode?: RowMode }) {
    return this.engine.live(tenant, q);
  }
  status(tenant: string) {
    return this.engine.status(tenant);
  }
  replicate(tenant: string, opts: { base?: boolean; detach?: boolean } = {}) {
    return this.engine.replicate(tenant, opts);
  }
  evict(tenant: string, opts: { bytes?: number } = {}) {
    return this.engine.evict(tenant, opts);
  }
  collectGarbage(tenant: string, opts: { minAgeMs?: number } = {}) {
    return this.engine.collectGarbage(tenant, opts);
  }
  create(tenant: string) {
    return this.engine.create(tenant);
  }
  /** Asked by a database about to be forked to this name. */
  exists() {
    return this.engine.exists();
  }
  fork(tenant: string, to: string, opts: { at?: number; operationId?: string } = {}) {
    return this.engine.fork(tenant, to, opts);
  }
  history(tenant: string) {
    return this.engine.history(tenant);
  }
  destroy(tenant: string, confirm: string) {
    return this.engine.destroy(tenant, confirm);
  }
  resetFromRemote(tenant: string) {
    return this.engine.resetFromRemote(tenant);
  }
}
