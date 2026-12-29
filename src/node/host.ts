import { PGlite } from "@electric-sql/pglite";
import { join } from "node:path";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { TENANT_RE, type EngineEnv, type WireSession } from "../engine/tenant-engine";
import { S3Store, type BlobStore } from "../replication/blobstore";
import { SdkS3Store } from "../aws/s3-express-store";
import { routeRequest, type TenantApi } from "../server/worker";
import { withCors } from "../server/cors";
import { LocalStore } from "../manage/local-store";
import type { RpcResult } from "../types";
import { holdsDatabase } from "./sqlite-storage";
import { pickExtensions } from "./extensions";
import { ENGINE_METHODS, LocalTenant, type EngineMethod, type OpenTenant, type UnitWire } from "./tenant";
import { ThreadTenant } from "./thread";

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
  /**
   * "0": run every database in the host's own thread, where a long query holds up all the others
   * and can't be cancelled. Default: one thread per open database.
   */
  BLOBGRES_THREADS?: string;
  /** How long a stopping host lets requests finish and ships changes. Default 8000ms. */
  BLOBGRES_SHUTDOWN_MS?: string;
  /** Origins browsers may call from: "*" (default), a comma-separated list, or "off". */
  BLOBGRES_CORS_ORIGIN?: string;
  /** A SQLite file standing in for the bucket (the local console and CLI). */
  BLOBGRES_LOCAL_STORE?: string;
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
  if (env.BLOBGRES_LOCAL_STORE) {
    const store = new LocalStore(env.BLOBGRES_LOCAL_STORE);
    return { store, journalStore: store };
  }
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
  unit: OpenTenant;
  /** Calls in flight; the slot is closed only at zero. */
  busy: number;
  last: number;
  /** Set while the slot is being closed: calls wait, then open a new slot. */
  closing: Promise<void> | null;
  /** Open pgwire connections: the slot is not closed while any is attached. */
  wires: number;
}

/** A pgwire connection that a cancel request can name. */
interface Cancellable {
  secret?: number;
  unit: OpenTenant;
  running: number;
}

class QuotaReached extends Error {
  readonly code = "53300";
  constructor() {
    super("Open database quota reached");
  }
}

/**
 * Hosts tenants in this process: one TenantEngine per tenant, local SQLite per tenant, timers
 * for replication, and the same HTTP API as the Worker. With BLOBGRES_JOURNAL set, every commit is
 * appended to S3 before it is acknowledged, so the local disk can be thrown away.
 */
export class TenantHost {
  /** Copied into new databases instead of running initdb (see src/fs/template.ts). */
  template?: Uint8Array;
  private slots = new Map<string, Slot>();
  private readonly cancellable = new Map<number, Cancellable>();
  private readonly threads: boolean;
  private stopping: Promise<void> | null = null;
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
    // Stores passed in (tests) are objects of this thread: another one can't use them.
    this.threads = !stores && env.BLOBGRES_THREADS !== "0";
    this.store = s.store;
    this.journalStore = s.journalStore ?? s.store;
    if (env.BLOBGRES_DATA_DIR) mkdirSync(env.BLOBGRES_DATA_DIR, { recursive: true });
    const idle = Number(env.BLOBGRES_IDLE_EXIT_MS ?? 0);
    if (idle > 0) {
      this.idleTimer = setInterval(() => {
        if (this.inflight === 0 && Date.now() - this.lastRequest > idle && !this.subscribed()) void this.stop().then(() => this.onIdleExit?.());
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
      !slot.closing && !slot.busy && !slot.unit.working && !slot.wires && !slot.unit.subscriptions && Date.now() - slot.last >= ms;
    for (const [tenant, slot] of [...this.slots].sort((a, b) => a[1].last - b[1].last)) {
      if (needSpace && !this.atCapacity()) break;
      if (!idle(slot)) continue;
      // Ship what's pending now (a base snapshot takes several slices) rather than keep the
      // tenant open until its timer. A request arriving in between stops this.
      let more = true;
      for (let slices = 0; more && idle(slot) && slices < 8; slices++) {
        slot.busy++;
        try {
          more = await slot.unit.finish();
        } catch (e) {
          console.error(`[blobgres ${tenant}] finishing work before closing failed`, e);
          break;
        } finally {
          slot.busy--;
        }
      }
      if (!idle(slot)) continue;
      await this.closeSlot(tenant, slot);
    }
  }

  private async closeSlot(tenant: string, slot: Slot) {
    slot.closing = (async () => {
      try {
        await slot.unit.close();
      } catch (e) {
        console.warn(`[blobgres ${tenant}] kept open: ${String(e)}`);
        return;
      }
      this.drop(tenant, slot);
    })();
    await slot.closing;
    slot.closing = null;
  }

  private drop(tenant: string, slot: Slot) {
    if (this.slots.get(tenant) !== slot) return;
    this.slots.delete(tenant);
    this.refitCaches();
  }

  /** A listen or live stream, or a listening pgwire connection, is open on some tenant. */
  private subscribed() {
    for (const s of this.slots.values()) if (s.unit.subscriptions) return true;
    return false;
  }

  /** BLOBGRES_MEMORY_MB is the process's budget: each open tenant gets an equal share. */
  private memoryShareMB(open = this.slots.size): number | undefined {
    const total = Number(this.env.BLOBGRES_MEMORY_MB);
    return total > 0 ? Math.floor(total / Math.max(1, open)) : undefined;
  }

  /** Shrink or grow every open tenant's chunk cache to its share after a tenant opens or closes. */
  private refitCaches() {
    const share = this.memoryShareMB();
    for (const s of this.slots.values()) s.unit.setMemoryBudget(share);
  }

  private atCapacity() {
    if (this.slots.size >= this.maxOpen) return true;
    if (!Number.isFinite(this.maxRss)) return false;
    let cold = 1;
    for (const slot of this.slots.values()) if (!slot.unit.booted) cold++;
    return process.memoryUsage().rss + cold * this.bootReserve > this.maxRss;
  }

  /** This tenant's SQLite file, or undefined in memory. */
  private path(tenant: string) {
    return this.env.BLOBGRES_DATA_DIR ? join(this.env.BLOBGRES_DATA_DIR, `${tenant}.sqlite`) : undefined;
  }

  private slot(tenant: string): Slot {
    const open = this.slots.get(tenant);
    if (open) return open;
    if (this.slots.size >= this.maxOpen) throw new QuotaReached();
    const o = {
      tenant,
      env: this.env,
      path: this.path(tenant),
      template: this.template,
      memoryBudgetMB: this.memoryShareMB(this.slots.size + 1),
      exists: (t: string) => this.exists(t),
    };
    const slot: Slot = { unit: undefined as unknown as OpenTenant, busy: 0, last: Date.now(), closing: null, wires: 0 };
    slot.unit = this.threads
      ? new ThreadTenant({ ...o, onLost: () => this.drop(tenant, slot) })
      : new LocalTenant({ ...o, store: this.store, journalStore: this.journalStore });
    this.slots.set(tenant, slot);
    this.refitCaches();
    return slot;
  }

  /**
   * The tenant's slot, counted as busy in the same synchronous step, so closeIdle can't pick it
   * in between. Throws QuotaReached when it isn't open and there is no room.
   */
  private async acquire(tenant: string): Promise<Slot> {
    if (!this.slots.has(tenant) && this.atCapacity()) await this.closeIdle(0, true);
    for (;;) {
      if (this.stopping) throw Object.assign(new Error("the server is shutting down"), { code: "57P03" });
      if (!this.slots.has(tenant) && this.atCapacity()) throw new QuotaReached();
      const slot = this.slot(tenant);
      if (!slot.closing) {
        slot.busy++;
        return slot;
      }
      await slot.closing;
    }
  }

  private release(tenant: string, slot: Slot, missing: boolean) {
    slot.busy--;
    slot.last = Date.now();
    // A name nobody created: leave neither an open slot nor an empty file behind.
    if (missing && !slot.busy && !slot.wires && !slot.closing && this.slots.get(tenant) === slot) {
      slot.unit.kill();
      this.drop(tenant, slot);
      const path = this.path(tenant);
      if (path && !holdsDatabase(path)) for (const x of ["", "-wal", "-shm"]) rmSync(path + x, { force: true });
    }
  }

  /** Does this host have a database of this name, whether or not it reached object storage? */
  private async exists(tenant: string): Promise<boolean> {
    if (!TENANT_RE.test(tenant)) return false;
    const slot = this.slots.get(tenant);
    if (slot && !slot.closing) return !!(await slot.unit.call("exists", []));
    await slot?.closing;
    const path = this.path(tenant);
    return !!path && existsSync(path) && holdsDatabase(path);
  }

  /** The tenant's API, with calls held back while an exclusive section runs. */
  api(tenant: string): TenantApi {
    const out: Record<string, unknown> = {};
    for (const m of ENGINE_METHODS) out[m] = (...args: unknown[]) => this.call(tenant, m, args);
    return out as unknown as TenantApi;
  }

  private async call(tenant: string, method: EngineMethod, args: unknown[]): Promise<unknown> {
    let slot: Slot;
    try {
      slot = await this.acquire(tenant);
    } catch (e: any) {
      return { ok: false, error: { message: e.message, code: e.code, retryable: !!e.code } };
    }
    let missing = false;
    try {
      const r = (await slot.unit.call(method, args)) as RpcResult<unknown>;
      missing = !r.ok && !!r.error.missing;
      return r;
    } finally {
      this.release(tenant, slot, missing);
    }
  }

  /** Attach a pgwire connection to a database. */
  async openWire(tenant: string, session: WireSession): Promise<UnitWire> {
    const slot = await this.acquire(tenant);
    slot.wires++;
    this.release(tenant, slot, false);
    const wire = slot.unit.wire(session);
    const key: Cancellable = { secret: session.secret, unit: slot.unit, running: 0 };
    if (session.pid) this.cancellable.set(session.pid, key);
    const enter = async <T,>(fn: () => Promise<T>) => {
      slot.busy++;
      this.inflight++;
      key.running++;
      try {
        return await fn();
      } finally {
        if (!--key.running && session.pid) slot.unit.cancel(session.pid, false);
        slot.busy--;
        this.inflight--;
        slot.last = this.lastRequest = Date.now();
      }
    };
    let closed = false;
    let missing = false;
    return {
      start: (o) =>
        enter(async () => {
          const r = await wire.start(o);
          missing = !r.ok && !!r.error.missing;
          return r;
        }),
      cycle: (bytes, o) => enter(() => wire.cycle(bytes, o)),
      close: async (statements) => {
        if (closed) return;
        closed = true;
        if (session.pid) this.cancellable.delete(session.pid);
        slot.busy++;
        try {
          await wire.close(statements);
        } finally {
          slot.wires--;
          this.release(tenant, slot, missing);
        }
      },
    };
  }

  /** A pgwire cancel request: interrupt what the connection with this key is running. */
  cancel(pid: number, secret: number) {
    const c = this.cancellable.get(pid);
    if (c && c.secret === secret && c.running) c.unit.cancel(pid, true);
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
    if (this.stopping) {
      const error = { message: "the server is shutting down", code: "57P03", retryable: true };
      return withCors(req, this.env, Response.json({ error }, { status: 503, headers: { connection: "close" } }));
    }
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
    const res = await routeRequest(req, this.env, (t) => this.api(t));
    // Fenced, but the registry still names this host: another host sealed the journal and then
    // lost the registration race (two routers started hosts at once). Take the tenant back.
    if (res.status === 409 && m && (await this.shouldReclaim(tenant, res))) {
      console.warn(`[blobgres ${tenant}] fenced but still the registered owner: reclaiming`);
      const recovery = await this.api(tenant).resetFromRemote(tenant);
      if (!recovery.ok) return res;
      return routeRequest(retry, this.env, (x) => this.api(x));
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
        // The router starts a host for a database that is about to be created, too.
        if (!r.ok && !r.error.missing) return Response.json({ error: r.error }, { status: 500 });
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

  /**
   * Stop serving: requests that are running finish, streams and pgwire connections are ended, and
   * every database is shipped and shut down. What isn't done after `ms` is cut off: commits
   * that were acknowledged are safe on disk or in the journal either way.
   */
  stop(ms = Number(this.env.BLOBGRES_SHUTDOWN_MS ?? 8000)): Promise<void> {
    return (this.stopping ??= this.stopNow(ms));
  }

  private async stopNow(ms: number) {
    this.clearIntervals();
    const deadline = Date.now() + ms;
    /** Resolves false once `at` has passed. */
    const within = (p: Promise<unknown>, at: number) => {
      let t: ReturnType<typeof setTimeout>;
      return Promise.race([p.then(() => true, () => true), new Promise<boolean>((r) => (t = setTimeout(() => r(false), Math.max(0, at - Date.now()))))]).finally(() => clearTimeout(t));
    };
    const units = [...this.slots.values()].map((s) => s.unit);
    const disconnected = Promise.all(units.map((u) => u.disconnect().catch(() => {})));
    const drained = async () => {
      while (this.inflight > 0 || [...this.slots.values()].some((s) => s.wires || s.busy)) await new Promise((r) => setTimeout(r, 20));
    };
    // Half the time for requests to finish by themselves, then cancel what still runs.
    if (!(await within(Promise.all([disconnected, drained()]), Date.now() + ms / 2))) {
      console.warn("[blobgres] cancelling queries that are still running");
      for (const u of units) u.interrupt(true);
      await within(drained(), Date.now() + ms / 8);
      for (const u of units) u.interrupt(false);
    }
    const closed = await within(
      Promise.all(
        [...this.slots].map(async ([tenant, slot]) => {
          for (let more = true; more && Date.now() < deadline; ) more = await slot.unit.finish();
          await this.closeSlot(tenant, slot);
        }),
      ),
      deadline,
    );
    if (!closed) console.warn("[blobgres] stopped before every change was in object storage; they are still on this disk (or in the journal)");
    for (const s of this.slots.values()) s.unit.kill();
    this.slots.clear();
  }

  /** Stop timers and leave everything as it is, as when the process is killed. */
  shutdown() {
    this.clearIntervals();
    for (const s of this.slots.values()) s.unit.halt();
  }

  private clearIntervals() {
    if (this.idleTimer) clearInterval(this.idleTimer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.idleTimer = this.sweepTimer = null;
  }
}
