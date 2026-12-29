import { encodeParam, jsonParam, reviveFloats } from "../server/encoding.js";
/**
 * Derive a token that can only query one tenant (query, exec, transaction, status, history).
 * Run this on your server with BLOBGRES_TOKEN; hand the result to code you trust less.
 */
export async function tenantToken(adminToken, tenant) {
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(adminToken), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`tenant:${tenant}`)));
    let bin = "";
    for (const b of sig)
        bin += String.fromCharCode(b);
    return "t1." + btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export class BlobgresError extends Error {
    code;
    detail;
    hint;
    position;
    fenced;
    conflict;
    invalid;
    /** There is no database of this name: create() makes one. */
    missing;
    /** Cold data was fetched while running the request; sending it again will succeed. */
    retryable;
    status;
    constructor(status, e) {
        super(e.message);
        this.name = "BlobgresError";
        Object.assign(this, e);
        this.status = status;
    }
}
const encodeParams = (params) => params.map(encodeParam);
/**
 * HTTP client for one tenant database, for Vercel, Node, Bun, Workers and browsers. In a browser use
 * a tenant token: anyone who can open the page can read the token it carries.
 */
export class TenantClient {
    o;
    tenant;
    constructor(o, tenant) {
        this.o = o;
        this.tenant = tenant;
    }
    async call(method, action, body) {
        try {
            return await this.callOnce(method, action, body);
        }
        catch (e) {
            // "retryable" means the server did not run the request and it is safe to send again (cold
            // data was fetched meanwhile): retry once.
            if (e instanceof BlobgresError && e.retryable)
                return this.callOnce(method, action, body);
            throw e;
        }
    }
    async callOnce(method, action, body) {
        const f = this.o.fetch ?? fetch;
        const timeout = this.o.timeoutMs ?? 60_000;
        const payload = body ? JSON.stringify(body, jsonParam) : undefined;
        let res;
        let text;
        try {
            res = await f(`${this.o.url.replace(/\/+$/, "")}/v1/tenants/${encodeURIComponent(this.tenant)}/${action}`, {
                method,
                headers: { authorization: `Bearer ${this.o.token}`, ...(body ? { "content-type": "application/json" } : {}) },
                body: payload,
                signal: timeout > 0 ? AbortSignal.timeout(timeout) : undefined,
            });
            text = await res.text();
        }
        catch (e) {
            const cause = e?.name === "TimeoutError" ? `request timed out after ${timeout}ms` : String(e?.message ?? e);
            if (method === "POST")
                throw new BlobgresError(0, { message: `${cause} (${method} ${action}). Request outcome unknown.`, code: "OUTCOME_UNKNOWN" });
            if (e?.name === "TimeoutError")
                throw new BlobgresError(0, { message: `${cause} (${method} ${action})` });
            throw e;
        }
        let data;
        try {
            data = JSON.parse(text);
        }
        catch {
            throw new BlobgresError(res.status, { message: `non-JSON response (${res.status}): ${text.slice(0, 200)}`, code: method === "POST" ? "OUTCOME_UNKNOWN" : undefined });
        }
        if (!res.ok)
            throw new BlobgresError(res.status, data?.error ?? { message: `HTTP ${res.status}` });
        return reviveFloats(data);
    }
    /**
     * Open a server-sent event stream and resolve once its first event of type `first` arrives.
     * The timeout covers only that wait.
     */
    async subscribe(action, body, first, onEvent, opts) {
        const f = this.o.fetch ?? fetch;
        const timeout = this.o.timeoutMs ?? 60_000;
        const ac = new AbortController();
        let closedByUser = false;
        let reader;
        // A fetch that doesn't wire the signal to the body (in-process handlers) needs the cancel.
        const stop = () => {
            ac.abort();
            void reader?.cancel().catch(() => { });
        };
        const close = () => {
            closedByUser = true;
            stop();
        };
        if (opts.signal?.aborted)
            throw new BlobgresError(0, { message: `${action} aborted` });
        opts.signal?.addEventListener("abort", close, { once: true });
        const timer = timeout > 0 ? setTimeout(stop, timeout) : undefined;
        let res;
        try {
            res = await f(`${this.o.url.replace(/\/+$/, "")}/v1/tenants/${encodeURIComponent(this.tenant)}/${action}`, {
                method: "POST",
                headers: { authorization: `Bearer ${this.o.token}`, "content-type": "application/json", accept: "text/event-stream" },
                body: JSON.stringify(body, jsonParam),
                signal: ac.signal,
            });
        }
        catch (e) {
            clearTimeout(timer);
            throw new BlobgresError(0, { message: ac.signal.aborted && !closedByUser ? `${action} timed out after ${timeout}ms` : String(e?.message ?? e) });
        }
        if (!res.ok || !res.body) {
            clearTimeout(timer);
            const text = await res.text().catch(() => "");
            let error = { message: `HTTP ${res.status}: ${text.slice(0, 200)}` };
            try {
                error = JSON.parse(text).error ?? error;
            }
            catch { }
            throw new BlobgresError(res.status, error);
        }
        let ready;
        let fail;
        const started = new Promise((resolve, reject) => ((ready = resolve), (fail = reject)));
        let done;
        const closed = new Promise((r) => (done = r));
        void (async () => {
            reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
            let buf = "";
            let error;
            try {
                for (;;) {
                    const { value, done: end } = await reader.read();
                    if (end)
                        break;
                    buf += value;
                    let at;
                    while ((at = buf.indexOf("\n\n")) >= 0) {
                        const block = buf.slice(0, at);
                        buf = buf.slice(at + 2);
                        let event = "message";
                        const data = [];
                        for (const line of block.split("\n")) {
                            if (line.startsWith("event:"))
                                event = line.slice(6).trim();
                            else if (line.startsWith("data:"))
                                data.push(line.slice(5).replace(/^ /, ""));
                        }
                        if (!data.length)
                            continue;
                        const parsed = JSON.parse(data.join("\n"));
                        if (event === "error") {
                            error = new BlobgresError(200, parsed);
                            stop();
                            break;
                        }
                        if (event !== "ready")
                            onEvent(event, parsed);
                        if (event === first) {
                            clearTimeout(timer);
                            ready();
                        }
                    }
                    if (error)
                        break;
                }
            }
            catch (e) {
                if (!closedByUser)
                    error ??= ac.signal.aborted && timer ? new BlobgresError(0, { message: `${action} timed out after ${timeout}ms` }) : e;
            }
            clearTimeout(timer);
            opts.signal?.removeEventListener("abort", close);
            if (!error && !closedByUser)
                error = new BlobgresError(0, { message: `${action} stream ended` });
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
    listen(channels, onNotification, opts = {}) {
        return this.subscribe("listen", { channels: typeof channels === "string" ? [channels] : channels }, "ready", (event, data) => {
            if (event === "notification")
                onNotification(data);
        }, opts);
    }
    /**
     * Run a query now and again after every write to the database, calling `onResult` whenever the
     * result changes. Resolves after the first result has been passed to `onResult`.
     */
    live(sql, params, onResult, opts = {}) {
        return this.subscribe("live", { sql, params: encodeParams(params), rowMode: opts.rowMode }, "rows", (event, data) => {
            if (event === "rows")
                onResult(reviveFloats(data));
        }, opts);
    }
    /** Create this database. Resolves with created: false when it already exists. Needs BLOBGRES_TOKEN. */
    create() {
        return this.call("POST", "create", {});
    }
    query(sql, params = [], opts = {}) {
        return this.call("POST", "query", { sql, params: encodeParams(params), rowMode: opts.rowMode });
    }
    /** Run several statements (no params) in one round trip. */
    exec(sql) {
        return this.call("POST", "exec", { sql });
    }
    /** Run statements atomically in one round trip. */
    transaction(statements, opts = {}) {
        return this.call("POST", "transaction", { statements: statements.map((s) => (s.params ? { ...s, params: encodeParams(s.params) } : s)), rowMode: opts.rowMode, idempotencyKey: opts.idempotencyKey });
    }
    status() {
        return this.call("GET", "status");
    }
    /** Force an immediate replication to object storage (optionally a full base snapshot). */
    replicate(opts = {}) {
        return this.call("POST", "replicate", opts);
    }
    /**
     * Drop cold data from the tenant's local storage now (it stays in object storage and is
     * fetched back on first read). Commits pending changes first. Mostly for testing; the server
     * evicts on its own past BLOBGRES_LOCAL_MAX_MB.
     */
    evict(opts = {}) {
        return this.call("POST", "evict", opts);
    }
    collectGarbage(opts = {}) {
        return this.call("POST", "gc", opts);
    }
    /**
     * Fork this tenant into `to`. Data is shared by reference, so it is fast regardless of size;
     * the fork loads its data on first query. `at` picks a version from history().
     */
    async fork(to, opts = {}) {
        const r = await this.call("POST", "fork", { to, at: opts.at, operationId: opts.operationId });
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
        return this.call("GET", "history");
    }
    /** Permanently delete this tenant (local storage + bucket objects). */
    destroy() {
        return this.call("POST", "destroy", { confirm: this.tenant });
    }
    resetFromRemote() {
        return this.call("POST", "reset-from-remote", {});
    }
}
export function createClient(o) {
    return {
        tenant: (id) => new TenantClient(o, id),
    };
}
