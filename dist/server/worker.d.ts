import type { TenantEngine } from "../engine/tenant-engine.js";
import type { PgliteEnv } from "./env.js";
import { type CorsEnv } from "./cors.js";
/**
 * Token scoped to one tenant: base64url(HMAC-SHA256(BLOBGRES_TOKEN, "tenant:" + id)). Derived, so
 * nothing is stored; rotating BLOBGRES_TOKEN revokes every tenant token.
 */
export declare function tenantToken(secret: string, tenant: string): Promise<string>;
export declare function safeEqual(a: string, b: string): Promise<boolean>;
/** What a route needs from a tenant: the Durable Object stub, or an in-process TenantEngine. */
export type TenantApi = Pick<TenantEngine, "query" | "exec" | "transaction" | "listen" | "live" | "status" | "replicate" | "evict" | "collectGarbage" | "resetFromRemote" | "destroy" | "fork" | "history" | "create">;
/** A tenant's Durable Object. */
export declare function tenantStub(env: PgliteEnv, tenant: string): TenantApi & {
    fetch(req: Request): Promise<Response>;
};
export declare function handleRequest(req: Request, env: PgliteEnv): Promise<Response>;
/** The HTTP API over any tenant implementation (shared by the Worker and the Node and Bun host). */
export declare function routeRequest(req: Request, env: CorsEnv & {
    BLOBGRES_TOKEN?: string;
}, api: (tenant: string) => TenantApi): Promise<Response>;
declare const _default: {
    fetch: typeof handleRequest;
};
export default _default;
