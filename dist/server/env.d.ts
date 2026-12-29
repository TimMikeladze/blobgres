import type { EngineEnv } from "../engine/tenant-engine.js";
import { type BlobStore, type R2BucketLike } from "../replication/blobstore.js";
/** What this package uses of a Durable Object namespace. */
export interface TenantNamespace {
    idFromName(name: string): any;
    get(id: any): any;
}
export interface PgliteEnv extends EngineEnv {
    /** Durable Object namespace bound to TenantDatabase. */
    TENANT_DB: TenantNamespace;
    /** R2 bucket binding for replication (preferred on Cloudflare). */
    BUCKET?: R2BucketLike;
    /** Or any S3-compatible store. */
    S3_ENDPOINT?: string;
    S3_BUCKET?: string;
    S3_REGION?: string;
    S3_ACCESS_KEY_ID?: string;
    S3_SECRET_ACCESS_KEY?: string;
    /** Origins browsers may call from: "*" (default), a comma-separated list, or "off". */
    BLOBGRES_CORS_ORIGIN?: string;
    /** Close a pgwire connection idle inside a transaction for this long. Default 30000. */
    BLOBGRES_PGWIRE_IDLE_TX_MS?: string;
}
export declare function storeFromEnv(env: PgliteEnv): BlobStore | null;
