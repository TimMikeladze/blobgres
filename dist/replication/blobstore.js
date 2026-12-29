import { AwsClient } from "aws4fetch";
/** Wait for every in-flight storage operation before a failing restore can be retried. */
export async function finishReads(work) {
    const results = await Promise.allSettled(work);
    for (const result of results)
        if (result.status === "rejected")
            throw result.reason;
}
export class PreconditionFailed extends Error {
}
export class S3Store {
    get id() {
        return this.base;
    }
    aws;
    base;
    deleteConcurrency;
    constructor(o) {
        this.aws = new AwsClient({
            accessKeyId: o.accessKeyId,
            secretAccessKey: o.secretAccessKey,
            sessionToken: o.sessionToken,
            service: "s3",
            region: o.region ?? "auto",
            retries: 3,
        });
        const endpoint = new URL(o.endpoint);
        const virtual = o.virtualHosted ?? endpoint.hostname.endsWith(".tigris.dev");
        this.base = virtual
            ? `${endpoint.protocol}//${o.bucket}.${endpoint.host}`
            : `${o.endpoint.replace(/\/+$/, "")}/${o.bucket}`;
        this.deleteConcurrency = o.deleteConcurrency ?? 8;
    }
    url(key, query = "") {
        return `${this.base}/${key.split("/").map(encodeURIComponent).join("/")}${query}`;
    }
    async get(key) {
        const res = await this.aws.fetch(this.url(key));
        if (res.status === 404)
            return null;
        if (!res.ok)
            throw new Error(`S3 GET ${key}: ${res.status} ${await res.text()}`);
        return { body: new Uint8Array(await res.arrayBuffer()), etag: res.headers.get("etag") ?? "" };
    }
    async getRange(key, offset, length) {
        if (length === 0)
            return new Uint8Array(0);
        const res = await this.aws.fetch(this.url(key), { headers: { range: `bytes=${offset}-${offset + length - 1}` } });
        if (res.status === 404)
            return null;
        if (!res.ok)
            throw new Error(`S3 GET range ${key}: ${res.status} ${await res.text()}`);
        const body = new Uint8Array(await res.arrayBuffer());
        // A server that ignores Range returns the whole object (200): slice it ourselves.
        return res.status === 206 ? body : body.subarray(offset, offset + length);
    }
    async put(key, body, cond) {
        const headers = { "content-type": "application/octet-stream" };
        if (cond?.ifMatch)
            headers["if-match"] = cond.ifMatch;
        if (cond?.ifNoneMatch)
            headers["if-none-match"] = cond.ifNoneMatch;
        const res = await this.aws.fetch(this.url(key), { method: "PUT", body: body, headers });
        if (res.status === 412 || res.status === 409) {
            await res.body?.cancel();
            return null;
        }
        if (!res.ok)
            throw new Error(`S3 PUT ${key}: ${res.status} ${await res.text()}`);
        await res.body?.cancel();
        return res.headers.get("etag") ?? "";
    }
    async delete(keys) {
        let i = 0;
        const worker = async () => {
            while (i < keys.length) {
                const key = keys[i++];
                const res = await this.aws.fetch(this.url(key), { method: "DELETE" });
                await res.body?.cancel();
                if (!res.ok && res.status !== 404)
                    throw new Error(`S3 DELETE ${key}: ${res.status}`);
            }
        };
        await Promise.all(Array.from({ length: Math.min(this.deleteConcurrency, keys.length) }, worker));
    }
    async list(prefix) {
        const out = [];
        let token;
        do {
            const q = new URLSearchParams({ "list-type": "2", prefix });
            if (token)
                q.set("continuation-token", token);
            const res = await this.aws.fetch(`${this.base}?${q}`);
            if (!res.ok)
                throw new Error(`S3 LIST ${prefix}: ${res.status} ${await res.text()}`);
            const xml = await res.text();
            for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
                const key = decodeXml(/<Key>([\s\S]*?)<\/Key>/.exec(m[1])?.[1] ?? "");
                const lm = Date.parse(/<LastModified>([\s\S]*?)<\/LastModified>/.exec(m[1])?.[1] ?? "") || 0;
                out.push({ key, lastModified: lm });
            }
            token = /<IsTruncated>true<\/IsTruncated>/.test(xml)
                ? decodeXml(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1] ?? "")
                : undefined;
        } while (token);
        return out;
    }
}
const decodeXml = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
export class R2Store {
    bucket;
    constructor(bucket) {
        this.bucket = bucket;
    }
    async get(key) {
        const obj = await this.bucket.get(key);
        if (!obj)
            return null;
        return { body: new Uint8Array(await obj.arrayBuffer()), etag: obj.etag };
    }
    async getRange(key, offset, length) {
        if (length === 0)
            return new Uint8Array(0);
        const obj = await this.bucket.get(key, { range: { offset, length } });
        if (!obj)
            return null;
        return new Uint8Array(await obj.arrayBuffer());
    }
    async put(key, body, cond) {
        let onlyIf;
        if (cond?.ifMatch)
            onlyIf = { etagMatches: cond.ifMatch };
        else if (cond?.ifNoneMatch)
            onlyIf = new Headers({ "if-none-match": "*" });
        const res = await this.bucket.put(key, body, onlyIf ? { onlyIf } : undefined);
        return res ? res.etag : null;
    }
    async delete(keys) {
        for (let i = 0; i < keys.length; i += 1000)
            await this.bucket.delete(keys.slice(i, i + 1000));
    }
    async list(prefix) {
        const out = [];
        let cursor;
        do {
            const r = await this.bucket.list({ prefix, cursor, limit: 1000 });
            for (const o of r.objects)
                out.push({ key: o.key, lastModified: o.uploaded.getTime() });
            cursor = r.truncated ? r.cursor : undefined;
        } while (cursor);
        return out;
    }
}
// ------------------------------------------------------------------ In-memory (tests)
export class MemoryStore {
    id = `memory:${crypto.randomUUID()}`;
    objects = new Map();
    n = 0;
    ops = { get: 0, put: 0, delete: 0, list: 0, range: 0 };
    /** Inject failures: called before every operation. */
    hook;
    async get(key) {
        this.ops.get++;
        this.hook?.("get", key);
        const o = this.objects.get(key);
        return o ? { body: o.body.slice(), etag: o.etag } : null;
    }
    /** Emulates S3 Express One Zone appends (WriteOffsetBytes). Enabled with `appendable`. */
    appendable = false;
    appendBufs = new Map();
    get append() {
        if (!this.appendable)
            return undefined;
        return async (key, offset, body) => {
            this.ops.put++;
            this.hook?.("put", key);
            const cur = this.objects.get(key);
            if ((cur?.body.length ?? 0) !== offset || (!cur && offset !== 0))
                return false;
            // Grow a backing buffer geometrically: appends stay O(appended bytes), like the real thing.
            let buf = this.appendBufs.get(key);
            if (!buf || buf.buffer !== cur?.body.buffer || buf.length < offset + body.length) {
                const grown = new Uint8Array(Math.max(1024, (offset + body.length) * 2));
                if (cur)
                    grown.set(cur.body);
                buf = grown;
                this.appendBufs.set(key, buf);
            }
            buf.set(body, offset);
            this.objects.set(key, { body: buf.subarray(0, offset + body.length), etag: `"${++this.n}"`, lastModified: Date.now() });
            return true;
        };
    }
    async getRange(key, offset, length) {
        this.ops.range++;
        this.hook?.("get", key);
        const o = this.objects.get(key);
        return o ? o.body.slice(offset, offset + length) : null;
    }
    async put(key, body, cond) {
        this.ops.put++;
        this.hook?.("put", key);
        const cur = this.objects.get(key);
        if (cond?.ifNoneMatch && cur)
            return null;
        if (cond?.ifMatch && cur?.etag !== cond.ifMatch)
            return null;
        const etag = `"e${++this.n}"`;
        this.objects.set(key, { body: body.slice(), etag, lastModified: Date.now() });
        return etag;
    }
    async delete(keys) {
        this.ops.delete++;
        for (const k of keys) {
            this.hook?.("delete", k);
            this.objects.delete(k);
        }
    }
    async list(prefix) {
        this.ops.list++;
        this.hook?.("list", prefix);
        return [...this.objects.entries()]
            .filter(([k]) => k.startsWith(prefix))
            .map(([key, o]) => ({ key, lastModified: o.lastModified }));
    }
}
