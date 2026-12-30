import { S3Client, GetObjectCommand, PutObjectCommand, DeleteObjectsCommand, ListObjectsV2Command, } from "@aws-sdk/client-s3";
/**
 * BlobStore over the AWS SDK, for S3 Express One Zone directory buckets (session auth is handled
 * by the SDK) and, without `append`, for general purpose buckets too. Node/Bun only: the Workers
 * build uses S3Store/R2Store.
 */
export class SdkS3Store {
    bucket;
    client;
    get id() {
        return `s3://${this.bucket}`;
    }
    constructor(bucket, config = {}) {
        this.bucket = bucket;
        this.client = new S3Client(config);
    }
    /** Directory buckets are named `<name>--<az-id>--x-s3`. */
    get express() {
        return /--x-s3$/.test(this.bucket);
    }
    static code(e) {
        return String(e?.name ?? e?.Code ?? e?.code ?? "");
    }
    async get(key) {
        try {
            const r = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
            return { body: await r.Body.transformToByteArray(), etag: r.ETag ?? "" };
        }
        catch (e) {
            if (/NoSuchKey|NotFound/.test(SdkS3Store.code(e)))
                return null;
            throw e;
        }
    }
    async getRange(key, offset, length) {
        if (length === 0)
            return new Uint8Array(0);
        try {
            const r = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key, Range: `bytes=${offset}-${offset + length - 1}` }));
            return await r.Body.transformToByteArray();
        }
        catch (e) {
            if (/NoSuchKey|NotFound/.test(SdkS3Store.code(e)))
                return null;
            throw e;
        }
    }
    async put(key, body, cond) {
        try {
            const r = await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, IfMatch: cond?.ifMatch, IfNoneMatch: cond?.ifNoneMatch }));
            return r.ETag ?? "";
        }
        catch (e) {
            const status = e?.$metadata?.httpStatusCode;
            if (status === 412 || status === 409 || /PreconditionFailed|ConditionalRequestConflict/.test(SdkS3Store.code(e)))
                return null;
            throw e;
        }
    }
    get append() {
        if (!this.express)
            return undefined;
        return async (key, offset, body) => {
            try {
                await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, WriteOffsetBytes: offset }));
                return true;
            }
            catch (e) {
                if (/InvalidWriteOffset/.test(SdkS3Store.code(e)))
                    return false;
                throw e;
            }
        };
    }
    async delete(keys) {
        for (let i = 0; i < keys.length; i += 1000) {
            const batch = keys.slice(i, i + 1000);
            const result = await this.client.send(new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true } }));
            if (result.Errors?.length) {
                const first = result.Errors[0];
                throw new Error(`S3 failed to delete ${result.Errors.length} object(s), first: ${first.Key} (${first.Code})`);
            }
        }
    }
    async list(prefix) {
        const out = [];
        let token;
        do {
            const r = await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }));
            for (const o of r.Contents ?? [])
                out.push({ key: o.Key, size: o.Size ?? 0, lastModified: o.LastModified?.getTime() ?? 0 });
            token = r.IsTruncated ? r.NextContinuationToken : undefined;
        } while (token);
        // Directory buckets do not list in key order.
        return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    }
}
