import { R2Store, S3Store } from "../replication/blobstore.js";
export function storeFromEnv(env) {
    if (env.BUCKET)
        return new R2Store(env.BUCKET);
    if (env.S3_ENDPOINT && env.S3_BUCKET && env.S3_ACCESS_KEY_ID && env.S3_SECRET_ACCESS_KEY) {
        return new S3Store({
            endpoint: env.S3_ENDPOINT,
            bucket: env.S3_BUCKET,
            region: env.S3_REGION ?? "auto",
            accessKeyId: env.S3_ACCESS_KEY_ID,
            secretAccessKey: env.S3_SECRET_ACCESS_KEY,
        });
    }
    return null;
}
