import { encodeParam, jsonParam, reviveFloats } from "../server/encoding";
import type { CreateResult, QueryResult, RowMode, Statement, TransactionOptions, TenantStatus, RpcError, ForkResult, History } from "../types";
export type { CreateResult, QueryResult, RowMode, Statement, TransactionOptions, TenantStatus, RpcError, ForkResult, History } from "../types";

export interface ClientOptions {
  /** Base URL of the deployed Worker, e.g. https://blobgres.example.workers.dev */
  url: string;
  /** BLOBGRES_TOKEN, or a tenant token from tenantToken() (limited to one tenant's queries). */
  token: string;
  fetch?: typeof fetch;
  /** Per-request timeout. Default 60s; 0 disables. */
  timeoutMs?: number;
}

/**
 * Derive a token that can only query one tenant (query, exec, transaction, status, history).
 * Run this on your server with BLOBGRES_TOKEN; hand the result to code you trust less.
 */
export async function tenantToken(adminToken: string, tenant: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(adminToken), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`tenant:${tenant}`)));
  let bin = "";
  for (const b of sig) bin += String.fromCharCode(b);
  return "t1." + btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export class BlobgresError extends Error {
  code?: string;
  detail?: string;
  hint?: string;
  position?: string;
  fenced?: boolean;
  conflict?: boolean;
  invalid?: boolean;
  /** There is no database of this name: create() makes one. */
  missing?: boolean;
  /** Cold data was fetched while running the request; sending it again will succeed. */
  retryable?: boolean;
  status: number;
  constructor(status: number, e: RpcError) {
    super(e.message);
    this.name = "BlobgresError";
    Object.assign(this, e);
    this.status = status;
  }
}

/** A NOTIFY delivered to tenant.listen(). */
export interface Notification {
  channel: string;
  payload: string;
}

/** An open listen or live stream. */
export interface Subscription {
  /** End the stream. */
  close(): void;
  /** Resolves when the stream ends: undefined after close(), the error otherwise. */
  readonly closed: Promise<Error | undefined>;
}

export interface SubscribeOptions {
  /** Called once when the stream ends, with the error unless close() ended it. */
  onClose?: (error?: Error) => void;
  /** Aborting it closes the stream. */
  signal?: AbortSignal;
}

const encodeParams = (params: unknown[]) => params.map(encodeParam);

/**
 * HTTP client for one tenant database, for Vercel, Node, Bun, Workers and browsers. In a browser use
 * a tenant token: anyone who can open the page can read the token it carries.
 */
export class TenantClient {
  constructor(private o: ClientOptions, readonly tenant: string) {}

  private async call<T>(method: "GET" | "POST", action: string, body?: unknown): Promise<T> {
    try {
      return await this.callOnce<T>(method, action, body);
    } catch (e) {
      // "retryable" means the server did not run the request and it is safe to send again (cold
      // data was fetched meanwhile): retry once.
      if (e instanceof BlobgresError && e.retryable) return this.callOnce<T>(method, action, body);
      throw e;
    }
  }

  private async callOnce<T>(method: "GET" | "POST", action: string, body?: unknown): Promise<T> {
    const f = this.o.fetch ?? fetch;
    const timeout = this.o.timeoutMs ?? 60_000;
    const payload = body ? JSON.stringify(body, jsonParam) : undefined;
    let res: Response;
    let text: string;
    try {
      res = await f(`${this.o.url.replace(/\/+$/, "")}/v1/tenants/${encodeURIComponent(this.tenant)}/${action}`, {
        method,
        headers: { authorization: `Bearer ${this.o.token}`, ...(body ? { "content-type": "application/json" } : {}) },
        body: payload,
        signal: timeout > 0 ? AbortSignal.timeout(timeout) : undefined,
      });
      text = await res.text();
    } catch (e: any) {
      const cause = e?.name === "TimeoutError" ? `request timed out after ${timeout}ms` : String(e?.message ?? e);
      if (method === "POST") throw new BlobgresError(0, { message: `${cause} (${method} ${action}). Request outcome unknown.`, code: "OUTCOME_UNKNOWN" });
      if (e?.name === "TimeoutError") throw new BlobgresError(0, { message: `${cause} (${method} ${action})` });
      throw e;
    }
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      throw new BlobgresError(res.status, { message: `non-JSON response (${res.status}): ${text.slice(0, 200)}`, code: method === "POST" ? "OUTCOME_UNKNOWN" : undefined });
    }
    if (!res.ok) throw new BlobgresError(res.status, data?.error ?? { message: `HTTP ${res.status}` });
    return reviveFloats(data) as T;
  }

  /**
   * Open a server-sent event stream and resolve once its first event of type `first` arrives.
   * The timeout covers only that wait.
   */
  private async subscribe(action: string, body: unknown, first: string, onEvent: (event: string, data: any) => void, opts: SubscribeOptions): Promise<Subscription> {
    const f = this.o.fetch ?? fetch;
    const timeout = this.o.timeoutMs ?? 60_000;
    const ac = new AbortController();
    let closedByUser = false;
    let reader: ReadableStreamDefaultReader<string> | undefined;
    // A fetch that doesn't wire the signal to the body (in-process handlers) needs the cancel.
    const stop = () => {
      ac.abort();
      void reader?.cancel().catch(() => {});
    };
    const close = () => {
      closedByUser = true;
      stop();
    };
    if (opts.signal?.aborted) throw new BlobgresError(0, { message: `${action} aborted` });
    opts.signal?.addEventListener("abort", close, { once: true });
    const timer = timeout > 0 ? setTimeout(stop, timeout) : undefined;
    let res: Response;
    try {
      res = await f(`${this.o.url.replace(/\/+$/, "")}/v1/tenants/${encodeURIComponent(this.tenant)}/${action}`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.o.token}`, "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify(body, jsonParam),
        signal: ac.signal,
      });
    } catch (e: any) {
      clearTimeout(timer);
      throw new BlobgresError(0, { message: ac.signal.aborted && !closedByUser ? `${action} timed out after ${timeout}ms` : String(e?.message ?? e) });
    }
    if (!res.ok || !res.body) {
      clearTimeout(timer);
      const text = await res.text().catch(() => "");
      let error: RpcError = { message: `HTTP ${res.status}: ${text.slice(0, 200)}` };
      try {
        error = JSON.parse(text).error ?? error;
      } catch {}
      throw new BlobgresError(res.status, error);
    }
    let ready!: () => void;
    let fail!: (e: Error) => void;
    const started = new Promise<void>((resolve, reject) => ((ready = resolve), (fail = reject)));
    let done!: (e: Error | undefined) => void;
    const closed = new Promise<Error | undefined>((r) => (done = r));
    void (async () => {
      reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
      let buf = "";
      let error: Error | undefined;
      try {
        for (;;) {
          const { value, done: end } = await reader!.read();
          if (end) break;
          buf += value;
          let at: number;
          while ((at = buf.indexOf("\n\n")) >= 0) {
            const block = buf.slice(0, at);
            buf = buf.slice(at + 2);
            let event = "message";
            const data: string[] = [];
            for (const line of block.split("\n")) {
              if (line.startsWith("event:")) event = line.slice(6).trim();
              else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
            }
            if (!data.length) continue;
            const parsed = JSON.parse(data.join("\n"));
            if (event === "error") {
              error = new BlobgresError(200, parsed);
              stop();
              break;
            }
            if (event !== "ready") onEvent(event, parsed);
            if (event === first) {
              clearTimeout(timer);
              ready();
            }
          }
          if (error) break;
        }
      } catch (e: any) {
        if (!closedByUser) error ??= ac.signal.aborted && timer ? new BlobgresError(0, { message: `${action} timed out after ${timeout}ms` }) : e;
      }
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", close);
      if (!error && !closedByUser) error = new BlobgresError(0, { message: `${action} stream ended` });
      fail(error ?? new BlobgresError(0, { message: `${action} closed` }));
      done(error);
      opts.onClose?.(error);
    })();
    await started;
    return { close, closed };
  }

  /**
   * Receive NOTIFYs on `channels` (any NOTIFY or pg_notify() on this database, from HTTP or
   * pgwire). Resolves once the database listens, so a NOTIFY sent afterwards is delivered.
   */
  listen(channels: string | string[], onNotification: (n: Notification) => void, opts: SubscribeOptions = {}) {
    return this.subscribe("listen", { channels: typeof channels === "string" ? [channels] : channels }, "ready", (event, data) => {
      if (event === "notification") onNotification(data as Notification);
    }, opts);
  }

  /**
   * Run a query now and again after every write to the database, calling `onResult` whenever the
   * result changes. Resolves after the first result has been passed to `onResult`.
   */
  live<T = Record<string, unknown>>(sql: string, params: unknown[], onResult: (r: QueryResult<T>) => void, opts: SubscribeOptions & { rowMode?: RowMode } = {}) {
    return this.subscribe("live", { sql, params: encodeParams(params), rowMode: opts.rowMode }, "rows", (event, data) => {
      if (event === "rows") onResult(reviveFloats(data as QueryResult<T>));
    }, opts);
  }

  /** Create this database. Resolves with created: false when it already exists. Needs BLOBGRES_TOKEN. */
  create() {
    return this.call<CreateResult>("POST", "create", {});
  }

  query<T = Record<string, unknown>>(sql: string, params: unknown[] = [], opts: { rowMode?: RowMode } = {}) {
    return this.call<QueryResult<T>>("POST", "query", { sql, params: encodeParams(params), rowMode: opts.rowMode });
  }

  /** Run several statements (no params) in one round trip. */
  exec(sql: string) {
    return this.call<QueryResult[]>("POST", "exec", { sql });
  }

  /** Run statements atomically in one round trip. */
  transaction(statements: Statement[], opts: TransactionOptions = {}) {
    return this.call<QueryResult[]>("POST", "transaction", { statements: statements.map((s) => (s.params ? { ...s, params: encodeParams(s.params) } : s)), rowMode: opts.rowMode, idempotencyKey: opts.idempotencyKey });
  }

  status() {
    return this.call<TenantStatus>("GET", "status");
  }

  /** Force an immediate replication to object storage (optionally a full base snapshot). */
  replicate(opts: { base?: boolean; detach?: boolean } = {}) {
    return this.call<Record<string, unknown>>("POST", "replicate", opts);
  }

  /**
   * Drop cold data from the tenant's local storage now (it stays in object storage and is
   * fetched back on first read). Commits pending changes first. Mostly for testing; the server
   * evicts on its own past BLOBGRES_LOCAL_MAX_MB.
   */
  evict(opts: { bytes?: number } = {}) {
    return this.call<{ freed: number; chunks: number }>("POST", "evict", opts);
  }

  collectGarbage(opts: { minAgeMs?: number } = {}) {
    return this.call<{ deleted: number }>("POST", "gc", opts);
  }

  /**
   * Fork this tenant into `to`. Data is shared by reference, so it is fast regardless of size;
   * the fork loads its data on first query. `at` picks a version from history().
   */
  async fork(to: string, opts: { at?: number; operationId?: string } = {}) {
    const r = await this.call<ForkResult>("POST", "fork", { to, at: opts.at, operationId: opts.operationId });
    return Object.assign(new TenantClient(this.o, r.tenant), { version: r.version });
  }

  /**
   * Stop sharing data with the database this one was forked from by writing a full snapshot of
   * its own. Afterwards the parent can garbage-collect or be destroyed independently.
   */
  detach() {
    return this.replicate({ base: true, detach: true });
  }

  /** Versions that can be forked from, and forks that currently share this tenant's data. */
  history() {
    return this.call<History>("GET", "history");
  }

  /** Permanently delete this tenant (local storage + bucket objects). */
  destroy() {
    return this.call<{ destroyed: string; objectsDeleted: number }>("POST", "destroy", { confirm: this.tenant });
  }

  resetFromRemote() {
    return this.call<Record<string, unknown>>("POST", "reset-from-remote", {});
  }
}

export function createClient(o: ClientOptions) {
  return {
    tenant: (id: string) => new TenantClient(o, id),
  };
}
