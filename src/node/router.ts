import type { ServerSocket, Upgrader } from "./serve";
import type { BlobStore } from "../replication/blobstore";
import { TENANT_RE, UnknownDatabase } from "../engine/tenant-engine";
import { preflight, withCors } from "../server/cors";
import { safeEqual, tenantToken } from "../server/worker";
import { AUTH_CLEARTEXT, StartupReader, WS_PING_MS, errorResponse, pgwireTenant } from "./pgwire";

type Relay = {
  tenant: string;
  reader?: StartupReader;
  phase: "auth" | "connecting" | "open" | "closed";
  queue: Uint8Array[];
  upstream?: WebSocket;
  /** Set to relay only this cancel request, to a host that is already running. */
  cancel?: boolean;
  /** Bytes of the host's own password request still to drop: the router already asked. */
  strip: number;
  ping?: ReturnType<typeof setInterval>;
};

/**
 * Routes tenant requests to one host per tenant (one Lambda MicroVM each, or one local process
 * in tests), starting hosts on demand.
 *
 * Which host owns a tenant is recorded in `<prefix>/<tenant>/OWNER` with conditional writes, so
 * several routers agree. The registry only routes: safety comes from the commit journal, whose
 * seal fences any previous host the moment a new one opens the tenant. A router that routes to a
 * stale host gets a "fenced" error and simply re-resolves.
 */

export interface HostRef {
  id: string;
  /** Base URL, e.g. https://abc.lambda-microvm.us-east-1.on.aws or http://127.0.0.1:4100 */
  endpoint: string;
  startedAt: number;
}

export interface Spawner {
  /** Start a host for this tenant; resolves once it accepts requests. */
  spawn(tenant: string): Promise<HostRef>;
  /** Extra headers for requests to this host (e.g. the MicroVM auth token). */
  headers?(ref: HostRef): Promise<Record<string, string>>;
  stop?(ref: HostRef): Promise<void>;
  /** Hosts older than this are replaced proactively (MicroVMs live at most 8 hours). */
  maxAgeMs?: number;
}

export interface RouterOptions {
  store: BlobStore;
  spawner: Spawner;
  /** Key prefix for tenants (same as BLOBGRES_PREFIX). Default "tenants". */
  prefix?: string;
  /** BLOBGRES_TOKEN: requests are checked before a host is started for them. */
  secret: string;
  /** Per-request timeout to a host. Default 60s. */
  timeoutMs?: number;
  /** BLOBGRES_AUTO_CREATE=1 on the hosts: start one for a database that doesn't exist yet, too. */
  autoCreate?: boolean;
  /** BLOBGRES_CORS_ORIGIN: origins browsers may call from. */
  corsOrigin?: string;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

type Owner = { ref: HostRef; etag: string | null };

class ConnectionRefused extends Error {}

function unknownOutcome(timeout = false) {
  return Response.json({ error: {
    code: "OUTCOME_UNKNOWN",
    message: "tenant host " + (timeout ? "timed out" : "lost its reply") +
      ". Request outcome unknown. Check the database or repeat a keyed batch with the same key.",
  } }, { status: timeout ? 504 : 502 });
}

const shuttingDown = () =>
  Response.json({ error: { message: "the router is shutting down", code: "57P03", retryable: true } }, { status: 503, headers: { connection: "close" } });

/** The error code (or "retryable") of a reply that says the request did not run, else null. */
async function retryable(res: Response): Promise<string | null> {
  const body: any = await res.clone().json().catch(() => null);
  return body?.error?.retryable ? (body.error.code ?? "retryable") : null;
}

export class Router {
  private cache = new Map<string, Owner>();
  private starting = new Map<string, Promise<Owner>>();
  private readonly relays = new Set<ServerSocket<Relay>>();
  private readonly streams = new Set<AbortController>();
  private inflight = 0;
  private stopping = false;
  readonly prefix: string;
  stats = { spawned: 0, forwarded: 0, replaced: 0 };

  constructor(readonly o: RouterOptions) {
    this.prefix = (o.prefix ?? "tenants").replace(/\/+$/, "");
  }

  private ownerKey(tenant: string) {
    return `${this.prefix}/${tenant}/OWNER`;
  }

  private log(msg: string, extra?: Record<string, unknown>) {
    this.o.log?.(msg, extra);
  }

  private async readOwner(tenant: string): Promise<Owner | null> {
    const got = await this.o.store.get(this.ownerKey(tenant));
    if (!got) return null;
    return { ref: JSON.parse(new TextDecoder().decode(got.body)), etag: got.etag };
  }

  /**
   * The tenant's host: cached, else the registry's, else a new one. `replace` names a host that
   * failed: if the registry still points at it, a new host takes its place. Only `create` starts
   * a host for a database that doesn't exist (every database has a HEAD from its creation on).
   */
  async owner(tenant: string, replace?: HostRef, create = !!this.o.autoCreate): Promise<Owner> {
    if (!replace) {
      const c = this.cache.get(tenant);
      if (c && !this.tooOld(c.ref)) {
        // Replace hosts nearing their maximum age in the background, before a request has to
        // wait for one. The new host seals the journal before it is registered, so requests still
        // in flight on the old one can no longer commit: resending them to the new one is safe.
        if (this.tooOld(c.ref, 0.9) && !this.starting.has(tenant)) {
          void this.owner(tenant, c.ref).catch((e) => this.log("background replacement failed", { tenant, error: String(e) }));
        }
        return c;
      }
    }
    const inflight = this.starting.get(tenant);
    if (inflight) return inflight.catch((e) => (create && e instanceof UnknownDatabase ? this.owner(tenant, replace, create) : Promise.reject(e)));
    const p = (async (): Promise<Owner> => {
      const cur = await this.readOwner(tenant);
      const stale = !cur || (replace && cur.ref.id === replace.id) || this.tooOld(cur.ref);
      if (cur && !stale) {
        this.cache.set(tenant, cur);
        return cur;
      }
      if (!create && !(await this.o.store.get(`${this.prefix}/${tenant}/HEAD`))) throw new UnknownDatabase(tenant);
      const ref = await this.o.spawner.spawn(tenant);
      this.stats.spawned++;
      if (cur) this.stats.replaced++;
      const etag = await this.o.store.put(
        this.ownerKey(tenant),
        new TextEncoder().encode(JSON.stringify(ref)),
        cur?.etag ? { ifMatch: cur.etag } : { ifNoneMatch: "*" },
      );
      if (!etag) {
        // Another router registered a host first: use theirs, stop ours.
        await this.o.spawner.stop?.(ref).catch(() => {});
        const winner = await this.readOwner(tenant);
        if (!winner) throw new Error(`could not register a host for ${tenant}`);
        this.cache.set(tenant, winner);
        return winner;
      }
      if (cur) await this.o.spawner.stop?.(cur.ref).catch(() => {});
      this.log("host registered", { tenant, id: ref.id, replaced: cur?.ref.id ?? null });
      const own = { ref, etag };
      this.cache.set(tenant, own);
      return own;
    })().finally(() => this.starting.delete(tenant));
    this.starting.set(tenant, p);
    return p;
  }

  private tooOld(ref: HostRef, fraction = 1) {
    const max = this.o.spawner.maxAgeMs;
    return max !== undefined && Date.now() - ref.startedAt > max * fraction;
  }

  private async authorized(req: Request, tenant: string, action: string) {
    const auth = req.headers.get("authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    // Tenant tokens can't create; the host says so, but there may be none to ask.
    if (action === "create") return !!token && (await safeEqual(token, this.o.secret));
    return this.tokenOk(token, tenant);
  }

  private async tokenOk(token: string, tenant: string) {
    if (!token) return false;
    if (await safeEqual(token, this.o.secret)) return true;
    return token.startsWith("t1.") && (await safeEqual(token, await tenantToken(this.o.secret, tenant)));
  }

  /**
   * Options of serve(): the HTTP API, plus pgwire over a WebSocket at /v1/tenants/:db/pgwire. The
   * router reads the startup and password itself, so no host is started for a bad password,
   * then opens the same WebSocket to the database's host and relays bytes both ways.
   */
  serve() {
    return {
      fetch: (req: Request, server: Upgrader<Relay>): Response | Promise<Response> | undefined => {
        const tenant = pgwireTenant(req);
        if (tenant) {
          const data: Relay = { tenant, phase: "auth", queue: [], strip: AUTH_CLEARTEXT.length };
          return server.upgrade(req, { data }) ? undefined : new Response("websocket upgrade failed", { status: 400 });
        }
        return this.fetch(req);
      },
      websocket: {
        open: (ws: ServerSocket<Relay>) => {
          this.relays.add(ws);
          ws.data.reader = new StartupReader((b) => void ws.sendBinary(b));
          ws.data.ping = setInterval(() => ws.ping(), WS_PING_MS);
        },
        message: (ws: ServerSocket<Relay>, m: string | Buffer) => {
          const r = ws.data;
          const chunk = typeof m === "string" ? new TextEncoder().encode(m) : new Uint8Array(m);
          if (r.phase === "open") return void r.upstream!.send(chunk);
          if (r.phase === "connecting") return void r.queue.push(chunk);
          if (r.phase !== "auth") return;
          const got = r.reader!.feed(chunk);
          if (got === null) return;
          const fail = (message: string, code: string) => {
            ws.sendBinary(errorResponse(message, code));
            ws.close();
          };
          if (typeof got === "string") return fail(got, "08P01");
          if ("cancel" in got) {
            r.phase = "connecting";
            r.cancel = true;
            return void this.relay(ws, [got.cancel]).catch(() => ws.close());
          }
          if (r.reader!.database !== r.tenant) return fail(`this endpoint serves database "${r.tenant}" only`, "3D000");
          r.phase = "connecting";
          if (got.rest.length) r.queue.push(got.rest);
          void (async () => {
            if (!(await this.tokenOk(got.password, r.tenant))) return fail(`password authentication failed for database "${r.tenant}"`, "28P01");
            await this.relay(ws, [got.startup, got.passwordMsg]);
          })().catch((e) => fail(String(e?.message ?? e), e instanceof UnknownDatabase ? e.code : "57P03"));
        },
        close: (ws: ServerSocket<Relay>) => {
          this.relays.delete(ws);
          clearInterval(ws.data.ping);
          ws.data.phase = "closed";
          ws.data.upstream?.close();
        },
      },
    };
  }

  private async relay(ws: ServerSocket<Relay>, first: Uint8Array[]) {
    const r = ws.data;
    // With no host running there is nothing to cancel.
    const running = r.cancel ? (this.cache.get(r.tenant) ?? (await this.readOwner(r.tenant))) : undefined;
    if (running === null) return void ws.close();
    let owner = running ?? (await this.owner(r.tenant));
    for (let attempt = 0; ; attempt++) {
      const url = `${owner.ref.endpoint.replace(/\/+$/, "").replace(/^http/, "ws")}/v1/tenants/${encodeURIComponent(r.tenant)}/pgwire`;
      const headers = (await this.o.spawner.headers?.(owner.ref)) ?? {};
      const up = new WebSocket(url, { headers } as any);
      up.binaryType = "arraybuffer";
      const opened = await new Promise<boolean>((resolve) => {
        up.onopen = () => resolve(true);
        up.onerror = () => resolve(false);
        up.onclose = () => resolve(false);
      });
      if (r.phase === "closed") return void up.close();
      if (!opened) {
        // Could not connect: nothing ran, so a replacement host can take the connection.
        this.log("host unreachable (pgwire)", { tenant: r.tenant, id: owner.ref.id });
        if (attempt >= 1 || r.cancel) throw new Error("tenant host unavailable");
        this.cache.delete(r.tenant);
        owner = await this.owner(r.tenant, owner.ref);
        continue;
      }
      r.upstream = up;
      up.onmessage = (e) => {
        let b = new Uint8Array(e.data as ArrayBuffer);
        if (r.strip) {
          // The host's own password request, already sent by the router. Anything else (a host
          // refusing the startup) is passed on whole, and the route is looked up again next time.
          const at = AUTH_CLEARTEXT.length - r.strip;
          const n = Math.min(r.strip, b.length);
          if (b.subarray(0, n).every((x, i) => x === AUTH_CLEARTEXT[at + i])) {
            r.strip -= n;
            b = b.subarray(n);
          } else {
            r.strip = 0;
            this.cache.delete(r.tenant);
          }
        }
        // A fenced host ends the connection; the next one is routed to its successor.
        if (b.length && new TextDecoder().decode(b).includes("database is fenced")) this.cache.delete(r.tenant);
        if (b.length && ws.sendBinary(b) === 0) ws.close(1011, "backpressure");
      };
      up.onclose = () => ws.close();
      up.onerror = () => ws.close();
      for (const b of first) up.send(b);
      for (const b of r.queue) up.send(b);
      r.queue = [];
      r.phase = "open";
      this.stats.forwarded++;
      return;
    }
  }

  fetch = async (req: Request): Promise<Response> => {
    const cors = { BLOBGRES_CORS_ORIGIN: this.o.corsOrigin };
    const pre = preflight(req, cors);
    if (pre) return pre;
    this.inflight++;
    try {
      return withCors(req, cors, this.stopping ? shuttingDown() : await this.route(req));
    } finally {
      this.inflight--;
    }
  };

  /** Let requests in flight finish, then end streams and connections. */
  async stop(ms = 8000) {
    this.stopping = true;
    const deadline = Date.now() + ms;
    while (this.inflight > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    for (const s of this.streams) s.abort();
    for (const ws of this.relays) ws.close(1001, "shutting down");
  }

  private async route(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/healthz") return Response.json({ ok: true, router: true });
    const m = /^\/v1\/tenants\/([^/]+)\/([a-z-]+)$/.exec(url.pathname);
    if (!m) return Response.json({ error: { message: "not found" } }, { status: 404 });
    let tenant: string;
    try {
      tenant = decodeURIComponent(m[1]);
    } catch {
      return Response.json({ error: { message: "invalid tenant id" } }, { status: 400 });
    }
    if (!TENANT_RE.test(tenant)) return Response.json({ error: { message: "invalid tenant id" } }, { status: 400 });
    // Never start a host for a request that would be refused anyway.
    if (!(await this.authorized(req, tenant, m[2]))) return Response.json({ error: { message: "unauthorized" } }, { status: 401 });

    const body = req.method === "GET" || req.method === "HEAD" ? undefined : new Uint8Array(await req.arrayBuffer());
    let owner: Owner;
    try {
      owner = await this.owner(tenant, undefined, m[2] === "create" || this.o.autoCreate);
    } catch (e) {
      if (!(e instanceof UnknownDatabase)) throw e;
      return Response.json({ error: { message: e.message, code: e.code, missing: true } }, { status: 404 });
    }
    for (let attempt = 0; ; attempt++) {
      let res: Response | null = null;
      try {
        res = await this.forward(owner.ref, req, url, body);
      } catch (e: any) {
        // A reset, timeout or broken response body can follow a successful commit.
        if (body && !(e instanceof ConnectionRefused)) {
          return unknownOutcome(e?.name === "AbortError" || e?.name === "TimeoutError");
        }
        this.log("host unreachable", { tenant, id: owner.ref.id, error: String(e) });
      }
      // The host says it did not run this: it is shutting down (start another), or cold data
      // arrived meanwhile (the client sends it again).
      const refused = res?.status === 503 ? await retryable(res) : null;
      if (refused && refused !== "57P03") return res!;
      const gatewayFailure = res && !refused && [502, 503, 504].includes(res.status);
      if (body && gatewayFailure) return unknownOutcome(res?.status === 504);
      // 421 is rejected before dispatch. A fenced engine cannot publish its commit.
      const retry = !res || refused || gatewayFailure || res.status === 421 || (res.status === 409 && (await this.isFenced(res)));
      if (!retry) {
        this.stats.forwarded++;
        if (m[2] === "destroy" && res!.ok) {
          this.cache.delete(tenant);
          await this.o.spawner.stop?.(owner.ref).catch(() => {});
        }
        return res!;
      }
      if (attempt >= 1 || this.stopping) return res ?? Response.json({ error: { message: "tenant host unavailable" } }, { status: 503 });
      this.cache.delete(tenant);
      // Unreachable or misrouted: replace it if the registry still names it. Fenced: another
      // host owns the tenant now; follow the registry (it may take a moment to be updated).
      if (res && res.status === 409) {
        let next = await this.owner(tenant);
        for (let i = 0; i < 20 && next.ref.id === owner.ref.id; i++) {
          await new Promise((r) => setTimeout(r, 250));
          this.cache.delete(tenant);
          next = await this.owner(tenant);
        }
        owner = next.ref.id === owner.ref.id ? await this.owner(tenant, owner.ref) : next;
      } else {
        owner = await this.owner(tenant, owner.ref, true);
      }
    }
  }

  private async isFenced(res: Response) {
    try {
      const j: any = await res.clone().json();
      return !!j?.error?.fenced;
    } catch {
      return false;
    }
  }

  private async forward(ref: HostRef, req: Request, url: URL, body: Uint8Array | undefined) {
    const headers = new Headers();
    for (const h of ["authorization", "content-type", "accept"]) {
      const v = req.headers.get(h);
      if (v) headers.set(h, v);
    }
    for (const [k, v] of Object.entries((await this.o.spawner.headers?.(ref)) ?? {})) headers.set(k, v);
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), this.o.timeoutMs ?? 60_000);
    // A listen or live stream ends when the client goes away.
    req.signal?.addEventListener("abort", () => ac.abort(), { once: true });
    try {
      const r = await fetch(`${ref.endpoint.replace(/\/+$/, "")}${url.pathname}${url.search}`, { method: req.method, headers, body: body as BodyInit | undefined, signal: ac.signal, redirect: "error" })
        .catch((e) => {
          if (e?.code === "ECONNREFUSED" || e?.cause?.code === "ECONNREFUSED") throw new ConnectionRefused();
          throw e;
        });
      if (r.headers.get("content-type")?.startsWith("text/event-stream")) {
        // Streams run as long as the client keeps them: no request timeout, no buffering.
        clearTimeout(t);
        this.streams.add(ac);
        ac.signal.addEventListener("abort", () => this.streams.delete(ac), { once: true });
        return new Response(r.body, { status: r.status, headers: r.headers });
      }
      const out = new Headers({ "content-type": r.headers.get("content-type") ?? "application/json" });
      const timing = r.headers.get("server-timing");
      if (timing) out.set("server-timing", timing);
      return new Response(await r.arrayBuffer(), { status: r.status, headers: out });
    } finally {
      clearTimeout(t);
    }
  }
}
