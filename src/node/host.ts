import { PGlite } from "@electric-sql/pglite";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { TenantEngine, TENANT_RE, type EngineEnv, type WireSession } from "../engine/tenant-engine";
import { S3Store, type BlobStore } from "../replication/blobstore";
import { SdkS3Store } from "../aws/s3-express-store";
import { routeRequest, type TenantApi } from "../server/worker";
import { DEFAULT_POSTGRESQL_CONF } from "../config";
import { bunSqliteStorage } from "./sqlite-storage";
import { pickExtensions } from "./extensions";

export interface HostEnv extends EngineEnv {
  BLOBGRES_TOKEN?: string;
  /** Directory for local SQLite files. Unset: in memory (a journal makes commits durable). */
  BLOBGRES_DATA_DIR?: string;
  /** Serve only this tenant (one host per tenant, e.g. one MicroVM each). */
  BLOBGRES_HOST_TENANT?: string;
  /** "1" inside a Lambda MicroVM: answer its lifecycle hooks (/run carries the tenant). */
  BLOBGRES_MICROVM?: string;
  /** Exit after this long without requests (the router starts a new host on demand). */
  BLOBGRES_IDLE_EXIT_MS?: string;
  /**
   * Close a tenant's Postgres after this long without requests (default 60000, 0 = never), so
   * memory follows the active tenants rather than every tenant touched since the host started.
   */
  BLOBGRES_TENANT_IDLE_MS?: string;
  /** Optional hard cap on resident tenants. Idle tenants are reclaimed before refusing admission. */
  BLOBGRES_MAX_OPEN?: string;
  /** Optional RSS admission threshold in MiB. Reserve room for simultaneous cold boots. */
  BLOBGRES_MAX_RSS_MB?: string;
  BLOBGRES_BOOT_RESERVE_MB?: string;
  /** Packs/indexes/HEAD bucket. With S3_ENDPOINT: any S3-compatible API; without: AWS via the SDK. */
  S3_BUCKET?: string;
  S3_ENDPOINT?: string;
  S3_REGION?: string;
  S3_ACCESS_KEY_ID?: string;
  S3_SECRET_ACCESS_KEY?: string;
  /** "1": bucket as a subdomain, "0": as a path. Default: subdomain for *.tigris.dev only. */
  S3_VIRTUAL_HOSTED?: string;
  /** Journal bucket, e.g. an S3 Express One Zone directory bucket (`name--usw2-az1--x-s3`). */
  S3_JOURNAL_BUCKET?: string;
}

export function storesFromEnv(env: HostEnv): { store: BlobStore | null; journalStore: BlobStore | null } {
  if (!env.S3_BUCKET) return { store: null, journalStore: null };
  // AWS_ENDPOINT_URL_S3 and AWS_* keys are what `fly storage create` (Tigris) sets.
  const endpoint = env.S3_ENDPOINT ?? process.env.AWS_ENDPOINT_URL_S3;
  const region = env.S3_REGION ?? process.env.AWS_REGION ?? "us-east-1";
  const virtualHosted = env.S3_VIRTUAL_HOSTED ? env.S3_VIRTUAL_HOSTED === "1" : undefined;
  const make = (bucket: string): BlobStore =>
    endpoint
      ? new S3Store({
          endpoint,
          bucket,
          region,
          accessKeyId: env.S3_ACCESS_KEY_ID ?? process.env.AWS_ACCESS_KEY_ID ?? "",
          secretAccessKey: env.S3_SECRET_ACCESS_KEY ?? process.env.AWS_SECRET_ACCESS_KEY ?? "",
          virtualHosted,
        })
      : new SdkS3Store(bucket, { region });
  const store = make(env.S3_BUCKET);
  return { store, journalStore: env.S3_JOURNAL_BUCKET ? make(env.S3_JOURNAL_BUCKET) : store };
}

interface Slot {
  engine: TenantEngine;
  /** Set while an exclusive section runs: new calls wait for it (blockConcurrencyWhile). */
  gate: Promise<void> | null;
  timer: ReturnType<typeof setTimeout> | null;
  due: number;
  storage: ReturnType<typeof bunSqliteStorage>;
  /** Calls in flight and replication ticks running; the slot is closed only at zero. */
  busy: number;
  last: number;
  /** Set while the slot is being closed: calls wait, then open a new slot. */
  closing: Promise<void> | null;
  /** Closing or closed: replication timers are no longer scheduled. */
  closed: boolean;
  /** Open pgwire connections: the slot is not closed while any is attached. */
  wires: number;
}

const ENGINE_METHODS = [
  "query", "exec", "transaction", "listen", "live", "status", "replicate", "evict", "collectGarbage", "resetFromRemote", "destroy", "fork", "history",
] as const;

/**
 * Hosts tenants in this process: one TenantEngine per tenant, local SQLite per tenant, timers
 * for replication, and the same HTTP API as the Worker. With BLOBGRES_JOURNAL set, every commit is
 * appended to S3 before it is acknowledged, so the local disk can be thrown away.
 */
export class TenantHost {
  /** Copied into new databases instead of running initdb (see src/fs/template.ts). */
  template?: Uint8Array;
  private slots = new Map<string, Slot>();
  private lastRequest = Date.now();
  private inflight = 0;
  /** This host's id in the router's registry (the MicroVM id, or pid-<pid> for local processes). */
  hostId = `pid-${process.pid}`;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private readonly reopenable: boolean;
  private readonly maxOpen: number;
  private readonly maxRss: number;
  private readonly bootReserve: number;
  readonly store: BlobStore | null;
  readonly journalStore: BlobStore | null;

  constructor(
    readonly env: HostEnv,
    stores?: { store: BlobStore | null; journalStore?: BlobStore | null },
    private readonly onIdleExit?: () => void,
  ) {
    this.maxOpen = Number(env.BLOBGRES_MAX_OPEN ?? Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(this.maxOpen) || this.maxOpen < 1) throw new Error("Invalid BLOBGRES_MAX_OPEN");
    this.maxRss = Number(env.BLOBGRES_MAX_RSS_MB ?? Infinity) * 2 ** 20;
    this.bootReserve = Number(env.BLOBGRES_BOOT_RESERVE_MB ?? 128) * 2 ** 20;
    if (!(this.maxRss > 0) || !(this.bootReserve > 0) || !Number.isFinite(this.bootReserve))
      throw new Error("Invalid RSS admission settings");
    const s = stores ?? storesFromEnv(env);
    this.store = s.store;
    this.journalStore = s.journalStore ?? s.store;
    if (env.BLOBGRES_DATA_DIR) mkdirSync(env.BLOBGRES_DATA_DIR, { recursive: true });
    const idle = Number(env.BLOBGRES_IDLE_EXIT_MS ?? 0);
    if (idle > 0) {
      this.idleTimer = setInterval(() => {
        if (this.inflight === 0 && Date.now() - this.lastRequest > idle && !this.subscribed()) void this.shutdown().then(() => this.onIdleExit?.());
      }, Math.min(idle, 1000));
    }
    const tenantIdle = Number(env.BLOBGRES_TENANT_IDLE_MS ?? 60_000);
    // In memory without a journal, a closed tenant would be gone: keep those open.
    this.reopenable = !!env.BLOBGRES_DATA_DIR || !!(env.BLOBGRES_JOURNAL && this.journalStore);
    if (tenantIdle > 0 && this.reopenable) {
      this.sweepTimer = setInterval(() => void this.closeIdle(tenantIdle), Math.min(tenantIdle, 10_000));
      this.sweepTimer.unref?.();
    }
  }

  /**
   * Close tenants idle for `ms`: ship a pending snapshot, shut Postgres down, make commits durable,
   * close the SQLite file. A tenant whose journal append fails stays open.
   */
  async closeIdle(ms: number, needSpace = false) {
    // One tenant per host (MicroVM): it suspends with the tenant warm, and reopening would
    // re-claim the tenant instead of letting a newer owner fence this host.
    if (!this.reopenable || this.env.BLOBGRES_HOST_TENANT || this.env.BLOBGRES_MICROVM === "1") return;
    const idle = (slot: Slot) =>
      !slot.closing && !slot.busy && !slot.gate && !slot.wires && !slot.engine.subscriptions && Date.now() - slot.last >= ms;
    for (const [tenant, slot] of [...this.slots].sort((a, b) => a[1].last - b[1].last)) {
      if (needSpace && !this.atCapacity()) break;
      if (!idle(slot)) continue;
      // Ship what's pending now (a base snapshot takes several slices) rather than keep the
      // tenant open until its timer. A request arriving in between stops this.
      for (let slices = 0; slot.timer && idle(slot) && slices < 8; slices++) {
        if (slot.engine.replicationRetryAt > Date.now()) break;
        clearTimeout(slot.timer);
        slot.timer = null;
        slot.busy++;
        try {
          await slot.engine.tick();
        } catch (e) {
          console.error(`[blobgres ${tenant}] tick failed`, e);
        } finally {
          slot.busy--;
        }
      }
      if (slot.timer || !idle(slot)) continue;
      slot.closed = true;
      slot.closing = (async () => {
        try {
          await slot.engine.close();
        } catch (e) {
          console.warn(`[blobgres ${tenant}] kept open: ${String(e)}`);
          slot.closed = false;
          return;
        }
        // Closing checkpoints, which may have scheduled a ship on this engine.
        if (slot.timer) clearTimeout(slot.timer);
        slot.timer = null;
        slot.storage.db.close();
        this.slots.delete(tenant);
        this.refitCaches();
      })();
      await slot.closing;
      slot.closing = null;
    }
  }

  /** A listen or live stream, or a listening pgwire connection, is open on some tenant. */
  private subscribed() {
    for (const s of this.slots.values()) if (s.engine.subscriptions) return true;
    return false;
  }

  /** BLOBGRES_MEMORY_MB is the process's budget: each open tenant gets an equal share. */
  private memoryShareMB(): number | undefined {
    const total = Number(this.env.BLOBGRES_MEMORY_MB);
    return total > 0 ? Math.floor(total / Math.max(1, this.slots.size)) : undefined;
  }

  /** Shrink or grow every open tenant's chunk cache to its share after a tenant opens or closes. */
  private refitCaches() {
    for (const s of this.slots.values()) s.engine.refitCache();
  }

  private atCapacity() {
    if (this.slots.size >= this.maxOpen) return true;
    if (!Number.isFinite(this.maxRss)) return false;
    let cold = 1;
    for (const slot of this.slots.values()) if (!slot.engine.booted) cold++;
    return process.memoryUsage().rss + cold * this.bootReserve > this.maxRss;
  }

  private slot(tenant: string): Slot {
    let s = this.slots.get(tenant);
    if (s) return s;
    if (this.slots.size >= this.maxOpen) throw new Error("Open database quota reached");
    const storage = bunSqliteStorage(this.env.BLOBGRES_DATA_DIR ? join(this.env.BLOBGRES_DATA_DIR, `${tenant}.sqlite`) : ":memory:");
    const slot: Slot = { engine: undefined as unknown as TenantEngine, gate: null, timer: null, due: 0, storage, busy: 0, last: Date.now(), closing: null, closed: false, wires: 0 };
    slot.engine = new TenantEngine(
      {
        storage,
        store: this.store,
        journalStore: this.journalStore,
        exclusive: async (fn) => {
          while (slot.gate) await slot.gate;
          const p = fn();
          slot.gate = p.then(() => {}, () => {});
          try {
            return await p;
          } finally {
            slot.gate = null;
          }
        },
        schedule: (ms) => {
          if (slot.closed) return;
          const due = Date.now() + ms;
          if (slot.timer && slot.due <= due) return;
          if (slot.timer) clearTimeout(slot.timer);
          slot.due = due;
          slot.timer = setTimeout(async () => {
            slot.timer = null;
            slot.busy++;
            try {
              while (slot.gate) await slot.gate;
              await slot.engine.tick().catch((e) => console.error(`[blobgres ${tenant}] tick failed`, e));
            } finally {
              slot.busy--;
            }
          }, ms);
        },
        wipe: async () => {
          if (slot.timer) clearTimeout(slot.timer);
          slot.timer = null;
          storage.dropAll();
        },
        createPg: (fs, extra) =>
          PGlite.create({
            fs,
            postgresqlconf: [...DEFAULT_POSTGRESQL_CONF, ...extra],
            extensions: pickExtensions(this.env.BLOBGRES_EXTENSIONS),
          }),
        template: this.template,
        memoryBudgetMB: () => this.memoryShareMB(),
      },
      this.env,
    );
    this.slots.set(tenant, slot);
    this.refitCaches();
    return slot;
  }

  /** The tenant's API, with calls held back while an exclusive section runs. */
  api(tenant: string): TenantApi {
    const out: Record<string, unknown> = {};
    for (const m of ENGINE_METHODS) {
      out[m] = async (...args: unknown[]) => {
        // Check and count in one synchronous step, so closeIdle can't pick the slot in between.
        if (!this.slots.has(tenant) && this.atCapacity()) await this.closeIdle(0, true);
        if (!this.slots.has(tenant) && this.atCapacity())
          return { ok: false, error: { message: "Open database quota reached", code: "53300", retryable: true } };
        let slot = this.slot(tenant);
        while (slot.closing) {
          await slot.closing;
          if (!this.slots.has(tenant) && this.atCapacity())
            return { ok: false, error: { message: "Open database quota reached", code: "53300", retryable: true } };
          slot = this.slot(tenant);
        }
        slot.busy++;
        try {
          while (slot.gate) await slot.gate;
          return await (slot.engine as any)[m](...args);
        } finally {
          slot.busy--;
          slot.last = Date.now();
        }
      };
    }
    return out as unknown as TenantApi;
  }

  /**
   * Attach a pgwire connection to a database. Cycles wait behind exclusive sections like API
   * calls do, except while the connection holds the session (inside its own transaction).
   */
  async openWire(tenant: string, session: WireSession) {
    if (!this.slots.has(tenant) && this.atCapacity()) await this.closeIdle(0, true);
    if (!this.slots.has(tenant) && this.atCapacity()) throw new Error("Open database quota reached");
    let slot = this.slot(tenant);
    while (slot.closing) {
      await slot.closing;
      if (!this.slots.has(tenant) && this.atCapacity()) throw new Error("Open database quota reached");
      slot = this.slot(tenant);
    }
    slot.wires++;
    const s = slot;
    const enter = async <T,>(fn: () => Promise<T>) => {
      s.busy++;
      this.inflight++;
      try {
        if (!session.release) while (s.gate) await s.gate;
        return await fn();
      } finally {
        s.busy--;
        this.inflight--;
        s.last = this.lastRequest = Date.now();
      }
    };
    let closed = false;
    return {
      lease: (sql: string) => enter(() => s.engine.wireLease(tenant, session, sql)),
      cycle: (bytes: Uint8Array, o: { replay: boolean; named: string[]; stateful?: boolean }) => enter(() => s.engine.wire(tenant, session, bytes, o)),
      close: async (statements: string[]) => {
        if (closed) return;
        closed = true;
        try {
          await enter(() => s.engine.wireClose(tenant, session, statements));
        } finally {
          s.wires--;
        }
      },
    };
  }

  fetch = async (req: Request): Promise<Response> => {
    this.inflight++;
    try {
      return await this.handle(req);
    } finally {
      this.inflight--;
      this.lastRequest = Date.now();
    }
  };

  private handle = async (req: Request): Promise<Response> => {
    const hook = /^\/aws\/lambda-microvms\/runtime\/v1\/([a-z]+)$/.exec(new URL(req.url).pathname);
    if (hook && this.env.BLOBGRES_MICROVM === "1") return this.lifecycle(hook[1], req);
    const only = this.env.BLOBGRES_HOST_TENANT;
    const m = /^\/v1\/tenants\/([^/]+)\//.exec(new URL(req.url).pathname);
    let tenant: string;
    try { tenant = m ? decodeURIComponent(m[1]) : ""; }
    catch { return Response.json({ error: { message: "invalid tenant id" } }, { status: 400 }); }
    if (only && m && tenant !== only) {
      return Response.json({ error: { message: `this host serves tenant "${only}" only` } }, { status: 421 });
    }
    if (m && !TENANT_RE.test(tenant)) return Response.json({ error: { message: "invalid tenant id" } }, { status: 400 });
    const retry = req.clone() as Request;
    const res = await routeRequest(req, this.env.BLOBGRES_TOKEN, (t) => this.api(t));
    // Fenced, but the registry still names this host: another host sealed the journal and then
    // lost the registration race (two routers started hosts at once). Take the tenant back.
    if (res.status === 409 && m && (await this.shouldReclaim(tenant, res))) {
      console.warn(`[blobgres ${tenant}] fenced but still the registered owner: reclaiming`);
      const recovery = await this.api(tenant).resetFromRemote(tenant);
      if (!recovery.ok) return res;
      return routeRequest(retry, this.env.BLOBGRES_TOKEN, (x) => this.api(x));
    }
    return res;
  };

  private async shouldReclaim(tenant: string, res: Response) {
    if (!this.store) return false;
    const body: any = await res.clone().json().catch(() => null);
    if (!body?.error?.fenced) return false;
    const prefix = (this.env.BLOBGRES_PREFIX ?? "tenants").replace(/\/+$/, "");
    const got = await this.store.get(`${prefix}/${tenant}/OWNER`).catch(() => null);
    if (!got) return false;
    try {
      return JSON.parse(new TextDecoder().decode(got.body)).id === this.hostId;
    } catch {
      return false;
    }
  }

  /**
   * Lambda MicroVM lifecycle hooks. /run names the tenant (run-hook payload) and recovers it
   * before the VM takes traffic; /validate (image build) boots a throwaway Postgres so the
   * snapshot has PGlite's code paged in. Suspend/resume need nothing: every commit is already in
   * the journal, and a host resumed after another took over is fenced on its next append.
   */
  private async lifecycle(hook: string, req: Request): Promise<Response> {
    if (hook === "run") {
      const body: any = await req.json().catch(() => ({}));
      const tenant = (() => {
        try {
          return JSON.parse(body?.runHookPayload ?? "{}").tenant as string | undefined;
        } catch {
          return undefined;
        }
      })();
      if (tenant) {
        if (!TENANT_RE.test(tenant)) return Response.json({ error: "invalid tenant" }, { status: 400 });
        this.env.BLOBGRES_HOST_TENANT = tenant;
        if (body?.microvmId) this.hostId = String(body.microvmId);
        const r = await this.api(tenant).query(tenant, "select 1");
        if (!r.ok) return Response.json({ error: r.error }, { status: 500 });
      }
      return Response.json({ ok: true });
    }
    if (hook === "validate") {
      const pg = await PGlite.create({ extensions: pickExtensions(this.env.BLOBGRES_EXTENSIONS) });
      await pg.query("select 1");
      await pg.close();
    }
    return Response.json({ ok: true });
  }

  /** Stop timers. Commits are already durable (journal) or local (data dir). */
  async shutdown() {
    if (this.idleTimer) clearInterval(this.idleTimer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    for (const s of this.slots.values()) if (s.timer) clearTimeout(s.timer);
  }
}
