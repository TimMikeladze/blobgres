import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { TenantHost, type HostEnv } from "./host";
import { hostServe, listenPgWire } from "./pgwire";
import { serve, type Serving } from "./serve";
import { onStop } from "./signals";
import { openSqlite, type Sqlite } from "./sqlite";

export interface DevOptions {
  port?: number;
  pgwirePort?: number;
  /** Folder for the databases. */
  data?: string;
}

/** Held for as long as the process runs: collecting it would drop the lock. */
let lock: Sqlite;

/**
 * `blobgres dev`: a host for local work. Only this computer can reach it, so it has a default token
 * and no TLS. The other host settings (S3_*, BLOBGRES_*) come from the environment as usual.
 */
export async function dev(o: DevOptions = {}) {
  const port = o.port ?? 8080;
  const pgwirePort = o.pgwirePort ?? 55432;
  const dir = resolve(o.data ?? process.env.BLOBGRES_DATA_DIR ?? ".blobgres");
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".gitignore"), "*\n"); // databases don't belong in the app's repo
  }
  // Two servers writing the same files would damage them. SQLite drops the lock if this one crashes.
  lock = openSqlite(join(dir, ".dev-lock"));
  try {
    lock.exec("BEGIN EXCLUSIVE");
  } catch {
    throw new Error(`Another blobgres dev is using ${dir}. Stop it, or pass --data with another folder.`);
  }

  const token = process.env.BLOBGRES_TOKEN || "dev-token";
  const host = new TenantHost({ ...process.env, BLOBGRES_TOKEN: token, BLOBGRES_DATA_DIR: dir } as HostEnv);
  let server: Serving;
  try {
    server = await serve({ hostname: "127.0.0.1", port, ...hostServe(host) });
  } catch (e) {
    if ((e as { code?: string }).code !== "EADDRINUSE") throw e;
    throw new Error(`Port ${port} is in use. Pick another one: npx blobgres dev --port 8793`);
  }
  const wire = await listenPgWire(host, { hostname: "127.0.0.1", port: pgwirePort, ssl: "off" }).catch((e) => {
    if (e?.code !== "EADDRINUSE") throw e;
    return null;
  });
  onStop(async () => {
    wire?.drain();
    const flushed = server.stop();
    await host.stop();
    await Promise.race([flushed, sleep(500)]);
  });

  const shown = token === "dev-token" ? token : "$BLOBGRES_TOKEN";
  console.log(`blobgres is running. Press Ctrl-C to stop.

  HTTP      http://localhost:${server.port}
  Postgres  ${wire ? `postgres://app:${shown}@127.0.0.1:${wire.port}/<database>` : `off: port ${pgwirePort} is in use (choose one with --pgwire-port)`}
  Token     ${shown}
  Data      ${relative(process.cwd(), dir) || "."}
  Bucket    ${process.env.S3_BUCKET || "none (set S3_BUCKET to back up)"}
`);
}
