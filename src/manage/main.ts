import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { TenantHost } from "../node/host";
import { hostServe } from "../node/pgwire";
import { onStop } from "../node/signals";
import { LocalStore } from "./local-store";
import { serveManagement } from "./server";
import { Management } from "./service";

const env = process.env;
const folder = resolve(env.BLOBGRES_CATALOG_DIR ?? ".data/manage");
const token = env.BLOBGRES_MANAGEMENT_TOKEN;
if (!token) throw new Error("Set BLOBGRES_MANAGEMENT_TOKEN before starting the management service");
mkdirSync(folder, { recursive: true, mode: 0o700 });
let url = env.BLOBGRES_UPSTREAM;
let secret = env.BLOBGRES_TOKEN;
let store: LocalStore | undefined;
let host: TenantHost | undefined;
if (!url) {
  secret = randomBytes(32).toString("hex");
  store = new LocalStore(resolve(folder, "bucket.sqlite"));
  host = new TenantHost({
    BLOBGRES_LOCAL_STORE: resolve(folder, "bucket.sqlite"), BLOBGRES_THREADS: env.BLOBGRES_THREADS,
    BLOBGRES_DATA_DIR: resolve(folder, "tenants"), BLOBGRES_TOKEN: secret, BLOBGRES_TENANT_IDLE_MS: "15000",
    BLOBGRES_MAX_OPEN: env.BLOBGRES_MAX_OPEN ?? "6",
    BLOBGRES_MAX_RSS_MB: env.BLOBGRES_MAX_RSS_MB, BLOBGRES_BOOT_RESERVE_MB: env.BLOBGRES_BOOT_RESERVE_MB,
    BLOBGRES_MEMORY_MB: env.BLOBGRES_MEMORY_MB,
    BLOBGRES_PGWIRE_SESSION: env.BLOBGRES_PGWIRE_SESSION,
    BLOBGRES_PGWIRE_LEASE_IDLE_MS: env.BLOBGRES_PGWIRE_LEASE_IDLE_MS,
  });
  const local = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 255, ...hostServe(host) });
  url = "http://127.0.0.1:" + local.port;
}
if (!secret) throw new Error("External upstream requires BLOBGRES_TOKEN");
const service = new Management({
  store, token, file: resolve(folder, "catalog.sqlite"), upstream: { url, token: secret },
  maxDatabases: Number(env.BLOBGRES_MAX_DATABASES ?? 100),
  maxConcurrent: Number(env.BLOBGRES_MAX_CONCURRENT ?? 8),
  maxPerDatabase: Number(env.BLOBGRES_MAX_PER_DATABASE ?? 4),
  maxBodyBytes: Number(env.BLOBGRES_MAX_BODY_BYTES ?? 1048576),
});
const { server, stop } = serveManagement(service, Number(env.PORT ?? 8799), env.BLOBGRES_BIND ?? "127.0.0.1", { BLOBGRES_CORS_ORIGIN: env.BLOBGRES_CORS_ORIGIN });
onStop(async () => {
  await stop();
  await host?.stop();
});
console.log("Blobgres console " + server.url);
