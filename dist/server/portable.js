/**
 * Entry point of blobgres/server outside Workers (Node, Bun, tests, type checkers): the same
 * exports, but TenantDatabase needs the Workers runtime and its WASM modules, so here it only says so.
 */
export { storeFromEnv } from "./env.js";
export { handleRequest, tenantStub, tenantToken, default } from "./worker.js";
/** The Durable Object class: one Postgres database per object. Export it from your Worker. */
export class TenantDatabase {
    constructor(_ctx, _env) {
        throw new Error("TenantDatabase is a Durable Object and runs on Cloudflare Workers only; elsewhere run `npx blobgres dev` or src/node/main.ts host");
    }
}
