import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { proxyPgWire } from "../node/pgwire-proxy.js";
const help = `blobgres <command> [arguments]

Run a local server:
  dev [--port 8080] [--pgwire-port 55432] [--data .blobgres]

Manage databases through a management service:
  list | inspect NAME | points NAME | events
  create NAME | fork SOURCE NAME [--at VERSION]
  template SOURCE NAME | snapshot SOURCE NAME
  preview NAME --from TEMPLATE | workspace NAME --from SOURCE
  restore SOURCE NEW_NAME --at VERSION|ISO_DATE|yesterday
  restore SOURCE NEW_NAME --snapshot-id ID
  policy NAME --every 1h --retain 7d | policy NAME --off
  grant NAME [--database-id ID] [--expires-in 1h] | revoke NAME GRANT_ID
  verify NAME | diff BEFORE AFTER
  detach NAME --confirm ID | expire NAME --confirm ID
  query NAME "select 1" | exec NAME --file schema.sql
  transaction NAME --file batch.json --request-id ID
  migrate NAME --targets DB1,DB2 --file statements.json [--dry-run]
  connect NAME | proxy [--port 55432]

Create and fork commands accept --request-id ID and --expires-in 24h.
Set BLOBGRES_URL (default http://127.0.0.1:8799) and BLOBGRES_MANAGEMENT_TOKEN.
For SQL use BLOBGRES_GRANT instead of the management token.`;
export function seconds(s) {
    if (s === undefined)
        return undefined;
    const m = /^(\d+)(s|m|h|d)$/.exec(s);
    if (!m)
        throw new Error("Expected a duration such as 30m, 24h or 7d");
    return Number(m[1]) * ({ s: 1, m: 60, h: 3600, d: 86400 }[m[2]]);
}
async function run() {
    const { values: opt, positionals: args } = parseArgs({
        args: process.argv.slice(2), allowPositionals: true, options: {
            from: { type: "string" }, at: { type: "string" }, file: { type: "string" }, targets: { type: "string" },
            "source-id": { type: "string" }, "database-id": { type: "string" }, "snapshot-id": { type: "string" },
            "request-id": { type: "string" }, "expires-in": { type: "string" }, "dry-run": { type: "boolean" },
            confirm: { type: "string" }, every: { type: "string" }, retain: { type: "string" }, off: { type: "boolean" },
            port: { type: "string" }, "pgwire-port": { type: "string" }, data: { type: "string" }, help: { type: "boolean", short: "h" },
        },
    });
    const [cmd, a, b] = args;
    if (!cmd || opt.help || cmd === "help")
        return console.log(help);
    if (cmd === "dev") {
        const number = (s) => {
            if (s !== undefined && !(/^\d+$/.test(s) && Number(s) < 65536))
                throw new Error("Expected a port number");
            return s === undefined ? undefined : Number(s);
        };
        const { dev } = await import("../node/dev.js");
        return dev({ port: number(opt.port), pgwirePort: number(opt["pgwire-port"]), data: opt.data });
    }
    const url = (process.env.BLOBGRES_URL || "http://127.0.0.1:8799").replace(/\/+$/, "");
    const token = process.env.BLOBGRES_GRANT || process.env.BLOBGRES_MANAGEMENT_TOKEN;
    const base = "/api/databases";
    const name = (s) => {
        if (!s || !/^[a-zA-Z0-9][\w.-]{0,127}$/.test(s))
            throw new Error("Expected a valid database name");
        return s;
    };
    async function request(path, body) {
        if (!token)
            throw new Error("Set BLOBGRES_MANAGEMENT_TOKEN or BLOBGRES_GRANT");
        const r = await fetch(url + path, {
            method: body ? "POST" : "GET", redirect: "error",
            headers: { authorization: "Bearer " + token, "content-type": "application/json" },
            body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(120000),
        }).catch(e => {
            throw new Error((body ? "Request outcome unknown. " : "") + e.message);
        });
        const data = await r.json().catch(() => null);
        if (!data)
            throw new Error("Invalid HTTP " + r.status + " response." + (body ? " Request outcome unknown." : ""));
        if (!r.ok)
            throw new Error((data.error?.code ? data.error.code + " " : "") + (data.error?.message ?? "HTTP " + r.status));
        return data;
    }
    if (cmd === "proxy" || cmd === "connect") {
        if (cmd === "connect" && (!token || !name(a)))
            throw new Error("Set BLOBGRES_GRANT or BLOBGRES_MANAGEMENT_TOKEN");
        const p = await proxyPgWire({ url, port: Number(opt.port ?? (cmd === "proxy" ? 55432 : 0)) });
        if (cmd === "proxy")
            return console.log("PGWIRE " + p.port);
        const child = spawn("psql", ["-X", "-h", "127.0.0.1", "-p", String(p.port), "-U", "app", "-d", a], {
            stdio: "inherit", env: { ...process.env, PGPASSWORD: token, PGSSLMODE: "disable" },
        });
        process.exitCode = await new Promise((resolve, reject) => {
            child.once("error", reject).once("exit", (code) => resolve(code ?? 1));
        });
        p.stop();
        return;
    }
    const options = { requestId: opt["request-id"], ttlSeconds: seconds(opt["expires-in"]) };
    const path = (action = "") => base + "/" + name(a) + action;
    const output = (v) => console.log(JSON.stringify(v, null, 2));
    const file = () => {
        if (!opt.file)
            throw new Error("Provide --file");
        return readFile(opt.file, "utf8");
    };
    const at = opt.at && /^\d+$/.test(opt.at) ? Number(opt.at) : opt.at;
    switch (cmd) {
        case "list": return output(await request(base));
        case "points": return output(await request(path("/points")));
        case "inspect": return output(await request(path()));
        case "events": return output(await request("/api/events"));
        case "create": return output(await request(base, { name: name(a), ...options }));
        case "fork":
        case "snapshot":
        case "template":
            return output(await request(base, { name: name(b), from: name(a), kind: cmd === "fork" ? "branch" : cmd, at, ...options }));
        case "workspace":
        case "preview":
            return output(await request(base, { name: name(a), from: name(opt.from), sourceId: opt["source-id"], kind: cmd, ...options }));
        case "restore": return output(await request(path("/restore"), { name: name(b), at, snapshotId: opt["snapshot-id"], requestId: options.requestId }));
        case "policy":
            if (!opt.off && (!opt.every || !opt.retain))
                throw new Error("Supply --every and --retain, or --off");
            return output(await request(path("/policy"), { enabled: !opt.off, intervalSeconds: seconds(opt.every), retainSeconds: seconds(opt.retain) }));
        case "detach":
        case "expire": return output(await request(path("/" + cmd), { confirm: opt.confirm }));
        case "grant": return output(await request(path("/grant"), { databaseId: opt["database-id"], ttlSeconds: options.ttlSeconds }));
        case "revoke": return output(await request(path("/revoke"), { id: b }));
        case "verify": return output(await request(path("/verify"), {}));
        case "diff": return output(await request(path("/diff"), { to: name(b) }));
        case "migrate": return output(await request("/api/migrate", {
            targets: opt.targets?.split(","), name: name(a), statements: JSON.parse(await file()), dryRun: opt["dry-run"],
        }));
        case "transaction": {
            if (!options.requestId?.trim())
                throw new Error("Provide --request-id for a retryable batch");
            return output(await request("/v1/tenants/" + name(a) + "/transaction", {
                statements: JSON.parse(await file()), idempotencyKey: options.requestId,
            }));
        }
        case "exec":
        case "query":
            return output(await request("/v1/tenants/" + name(a) + "/" + cmd, { sql: opt.file ? await file() : b }));
        default: throw new Error(help);
    }
}
export const main = () => run().catch(e => {
    console.error(e.message);
    process.exit(1);
});
if (import.meta.main)
    main();
