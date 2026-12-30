/**
 * Runs in Bun as it is, and in Node once compiled (node dist/node/main.js ...).
 *
 *   bun src/node/main.ts host     serve tenants (PORT, default 8080; BLOBGRES_PGWIRE_PORT adds pgwire)
 *   bun src/node/main.ts router   route tenants to one host each (PORT, default 8787)
 *   bun src/node/main.ts pgwire-proxy <url>   tunnel local Postgres connections over <url>'s
 *                                             WebSocket endpoint (PORT, default 55432)
 *
 * Configuration is read from environment variables; see README ("Running on AWS").
 */
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { TenantHost, storesFromEnv } from "./host.js";
import { Router } from "./router.js";
import { LocalProcessSpawner, MicrovmSpawner } from "./spawners.js";
import { hostServe, listenPgWire } from "./pgwire.js";
import { serve } from "./serve.js";
import { onStop } from "./signals.js";
const env = process.env;
const mode = process.argv[2];
if (mode === "host") {
    const host = new TenantHost(env, undefined, () => process.exit(0));
    const idleInTransactionMs = env.BLOBGRES_PGWIRE_IDLE_TX_MS ? Number(env.BLOBGRES_PGWIRE_IDLE_TX_MS) : undefined;
    const server = await serve({ port: Number(env.PORT ?? 8080), ...hostServe(host, { idleInTransactionMs }) });
    console.log(`LISTENING ${server.port}`);
    let wire;
    onStop(async () => {
        wire?.drain();
        const flushed = server.stop(); // no new connections; replies under way are still sent
        await host.stop();
        await Promise.race([flushed, sleep(500)]);
    });
    if (env.BLOBGRES_PGWIRE_PORT) {
        // A pgwire misconfiguration leaves the HTTP API (and pgwire over WebSocket) up.
        wire = await listenPgWire(host, {
            port: Number(env.BLOBGRES_PGWIRE_PORT),
            idleInTransactionMs,
            ssl: env.BLOBGRES_PGWIRE_SSL ?? "require",
            tlsCert: env.BLOBGRES_PGWIRE_TLS_CERT,
            tlsKey: env.BLOBGRES_PGWIRE_TLS_KEY,
        }).then((w) => (console.log(`PGWIRE ${w.port}`), w), (e) => (console.error(`[pgwire] not listening: ${e?.message ?? e}`), undefined));
    }
}
else if (mode === "router") {
    const { store } = storesFromEnv(env);
    if (!store)
        throw new Error("the router needs S3_BUCKET (it keeps the tenant -> host registry there)");
    if (!env.BLOBGRES_TOKEN)
        throw new Error("BLOBGRES_TOKEN is required");
    const spawner = env.BLOBGRES_SPAWNER === "microvm"
        ? new MicrovmSpawner({
            imageIdentifier: env.MICROVM_IMAGE ?? (() => { throw new Error("MICROVM_IMAGE is required"); })(),
            imageVersion: env.MICROVM_IMAGE_VERSION,
            executionRoleArn: env.MICROVM_ROLE_ARN,
            region: env.S3_REGION ?? env.AWS_REGION,
            idleSeconds: env.MICROVM_IDLE_SECONDS ? Number(env.MICROVM_IDLE_SECONDS) : undefined,
            ingressNetworkConnectors: env.MICROVM_INGRESS?.split(","),
            egressNetworkConnectors: env.MICROVM_EGRESS?.split(","),
        })
        : new LocalProcessSpawner({ entry: fileURLToPath(import.meta.url), env: {} });
    const router = new Router({ store, spawner, prefix: env.BLOBGRES_PREFIX, secret: env.BLOBGRES_TOKEN,
        autoCreate: env.BLOBGRES_AUTO_CREATE === "1", corsOrigin: env.BLOBGRES_CORS_ORIGIN, log: (m, x) => console.log(`[router] ${m}`, x ?? "") });
    const server = await serve({ port: Number(env.PORT ?? 8787), ...router.serve() });
    console.log(`LISTENING ${server.port}`);
    onStop(async () => {
        const flushed = server.stop();
        await router.stop();
        await Promise.race([flushed, sleep(500)]);
        if (spawner instanceof LocalProcessSpawner)
            await spawner.stopAll();
    });
}
else if (mode === "pgwire-proxy" && process.argv[3]) {
    const { proxyPgWire } = await import("./pgwire-proxy.js");
    const p = await proxyPgWire({ url: process.argv[3], port: Number(env.PORT ?? 55432) });
    console.log(`PGWIRE ${p.port} -> ${process.argv[3]}`);
}
else {
    console.error("usage: main.ts host | router | pgwire-proxy <url>");
    process.exit(2);
}
