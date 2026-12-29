/**
 * Entry point of blobgres/server outside Workers (Node, Bun, tests, type checkers): the same
 * exports, but TenantDatabase needs the Workers runtime and its WASM modules, so here it only says so.
 */
export { storeFromEnv, type PgliteEnv } from "./env.js";
export { handleRequest, tenantStub, tenantToken, default } from "./worker.js";
/** The Durable Object class: one Postgres database per object. Export it from your Worker. */
export declare class TenantDatabase {
    constructor(_ctx: unknown, _env: unknown);
}
