/**
 * Entry point of blobgres/server outside Workers (Node, Bun, tests, type checkers): the same
 * exports, but TenantDatabase needs the Workers runtime and its WASM modules, so here it only says so.
 */
export { storeFromEnv, type PgliteEnv } from "./env";
export { handleRequest, tenantStub, tenantToken, default } from "./worker";

/** The Durable Object class: one Postgres database per object. Export it from your Worker. */
export class TenantDatabase {
  constructor(_ctx: unknown, _env: unknown) {
    throw new Error("TenantDatabase is a Durable Object and runs on Cloudflare Workers only; elsewhere run `npx blobgres dev` or src/node/main.ts host");
  }
}
