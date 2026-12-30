# blobgres

Multi-tenant Postgres on Cloudflare: one [PGlite](https://pglite.dev) database per Durable Object, data
paged from Durable Object storage, continuously replicated to R2 or any S3-compatible bucket.
Apps on Vercel (or anywhere) talk to it over HTTP, with Drizzle and Kysely adapters. `psql` and `pg` connect
over the Postgres wire protocol: directly to a Bun host, or through `pgwire-proxy` to the Worker.

```
Vercel / any app ──HTTP──▶ Worker (auth, routing) ──RPC──▶ Durable Object "tenant:acme"
                                                              PGlite (Postgres 19, WASM)
                                                              DOStorageFS ── DO SQLite (primary, durable)
                                                                   │  alarms, short slices
                                                                   ▼
                                                              R2 / S3: base + delta packs, fenced HEAD
```

## Quickstart

```sh
npm install blobgres
npx blobgres dev
```

This starts a local server on Node 22.13 or later: HTTP on port 8080, Postgres on port 55432, databases in
`.blobgres`. Only this computer can reach it, and the token is `dev-token` unless you set `BLOBGRES_TOKEN`.
Then, in `query.mjs`:

```js
import { createClient } from "blobgres/client";

const client = createClient({ url: "http://localhost:8080", token: "dev-token" });
const db = client.tenant("acme");
await db.create();

const { rows } = await db.query("select 1 as one");
console.log(rows); // [ { one: 1 } ]
```

```sh
node query.mjs
```

`--port`, `--pgwire-port` and `--data` change the defaults. Set the `S3_*` variables to back up to a bucket. The
client runs in Node, Bun, Workers and browsers.

## Start the local console

```sh
bun install
export BLOBGRES_MANAGEMENT_TOKEN="$(openssl rand -hex 32)"
bun run manage
```

Open [the console](http://127.0.0.1:8799) with that token. Pick a database and open its SQL tab to browse tables and run queries. The embedded Bun host keeps its databases, catalog and snapshots together in `.data/manage`. This setup survives restarts on the same disk. For an independent backup location, connect the service to a host with remote object storage.

The [management guide](docs/management.md) covers the CLI, grants, automatic snapshots, recovery, PR previews and migration batches. Use `bun run blobgres points NAME` to list versions and saved snapshots. See the [release checklist](docs/release.md) and [verification instructions](docs/ci.md).

**Upgrading a journaled host?** [Stop older writers first](docs/recovery.md#upgrade-journal-hosts). They cannot read the new commit marker.

## What you get

- **Real Postgres per tenant.** PGlite 0.6.3 (PostgreSQL 19) with pgvector, pg_trgm, uuid-ossp, citext, hstore,
  ltree, fuzzystrmatch, btree_gin/gist, unaccent, tablefunc, intarray, cube, earthdistance, pgcrypto,
  pg_uuidv7, pg_stat_statements, pg_textsearch (BM25) and pg_ivm (incrementally maintained views).
- **Large databases.** PGDATA is stored as 64KB chunks in the object's SQLite storage and paged through a
  cache sized from the memory budget (16MB default without a budget). One test measured a 500MB database →
  38MB heap with idle index lookups around 20ms and a 1.8M row scan around 1.8s in local workerd. Chunks are
  zstd-compressed at rest (~4× on typical row data, no measurable query cost).
- **Past 10GB.** With a bucket configured, R2/S3 holds every chunk and the Durable Object holds only the
  working set. Past a local watermark (8GB by default) the coldest data is dropped locally; a read that
  needs it fails inside Postgres, the chunks are fetched with range requests, and the statement runs
  again. The size of a tenant is bounded by the bucket, not by the 10GB Durable Object limit.
- **Durable commits.** A query's response is released only after its WAL is persisted to Durable Object
  storage, in one SQLite transaction, so storage always holds a crash-consistent image.
- **Continuous backup to R2/S3.** Changes ship ~2s after commit as compressed, immutable packs; periodic base
  snapshots compact the chain. If an object's local storage is lost, the next request restores it from the
  bucket automatically (tested: wipe → restore → identical checksum).
- **Branching.** Fork any tenant, now or at any version still in its history, in a few object writes
  regardless of size: the fork points at the parent's packs instead of copying them, and its first query
  pulls only the data it reads. Use it for preview environments, risky migrations, or recovering from a
  bad write.
- **Fencing.** HEAD is written with conditional writes (`If-Match`). A new owner bumps the epoch; a stale or
  zombie writer can never commit, and its objects are namespaced so it cannot overwrite live data.
- **Cloudflare or AWS.** On Cloudflare each tenant is a Durable Object. On AWS each tenant gets a
  Lambda MicroVM (or shares a Bun host on ECS/EC2, one thread per open database); commits are durable in an S3 Express One Zone
  journal before they are acknowledged, so hosts need no durable disk. Same API, same client.
- **Stock PGlite, no fork.** A build step precompiles every WASM blob PGlite would compile at runtime (Workers
  forbid that) and lowers the 128MB memory floor baked into `pglite.wasm` to 32MB.
- **No initdb on Cloudflare.** initdb runs a second Postgres whose heap grows to ~190MB, past a Durable
  Object's 128MB. `bun run build:wasm` runs it once and saves the result as `template.bin` (2MB: stored
  chunks, zstd, each distinct chunk once). A new database copies those chunks into its SQLite and boots
  an existing data directory, at a 32MB heap.

## Setup

```bash
bun install
bun run deploy
```

`bun run deploy` (`scripts/deploy-cloudflare.sh`) builds the WASM (`src/wasm/generated`), logs in to
wrangler if needed, creates the R2 bucket from `example/wrangler.jsonc` if it is missing, and deploys.
On the first deploy it generates `BLOBGRES_TOKEN`, uploads it as a secret and prints it once; later
deploys keep the existing one. `BLOBGRES_TOKEN=... bun run deploy` sets or rotates it. Extra args go to
`wrangler deploy`, e.g. `bun run deploy --dry-run` to check the bundle without uploading.

Requires Workers Paid: `example/wrangler.jsonc` raises the CPU limit to 5 minutes (`cpu_ms`), which the free
plan doesn't allow. The bundle is ~23MB, 9.3MB gzipped.

### Running locally

In workerd (same runtime as the deploy, Durable Objects and R2 emulated under `example/.wrangler/`):

```bash
bun install
cp example/.dev.vars.example example/.dev.vars   # BLOBGRES_TOKEN=dev-token
bun run dev                                      # build:wasm, then wrangler dev on :8787
```

Pass a port if 8787 is taken: `bun run build:wasm && cd example && bunx wrangler dev --port 8790`.

Or as a plain process (the AWS host), no Cloudflare tooling. It runs on Bun, or on Node with
`node dist/node/main.js host` in place of `bun src/node/main.ts host`:

```bash
bun run build:wasm
PORT=8080 BLOBGRES_TOKEN=dev-token BLOBGRES_DATA_DIR=./.data bun src/node/main.ts host
```

Without `BLOBGRES_DATA_DIR` tenants live in memory and are gone on exit. Add the `S3_*` vars to
replicate to a bucket ([RustFS](https://github.com/rustfs/rustfs) works locally).

Or in Docker. `docker-compose.yml` runs the Bun host with [RustFS](https://github.com/rustfs/rustfs) as
the bucket, so you get replication and restore locally:

```bash
docker compose up --build             # API on :8080, pgwire on :55432, RustFS console on :9001 (rustfsadmin / rustfsadmin)
PORT=8793 docker compose up --build   # if 8080 is taken
```

`BLOBGRES_TOKEN` defaults to `dev-token`. Tenants are kept in the `blobgres-data` volume and shipped to the
`blobgres` bucket; delete the volume and the next request restores them from RustFS.

Just the host, no bucket:

```bash
docker build -t blobgres .
docker run -p 8080:8080 -e BLOBGRES_TOKEN=dev-token -v blobgres-data:/data blobgres
```

Then create a database and query it, on 8787 for `wrangler dev` or 8080 for the Bun host and Docker:

```bash
curl -X POST localhost:8787/v1/tenants/acme/create -H 'authorization: Bearer dev-token'
curl -X POST localhost:8787/v1/tenants/acme/query \
  -H 'authorization: Bearer dev-token' -H 'content-type: application/json' \
  -d '{"sql":"select 1 as one"}'
# {"rows":[{"one":1}],"fields":[{"name":"one","dataTypeID":23}],"affectedRows":0}
```

A name that was never created gets a 404 (SQLSTATE `3D000`), so a typo doesn't make a database. `create` is
safe to repeat. `BLOBGRES_AUTO_CREATE=1` brings back creation on first use.

Pick extensions at build time to trim the bundle:
`node build/build-wasm.mjs --extensions=vector,pg_trgm`. Any extension in `@electric-sql/pglite`'s `dist/`
works, plus the packaged ones listed in `PACKAGED` in the build script. With all 19 defaults the Worker
uploads 9.5MB gzipped of the 10MB limit; pgcrypto is 1.1MB of that. pg_stat_statements and pg_textsearch are
added to `shared_preload_libraries` at boot, then each tenant still runs `create extension`. On Cloudflare
pg_stat_statements counts calls but its times read 0ms: a Worker's clock only moves across I/O. A BM25 index over
500k rows outgrows a Durable Object's memory ([measurements](docs/workloads.md#results-cloudflare-dec-2026)).

```sql
create extension pg_ivm;
select pgivm.create_immv('order_totals', 'select customer, sum(amount) total from orders group by customer');
-- inserts, updates and deletes on orders update order_totals in the same transaction

create extension pg_textsearch;
create index posts_bm25 on posts using bm25 (body) with (text_config = 'english');
select id from posts order by body <@> 'object storage' limit 10;
-- with a bound parameter, name the index: body <@> to_bm25query($1, 'posts_bm25')
```

### Configuration (`example/wrangler.jsonc` vars / secrets)

| Var | Default | |
|---|---|---|
| `BLOBGRES_TOKEN` | — | Bearer token for the HTTP API (secret) |
| `BUCKET` (R2 binding) | — | Replication target. Or set `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` |
| `BLOBGRES_PREFIX` | `tenants` | Object key prefix; each tenant lives under `<prefix>/<tenant>/` |
| `BLOBGRES_REPLICATION_DELAY_MS` | `2000` | Batch window before shipping. Each ship costs ~2–3 R2/S3 writes, so a tenant writing nonstop costs ~1–1.5 writes/s |
| `BLOBGRES_REPLICATION_SLICE_MS` | `300` | Max time per replication alarm (queries wait while an alarm runs) |
| `BLOBGRES_EXTENSIONS` | all bundled | Extensions to load at boot |
| `BLOBGRES_MEMORY_MB` | `96` on Cloudflare, 60% of the Machine on Fly | Memory for Postgres's WASM heap plus the chunk cache. A third goes to `shared_buffers` (unless `BLOBGRES_POSTGRESQL_CONF` sets it); the cache gets what the heap leaves, at least 16MB, re-checked after every request. On the Bun host this is the whole process's budget, split evenly between the tenants open at the time; `shared_buffers` is fixed when a tenant boots, from its share then. Unset: 8MB of `shared_buffers` and a 16MB cache per tenant |
| `BLOBGRES_CACHE_MB` | `16`, or from `BLOBGRES_MEMORY_MB` | Chunk cache. With a memory budget, the most the cache may take |
| `BLOBGRES_COMPRESSION` | `zstd` | Chunk compression at rest: `zstd` or `none`. Safe to change any time; each chunk records its encoding |
| `BLOBGRES_POSTGRESQL_CONF` | — | Extra `postgresql.conf` lines, comma-separated |
| `BLOBGRES_TIERING` | on with zstd | `on`/`off`. Range-readable packs + location indexes: lazy restores and forks, eviction past the watermark. Default follows compression (tiered packs skip gzip, so uncompressed chunks would ship ~8× larger) |
| `BLOBGRES_LOCAL_MAX_MB` | `8192` | Local storage high watermark; eviction brings it down to 75%. Keep it under the 10GB Durable Object limit |
| `BLOBGRES_LAZY_RESTORE` | `on` | Restore from location indexes and fetch data on first read. `off` downloads everything up front |
| `BLOBGRES_PREFETCH` | `off` | After a lazy restore or fork, keep pulling data in the background while idle and under half the watermark |
| `BLOBGRES_AUTO_CREATE` | `0` | `1`: the first request for an unknown name creates the database. By default only `create` and `fork` do |
| `BLOBGRES_CORS_ORIGIN` | `*` | Origins browsers may call from: `*`, a comma-separated list, or `off`. Every request still needs its token |
| `BLOBGRES_AUTOVACUUM` | `on` | `off`: don't vacuum and analyze in the background |
| `BLOBGRES_AUTOVACUUM_DELAY_MS` | `5000` | How long after a write to look for tables that need it |
| `BLOBGRES_LIVE_DEBOUNCE_MS` | `50` | Wait after a write before rerunning live queries |
| `BLOBGRES_LIVE_MAX` | `100` | Live queries per database (409 past it) |

Without a bucket configured, databases live only in Durable Object storage (still durable, no off-site copy).

## Running on AWS

The tenant logic lives in a runtime-neutral engine (`src/engine/tenant-engine.ts`); the Durable
Object and a Bun host (`src/node/`) are thin adapters around it. What AWS lacks is a disk that is
durable *and* attached to exactly one instance, so the AWS host adds a **commit journal**: after
each flush, the changes are appended to `<prefix>/<tenant>/j/` in S3 before the response goes out.

- Append mode stages a batch with `WriteOffsetBytes` in S3 Express One Zone. Objects mode creates a new
  object per batch. Both use a conditional PUT on `j/COMMIT` to publish the committed length and writer
  generation. A stale writer cannot publish after takeover, even after old segments are removed.
- Concurrent requests can share a group commit. Background snapshots capture the replay position
  before freezing files. Hosts recover the last snapshot and replay the published tail. See
  [recovery](docs/recovery.md) and [safe SQL retries](docs/sql-safety.md).
- A **router** (`bun src/node/main.ts router`) keeps a tenant → host registry in S3 and starts one
  host per tenant on demand: a Lambda MicroVM on AWS (idle VMs suspend and cost storage only), or
  a local process. Dead, expired (MicroVMs live 8 hours) or fenced hosts are replaced.

Setup, IAM and the MicroVM image: `deploy/aws/README.md`.

For a single host without MicroVMs, `bun run deploy:aws` builds the root `Dockerfile` for ARM and runs it on
one EC2 instance (t4g.small) with Caddy in front for HTTPS. `bun run deploy:aws:fargate` runs
it as one Fargate task behind a load balancer instead. Both keep the journal in S3
(`BLOBGRES_JOURNAL=objects`), create what they need on first run and roll out a new image when re-run. Details:
`deploy/aws/README.md`.

On Fly.io, `bun run deploy:fly` runs the same host on one Machine that suspends when idle, with a volume and a
Tigris bucket for the journal. Details: `deploy/fly/README.md`.

| Var (host) | Default | |
|---|---|---|
| `BLOBGRES_JOURNAL` | — | `append` (S3 Express One Zone) or `objects` (any S3). Unset: local storage must be durable |
| `S3_BUCKET` / `S3_JOURNAL_BUCKET` | — | Snapshots bucket / journal bucket (defaults to the first). With `S3_ENDPOINT`, any S3-compatible API |
| `BLOBGRES_DATA_DIR` | in memory | Local SQLite files. Optional with a journal |
| `BLOBGRES_HOST_TENANT` | — | Serve one tenant only (set by the router per MicroVM) |
| `BLOBGRES_IDLE_EXIT_MS` | — | Exit when idle; the router starts a new host on the next request |
| `S3_VIRTUAL_HOSTED` | on for `*.tigris.dev` | `1`: bucket as a subdomain, `0`: as a path. Without `S3_ENDPOINT`, `AWS_ENDPOINT_URL_S3` and `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` are used (what `fly storage create` sets) |
| `BLOBGRES_PGWIRE_PORT` | — | Also listen for Postgres wire protocol connections on this TCP port. Off when unset (pgwire over WebSocket is always on) |
| `BLOBGRES_PGWIRE_SSL` | `require` | `require`: refuse password auth without TLS, and refuse to listen without a certificate. `prefer`: allow plaintext. `off`: never offer TLS |
| `BLOBGRES_PGWIRE_TLS_CERT` / `BLOBGRES_PGWIRE_TLS_KEY` | — | PEM text, `base64:` + base64 PEM, or file paths. Files are re-read when they change |
| `BLOBGRES_PGWIRE_IDLE_TX_MS` | `30000` | Roll back and close a pgwire connection idle inside a transaction for this long |
| `BLOBGRES_PGWIRE_SESSION` | `shared` | Set `exclusive` to reserve one clean backend per connection |
| `BLOBGRES_PGWIRE_LEASE_IDLE_MS` | `30000` | Maximum idle time in an exclusive connection |
| `BLOBGRES_MAX_OPEN` | unset | Maximum resident tenants on a Bun host. Reclaim idle slots first |
| `BLOBGRES_MAX_RSS_MB` | unset | Refuse a new slot above this projected process RSS. `BLOBGRES_BOOT_RESERVE_MB` defaults to 128 per cold slot |
| `BLOBGRES_THREADS` | `1` | `0`: run every database in the host's own thread. A long query then holds up all the others, and can't be cancelled |
| `BLOBGRES_SHUTDOWN_MS` | `8000` | On SIGTERM or SIGINT, how long running requests get to finish and changes to ship before the host exits |
| `BLOBGRES_TENANT_IDLE_MS` | `60000` | Close a tenant's Postgres after this long without requests (`0`: never). Ships pending changes first. Needs `BLOBGRES_DATA_DIR` or a journal to reopen from; in-memory tenants without one, and one-tenant hosts (MicroVMs), stay open |

## Using it from Vercel

```ts
import { createClient } from "blobgres/client";
import { drizzleTenant, migrateTenant } from "blobgres/client/drizzle";
import * as schema from "./schema";

const client = createClient({ url: process.env.BLOBGRES_URL!, token: process.env.BLOBGRES_TOKEN! });

export function dbFor(tenantId: string) {
  return drizzleTenant(client.tenant(tenantId), { schema });
}

// once per tenant; safe to repeat
await client.tenant("acme").create();

// per-tenant migrations (drizzle-kit output), applied atomically
await migrateTenant(dbFor("acme"), client.tenant("acme"), { migrationsFolder: "./drizzle" });

const rows = await dbFor("acme").select().from(schema.users);
```

Plain SQL: `client.tenant("acme").query("select * from t where id = $1", [1])`, `.exec(sql)`,
`.transaction([{ sql, params }, ...])` (atomic, one round trip), `.create()`, `.status()`, `.replicate({ base })`,
`.destroy()`, `.fork(to, { at })`, `.history()`, `.detach()`, `.listen(channels, cb)`, `.live(sql, params, cb)`
([LISTEN/NOTIFY and live queries](#listennotify-and-live-queries)). Requests time out after 60s by default
(`createClient({ timeoutMs })`).

In a browser, give the page a tenant token or a management grant, never `BLOBGRES_TOKEN`: whoever has the
token can run any SQL on that database.

The package is compiled ESM (`npm run build:dist`, run automatically on install from git), so Node and Next.js
on Vercel can import it without `transpilePackages`. `blobgres/server` is for Workers: bundled by wrangler it
includes the Durable Object, and elsewhere only the HTTP handler and types.

Values come back the way node-postgres + Drizzle expect: ints/floats/bools/JSON/arrays parsed; timestamps,
dates, `int8`, `numeric` and `bytea` as Postgres text. Parameters can be `Uint8Array` (`bytea`) and `bigint`.
JSON has no `NaN` or infinities, so the HTTP API sends them as the strings `"NaN"`, `"Infinity"` and
`"-Infinity"`; the client turns them back into numbers in float columns, and accepts them as parameters.

### Kysely

```ts
import { kyselyTenant } from "blobgres/client/kysely";

const db = kyselyTenant<DB>(client.tenant("acme"));
const orders = await db.selectFrom("orders").selectAll().where("total", ">", 50).execute();
```

`kyselyTenant` uses Kysely's Postgres adapter, query compiler and introspector, and sends each query
over HTTP. `db.transaction()` and `.stream()` throw: there are no interactive transactions over HTTP.
Use `tenant.transaction([...])` for an atomic batch, or Kysely's `PostgresDialect` over pgwire below.
Kysely's `Migrator` wraps migrations in a transaction, so over HTTP it needs `disableTransactions: true`
(each migration then runs statement by statement).

### Postgres wire protocol (psql)

With `BLOBGRES_PGWIRE_PORT` set, the Bun host accepts Postgres connections. The database name picks the
database, which must exist (`create`), and the password is `BLOBGRES_TOKEN` or a tenant token for that database.
`docker compose up` listens on 55432 without TLS (`PGWIRE_PORT` changes it):

```bash
psql "postgres://app:dev-token@127.0.0.1:55432/acme"
```

```ts
import pg from "pg";

const pool = new pg.Pool({
  connectionString: "postgres://app:dev-token@127.0.0.1:55432/acme",
});
await pool.query("insert into orders values ($1, $2)", [1, "lamp"]);
```

Interactive transactions work here, so Kysely's own `PostgresDialect` over a `pg.Pool` and
`drizzle-orm/node-postgres` work too. Messages go to the database's Postgres as they are, through
PGlite's protocol handler; replies wait until the commit is durable, as on the HTTP API.

- Each database is one Postgres session. While a connection has a transaction open, or has sent a Flush
  without its Sync, HTTP requests and other connections to that database wait. A connection holding it
  idle for `BLOBGRES_PGWIRE_IDLE_TX_MS` is closed and its transaction rolled back.
- Each connection has its own settings: startup options (`options=-c search_path=app`,
  `?application_name=`) and `SET` don't reach other connections or HTTP. A host puts them in place when a
  different client takes its turn, which costs about 0.1ms.
- Driver-created named statements are scoped to their connection. In shared mode, SQL `PREPARE`,
  temporary tables and advisory locks remain visible to other clients. Set
  `BLOBGRES_PGWIRE_SESSION=exclusive` to [reserve the backend](docs/sql-safety.md) for one client.
- When Postgres restarts under a connection (cold data eviction, takeover), a connection inside a
  transaction or with named prepared statements gets FATAL `57P01` and is closed; pools reconnect.
- Status, history and backups don't wait for an open transaction. Deleting or resetting a database ends its
  connections with FATAL `57P01`.
- Cancel requests (Ctrl+C in `psql`, or from a driver), `statement_timeout`,
  `transaction_timeout` and the idle timeouts work. See [Query limits](#query-limits).
- `COPY ... FROM STDIN` is refused, here and over HTTP: Postgres asking PGlite for COPY data hangs the
  process. `COPY ... TO STDOUT` works.
- Tested with `psql` 18, `pg`, Kysely's `PostgresDialect` and `drizzle-orm/node-postgres`.

#### TLS

The password is sent in clear, so off a private network the TCP port needs TLS. With
`BLOBGRES_PGWIRE_TLS_CERT` and `BLOBGRES_PGWIRE_TLS_KEY` set, the host answers `SSLRequest` and
upgrades the connection; with the default `BLOBGRES_PGWIRE_SSL=require`, a plaintext login is
refused. Direct TLS (`sslnegotiation=direct`, libpq 17+) isn't supported; the default negotiation is.

```bash
psql "postgres://app:$BLOBGRES_TOKEN@db.example.com:5432/acme?sslmode=verify-full&sslrootcert=system"
```

#### Query limits

`SET statement_timeout = '5s'` limits a connection's queries, and one startup option limits a pool's
(`new pg.Pool({ statement_timeout: 5000 })`). For everyone who uses a database, HTTP included, store it there:

```sql
alter role postgres set statement_timeout = '30s';
```

Postgres in WASM has no signals, so blobgres adds a check to PGlite's interrupt polling. On the Bun host each
open database also runs in its own thread, so a long query doesn't hold up the others.

A Durable Object has one thread, so there a long query is suspended every few milliseconds (WebAssembly
JSPI) to let cancel requests and status calls in. Timeouts are less exact on Cloudflare, because its clock
leaves out most of the time spent computing: in our tests, queries that compute without a pause ended 2 to 3
seconds after limits of 0.5, 3 and 10 seconds. They never end early, and time spent waiting (`pg_sleep`)
counts exactly. `limits.cpu_ms` in `wrangler.jsonc` still applies, and reaching it restarts the database.

#### Over a WebSocket (Cloudflare included)

Every host also serves pgwire as a WebSocket at `/v1/tenants/<database>/pgwire` on its HTTP port, so it
goes wherever the HTTP API goes: through Caddy, an ALB or the router. On Cloudflare the Worker hands the
upgrade to the database's Durable Object, which runs the connection; Workers can't accept TCP, so this
is the only way in there. The WebSocket URL fixes the
database, and it is only as private as the endpoint (use `https://`). `pgwire-proxy` gives `psql` and
drivers a local TCP port for it:

```bash
bun src/node/main.ts pgwire-proxy https://blobgres.<you>.workers.dev   # PORT, default 55432
psql "postgres://app:$BLOBGRES_TOKEN@127.0.0.1:55432/acme"
```

The Bun host pings every 25s, and so does the proxy, so proxies that drop quiet WebSockets keep idle
connections open. On Cloudflare a Durable Object with a connection open stays awake (and billed for
duration) until it closes; it can't hibernate, because the session lives in its memory. Replies go out
in 1MB WebSocket frames.

#### On each deploy

| Deploy | Connect to | TLS |
|---|---|---|
| Cloudflare (`bun run deploy`) | `pgwire-proxy https://<worker>.workers.dev` | Cloudflare's |
| Docker Compose | `127.0.0.1:55432` | none (local port) |
| EC2 (`deploy:aws`) | `<ip or domain>:5432`, opened in the security group | Caddy's certificate (Let's Encrypt, IP or domain), copied for the host when renewed: `sslmode=verify-full&sslrootcert=system` |
| Fly.io (`deploy:fly`) | `<app>.fly.dev:5432` over IPv6; `BLOBGRES_FLY_IPV4=1` adds a dedicated IPv4. No IPv6: `pgwire-proxy` | Self-signed, made by the script; it saves the certificate to `deploy/fly/pgwire-cert.pem` for `sslrootcert` |
| Fargate (`deploy:aws:fargate`) | `pgwire-proxy <url>`: Express Mode's load balancer is HTTP only | The load balancer's |
| MicroVMs (router) | `pgwire-proxy <router url>`: the router checks the password, starts the database's MicroVM and relays the WebSocket to it | The router endpoint's |

Fly's own `pg_tls` handler isn't used: a report on Fly's forum (Oct 2026) says it fails the handshake with
libpq 17+, which always asks for the `postgresql` ALPN protocol. I haven't reproduced that. An open
connection keeps a Fly Machine or MicroVM from suspending. Fly.io was verified on a live deploy (TCP
with TLS, and the WebSocket). EC2 was rehearsed locally with `up.sh` and Caddy's internal CA, not
deployed; Fargate and the router relay to MicroVMs have run only locally. `BLOBGRES_PGWIRE_PORT=off bun run deploy:aws` leaves 5432 closed on EC2.

### LISTEN/NOTIFY and live queries

`NOTIFY` and `pg_notify()` work from HTTP and pgwire. Listen from a pgwire connection the usual way,
or from the HTTP client:

```ts
const t = client.tenant("acme");

// Resolves once the database listens, so a NOTIFY sent after this arrives.
const sub = await t.listen(["jobs"], (n) => console.log(n.channel, n.payload));
await t.query("select pg_notify('jobs', $1)", ["42"]);

// Runs now and again after every write; the callback gets the result whenever it changes.
const todos = await t.live("select * from todos where done = $1 order by id", [false], (r) => render(r.rows));

sub.close();
todos.close();
```

```ts
const c = new pg.Client("postgres://app:dev-token@127.0.0.1:55432/acme");
await c.connect();
c.on("notification", (n) => console.log(n.channel, n.payload));
await c.query("LISTEN jobs");
```

Each database is one Postgres session, so the engine routes notifications itself: every pgwire connection
and HTTP stream gets the channels it listened to, and only after the sending transaction commits and its
commit is durable. A connection inside a transaction gets them after it ends, as in Postgres. `LISTEN`
inside a transaction that rolls back does nothing, and one connection's `UNLISTEN *` leaves the others
listening. `LISTEN`/`UNLISTEN` over HTTP `query`/`exec`/`transaction` returns 400: use `listen`.

A live query reruns as a `READ ONLY` transaction `BLOBGRES_LIVE_DEBOUNCE_MS` (50ms) after any commit that
wrote, and its result is sent only when it changed. It doesn't track which tables a commit touched, so
every live query reruns after every write, and after a reset from backup; `BLOBGRES_LIVE_MAX` (100) caps them per database. If a rerun
fails (the table was dropped), the stream ends with that error, and `onClose(err)` and `sub.closed` report
it. There's no automatic reconnect.

Both are server-sent event streams (`POST /v1/tenants/:t/listen`, `POST /v1/tenants/:t/live`), so they go
through the router and Cloudflare like the rest of the API. On Cloudflare a Durable Object with a stream
open stays awake. It only notices a client that went away on its next write, and pings every 10s, so a
closed stream lingers up to ~20s there. Design notes: [docs/realtime.md](docs/realtime.md).

### Vectors (pgvector)

pgvector 0.8.7 is bundled on every host: `vector`, `halfvec`, `sparsevec`, `bit`, HNSW and IVFFlat indexes.
Indexes are ordinary relation files, so they replicate, restore, fork and tier like the rest of the database.

```ts
import { pgTable, integer, text, vector, index } from "drizzle-orm/pg-core";
import { cosineDistance } from "drizzle-orm";

export const docs = pgTable("docs", {
  id: integer("id").primaryKey(),
  body: text("body").notNull(),
  emb: vector("emb", { dimensions: 384 }),
}, (t) => [index("docs_emb").using("hnsw", t.emb.op("vector_cosine_ops"))]);

// the migration needs `create extension if not exists vector;` before the table
const near = await db.select({ id: docs.id, d: cosineDistance(docs.emb, q) })
  .from(docs).orderBy(cosineDistance(docs.emb, q)).limit(10);
```

Plain SQL takes a JS array (or `Float32Array`) for a `vector` or `halfvec` parameter:
`t.query("select id from docs order by emb <=> $1 limit 10", [q])`. A `sparsevec` parameter goes as text,
`'{1:0.5,7:1}/1000'`. Results come back as pgvector text (`"[1,0,0]"`), the same as node-postgres; Drizzle's
`vector` column turns it into `number[]`.

Size the index against memory. On Cloudflare the defaults are `maintenance_work_mem=16MB`,
`shared_buffers=32MB` and a chunk cache of about 30MB (`BLOBGRES_MEMORY_MB=96`); on the Bun host
`shared_buffers=8MB` and a 16MB cache unless `BLOBGRES_MEMORY_MB` is set (`deploy:fly` sets it). The measurements below used the Bun host's defaults. Two things
happen when a tenant outgrows them:

- **Index builds.** An HNSW graph that doesn't fit `maintenance_work_mem` is built on disk: 20,000 rows
  took 346s instead of 12s. pgvector logs `hnsw graph no longer fits into maintenance_work_mem after 7980 tuples`
  for 384-d vectors at 16MB. Raise it for the one statement in a batch; `set local` reverts at commit:

  ```ts
  await t.transaction([
    { sql: "set local maintenance_work_mem = '64MB'" },
    { sql: "create index docs_emb on docs using hnsw (emb vector_cosine_ops)" },
  ]);
  ```

  A plain `set` over HTTP sticks for later HTTP requests, until Postgres restarts. On Cloudflare the WASM heap already sits
  around 66MB, so 64MB more runs the isolate out of memory: create the index on the empty table and insert
  the vectors in batches instead.
- **Queries and inserts.** Once the index is bigger than `shared_buffers` plus the chunk cache, every
  search pages it through the cache. On the Bun host raise `BLOBGRES_CACHE_MB` or
  `BLOBGRES_POSTGRESQL_CONF=shared_buffers=64MB` (both are per tenant, so multiply by open tenants).

Measured with random 384-d vectors, cosine HNSW (m=16, ef_construction=64), in-process on an M-series Mac
(`DOStorageFS` + SQLite). Build time:

| Rows | `maintenance_work_mem` | Build |
|---|---|---|
| 5,000 | 16MB (default) | 2.2s |
| 10,000 | 16MB | 23.6s |
| 20,000 | 16MB | 346s |
| 20,000 | 64MB | 11–13s |
| 50,000 | 128MB | 31.4s |

Search and insert at 20,000 rows (39MB index, 32MB table):

| Caches | KNN (k=10) | Insert one row |
|---|---|---|
| defaults | 33ms | 47ms |
| `BLOBGRES_CACHE_MB=96` | 3.0ms | 7.8ms |
| `shared_buffers=64MB` | 1.1ms | 4.2ms |

At 5,000 rows with defaults: 1.5ms KNN, 4.8ms insert.

In local workerd over HTTP: 5,000 rows build in 2.8s and search in 7ms; 20,000 rows with `set local
maintenance_work_mem = '64MB'` build in 14.6s and search in 180ms with default caches. On Cloudflare
(index created first, vectors inserted 250 per request): 5,000 rows search in ~50ms server time; around
20k rows a 250-row insert takes 5–8s, and near 24k it passes the ~30s write limit (see
[Limits and caveats](#limits-and-caveats)). `halfvec` stores 2 bytes per dimension instead of 4.

### HTTP API

All routes need `Authorization: Bearer <token>`; tenant ids match `[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}`.

Two kinds of token:

Browsers can call the API from any origin (`BLOBGRES_CORS_ORIGIN` narrows that).

- `BLOBGRES_TOKEN` can call every route for every tenant.
- A tenant token, `await tenantToken(BLOBGRES_TOKEN, "acme")` from `blobgres/client`, can call only `query`,
  `exec`, `transaction`, `listen`, `live`, `status` and `history`, and only for `acme` (401 for other tenants, 403 for other
  routes). It is an HMAC of the tenant id, so nothing is stored, and rotating `BLOBGRES_TOKEN` revokes all of
  them. These tokens survive name reuse. For independent revocation and expiry use
  [management grants](docs/management.md). Both grant unrestricted SQL on the target database.

| Route | Body | Returns |
|---|---|---|
| `POST /v1/tenants/:t/create` | | `{ tenant, created }`; `created` is false if it existed |
| `POST /v1/tenants/:t/query` | `{ sql, params?, rowMode? }` | `{ rows, fields, affectedRows }` |
| `POST /v1/tenants/:t/exec` | `{ sql }` (multi-statement) | `QueryResult[]` |
| `POST /v1/tenants/:t/transaction` | `{ statements: [{ sql, params? }], rowMode?, idempotencyKey? }` | `QueryResult[]` |
| `POST /v1/tenants/:t/listen` | `{ channels: string[] }` (1–100 names, ≤63 bytes) | `text/event-stream`: `ready`, then `notification` events `{ channel, payload }` |
| `POST /v1/tenants/:t/live` | `{ sql, params?, rowMode? }` | `text/event-stream`: a `rows` event (`QueryResult`) now and after each change; `error` ends it |
| `GET /v1/tenants/:t/status` | | sizes, heap, cache stats, replication state, open subscriptions, `rejectedSettings` |
| `POST /v1/tenants/:t/replicate` | `{ base?, detach? }` (booleans) | ship now; `base` takes a new base snapshot, `detach` also copies data still owned by the parent (forks) |
| `POST /v1/tenants/:t/evict` | `{ bytes? }` | drop cold data locally now (default: all that is eligible); the server also does this on its own |
| `POST /v1/tenants/:t/gc` | `{ minAgeMs? }` | delete unreferenced objects |
| `POST /v1/tenants/:t/reset-from-remote` | | discard local state, restore from bucket |
| `POST /v1/tenants/:t/destroy` | `{ confirm: "<tenant>" }` | delete the tenant locally and in the bucket, and end its connections (409 while forks depend on it) |
| `POST /v1/tenants/:t/fork` | `{ to, at?, operationId? }` | `{ tenant, from, version }`; 409 if `to` exists |
| `GET /v1/tenants/:t/history` | | versions you can fork from, and live forks |

Errors: `{ error: { message, code?, detail?, hint?, position?, fenced? } }` — 400 SQL error, 401, 404 (`missing: true`
when the database doesn't exist), 409 fenced, 500, 503 while a host stops.

Every response carries `Server-Timing: app;dur=<ms>`, the time spent in the Worker or host with the
database included. The rest of the latency a client sees is network.

Other Workers can skip HTTP and call the Durable Object over RPC: `tenantStub(env, id).query(id, sql, params)`.

## How it works, in pictures

Six short animations, each stepping through one part of the system in plain language. They are
generated by `bun docs/diagrams/build.ts`.

![Your app sends a query through a front door to each customer's own database server, which saves it and backs it up to cloud storage](docs/diagrams/1-overview.svg)

![How a change is saved: the change log is stored before your app hears done; table blocks are saved together later](docs/diagrams/2-commit-path.svg)

![How backups work: recent changes are gathered, uploaded as one new file, and the file list is updated](docs/diagrams/3-replication.svg)

![Databases bigger than the server: unused blocks live only in cloud storage and are downloaded when a query needs them](docs/diagrams/4-tiering.svg)

![How it runs on AWS: every change goes into a log in S3 first, so a crashed server is replaced without losing anything](docs/diagrams/5-aws.svg)

![Copying a database instantly: the copy points at the original's backup files instead of duplicating them](docs/diagrams/6-branching.svg)

## How it works

**Filesystem** (`src/fs/do-storage-fs.ts`). PGlite's `BaseFilesystem` hook is a synchronous Node-style fd
API; Durable Object SQLite is synchronous too. Files are `fs_node` rows; content is `fs_chunk(fid, idx, ver,
data)` with 64KB chunks keyed by a stable file id (renames are free; truncation either re-keys or writes
tombstones so restores can't resurrect data). All-zero chunks are stored empty. Writes go to an LRU cache and
are flushed in single transactions, which keeps on-disk state crash-consistent. The sync after each query
persists the WAL; data pages Postgres writes back wait in the cache (coalescing) until a checkpoint, 8MB of
dirty data, a metadata operation or a replication cut, which is safe because Postgres writes WAL before the
pages it covers and redoes them after a crash. A commit therefore costs one SQLite row, the unit Cloudflare
bills writes in. Pages can't tear (a page never spans a chunk and chunks are
written whole), so full-page images are off. There is no index on `ver` (it would double every write);
an incremental cut reads the chunks written since the last one, tracked in memory, and only the first
cut after a restart or restore scans the table.

**Tiering** (`src/tiering/fetcher.ts`, location tables in the filesystem). Packs are written uncompressed
(the chunks inside are already zstd), so each chunk is a byte range, and every commit uploads a location
index: chunk → pack, offset, length. Locally, `fs_loc` records where every committed chunk lives.

- *Eviction.* Past `BLOBGRES_LOCAL_MAX_MB`, after a commit, Postgres is shut down (its shared buffers could
  otherwise write back a page into a chunk we dropped) and the coldest 4MB windows of committed chunks are
  deleted locally, down to 75%. Only data files of user relations of 1MB or more are eligible, never a
  file's last chunk (relations grow into it), never anything not yet in the bucket.
- *Faults.* Reading a chunk that is only remote fails with `EIO`; Postgres reports `could not read block`,
  the statement aborts cleanly, the Durable Object fetches the chunk plus readahead (16 chunks, doubling on
  sequential faults up to 16MB; small files whole) with coalesced range GETs, and runs the statement
  again. Postgres can't wait for I/O in the middle of a read (a query is suspended only at interrupt checks),
  so retrying is the mechanism. A cold full scan converges in a handful of rounds.
- *Never fails where Postgres can't take it.* Truncation runs inside a critical section in Postgres, so
  truncating a file with remote chunks moves their locations instead of reading them. Whole-chunk
  overwrites never read.
- *Bases by reference.* A new base lists the packs that already hold unchanged chunks instead of
  uploading them again, so taking a base of a 40GB tenant costs an index, not 40GB. Packs that are mostly
  garbage get their live local chunks re-shipped so they can be deleted.
- *Lazy restore.* An empty object downloads the indexes and the file table, fetches the small non-relation
  files Postgres needs to boot, and starts. Crash recovery may read cold pages; boot faults are fetched
  (whole file, bounded) and boot is retried.

**Robustness details.** Open file handles follow renames and writes to unlinked files are discarded (no
orphaned chunks). A first `initdb` (or template copy) that was interrupted is detected and redone. If the bucket is unreachable
at startup the tenant keeps serving from local storage and replication retries; only an *empty* object
(which must restore) fails. A conditional HEAD write whose response was lost is re-checked, so client
retries never cause a false fence. A fenced writer closes its open cut so it stops paying copy-on-write.

**A new bucket.** Each database remembers which bucket its data is in. Point a host at an empty bucket and the
first backup is a complete one; a journaled host makes it before it serves the database. If some data exists only in the old bucket (evicted
locally, or never fetched after a restore or fork), the database refuses to back up or start there, says so,
and leaves the local copy alone.

**Settings Postgres can't start with.** If a boot fails with `ALTER SYSTEM` settings present, they are set
aside and the boot is tried without them. `status` returns them as `rejectedSettings`, and the console shows them.

**Vacuum** (`src/engine/vacuum.ts`). PGlite has no background processes, so the engine follows autovacuum's
rules itself: a few seconds after a write, and before an idle database closes, it vacuums and analyzes the
tables past Postgres's thresholds. `autovacuum_*` settings and storage parameters apply. Space inside a table is
reused rather than returned, as in Postgres; `VACUUM FULL` shrinks the files.

**Stopping** (`src/node/signals.ts`). On SIGTERM a host refuses new work with 503, lets requests finish, ends
streams and connections, ships pending changes and exits with code 0.

**Branching** (`forkDatabase` in `src/replication/replicator.ts`).

```ts
const main = client.tenant("acme");
const preview = await main.fork("acme-pr-142");              // current state
const { versions } = await main.history();                   // [{ hi, kind, at }, ...]
const before = await main.fork("acme-before-import", { at: versions[3].hi });
```

A fork is a new HEAD under its own prefix that lists the parent's base and delta packs up to the chosen
version. Nothing is copied; the fork's Durable Object restores lazily from the location indexes on its first
query and writes its own changes under its own prefix. To keep the shared packs alive, the fork writes a pin
into every database it borrows from (`<parent>/pins/<fork>-<attempt>.json`, grandparents included for a fork of a
fork), and every deletion path honors pins. The fork's own bases keep referring to parent data it never
rewrote, so pins stay (narrowed to what is still referenced) until `detach()`, which copies the parent-owned
packs under the fork's prefix and drops the pins. Pins whose fork no longer needs them (it detached or was
destroyed, but cleanup failed; or it died while being created) are pruned automatically, so a failed cleanup
never blocks garbage collection or destroy for good.

Forking "now" checkpoints, then waits only for writes acknowledged before the call, so it finishes under
constant write load and the fork starts with almost no crash recovery to run.
Forking a cold tenant, or at an earlier version, reads HEAD only and does not load the database. Destroying a fork releases its
pins; destroying a tenant that still has forks is refused.

Point-in-time forks can use any version in `history()`: the base and every delta since. History is trimmed
when a new base is taken (when deltas grow past the base's size), so how far back you can go depends on
write volume.

**Replication** (`src/replication/`). Each flush stamps chunks with a version counter. A *cut* freezes
`(lo, hi]`; chunks overwritten while a cut is being shipped are first copied aside (copy-on-write), so a cut is
a consistent image even though it streams out over many alarms. Layout per tenant:

```
<prefix>/<tenant>/HEAD                     commit point, conditional writes, epoch
<prefix>/<tenant>/b/<hi>-<writer>/*.pack   base snapshot
<prefix>/<tenant>/d/<hi>-<writer>/*.pack   deltas
<prefix>/<tenant>/n/<hi>-<writer>.json.gz  node table
<prefix>/<tenant>/i/<hi>-<writer>.idx      location index of the cut (tiering)
<prefix>/<tenant>/c/<hi>-<writer>/*.pack   packs copied from the parent when a fork detaches
```

Restore = the indexes of base + deltas, keeping the highest version per chunk (order-independent, so they
download in parallel) + newest node table, then Postgres crash recovery; chunk data follows on demand (or
up front with `BLOBGRES_LAZY_RESTORE=off`). Chains written without tiering restore from whole packs. The node table is re-uploaded only when file
structure changes, not on every delta. A new base is taken when deltas outgrow the base; superseded objects are deleted after commit.

**Workers compatibility** (`build/build-wasm.mjs`, `src/wasm/shim.ts`). Emscripten builds tiny thunk
modules at runtime and Postgres `dlopen`s `.so` side modules; both are precompiled at build time and served by
content hash through a `WebAssembly.Module/compile/instantiate` shim. `dlopen` only parses a `.so` file's
leading `dylink.0` section, so `pglite.data` and the extension tars keep a stub in its place (the section, a
custom section naming the original, zeros) and the bytes ship once, precompiled. Extension bundles are unpacked into
PGlite's filesystem during startup. `pglite.wasm`'s imported memory minimum is patched from 2048 to 512 pages.

## Limits and caveats

- `convert_to`/`convert_from` to a non-UTF8 encoding return no rows and hang the tenant's next query. This is
  stock PGlite 0.6.3 behaviour (it reproduces outside blobgres); avoid encoding conversions.
- One writer per tenant (by design: the Durable Object). Many tenants scale out independently.
- Without a bucket (or with `BLOBGRES_TIERING=off`), a tenant holds at most 10GB of *compressed* data (the
  Durable Object limit; typical row data compresses ~4×, vectors barely).
- Vector indexes should fit the tenant's caches. Past that, searches page through them; see
  [Vectors](#vectors-pgvector) for measured sizes. On Cloudflare an HNSW index over 384-d vectors stops
  taking inserts at ~24k rows: 250 inserts then take over 30s (next item). `halfvec` halves the size.
- **Cloudflare resets a Durable Object when a request writes and runs for more than ~30s** ("Durable
  Object storage operation exceeded timeout which caused object to be reset"). The error does not mean the
  statement was rolled back: in one run, six 250-row inserts that each returned this error all committed. Check
  before retrying a write that failed this way.
  Measured: one `INSERT ... SELECT` of 500k narrow rows took 24.5s and worked, 1M failed at 34s. Split bulk
  loads into requests well under that, add foreign keys after loading (checking each inserted row locks
  its parent row, which rewrites a random parent page per row), and create a vector index before loading
  the vectors rather than after. The first request after such a reset replays WAL and can hit the same
  limit once; the one after it boots. See [docs/workloads.md](docs/workloads.md).
- With tiering, the working set must fit the watermark. A query whose cold data is large pays network
  fetches: a point lookup on cold data adds roughly one or two R2 round trips per faulting page, and a
  cold scan retries a handful of times while readahead widens. Every fetch is an R2 class B operation.
- Eviction shuts Postgres down; the next request boots it again (~1–2s). With an 8GB watermark and
  eviction down to 6GB, that happens once per ~2GB of new local data.
- Statements that hit cold data are re-run by the server: single statements, `transaction([...])`,
  `exec` without transaction control, and `exec` that is one `BEGIN ... COMMIT` block. An `exec` that
  mixes committed and uncommitted parts (`...; COMMIT; ...`) is refused before execution.
  Use [keyed batches](docs/sql-safety.md) to retry a write whose response was lost.
- On Cloudflare, `statement_timeout` can end a computing query a few seconds late ([why](#query-limits)).
- No interactive transactions over HTTP (Drizzle's `pg-proxy` has none either); use `transaction([...])`, or
  pgwire on a Bun host.
- Live queries rerun after every write to the database, not only writes to the tables they read: on a
  write-heavy database each one costs a query per debounce window.
- A Durable Object does not serve requests while an alarm runs, so replication runs in short slices; while a
  large base snapshot ships, queries can wait up to ~one slice (~0.3–1s locally). Writes are slower while a
  cut is open because overwritten chunks are copied aside.
- Durable Objects commit to local Durable Object storage before replying. Bun uses SQLite WAL
  with FULL sync on disk. A journaled host also waits for journal publication. Snapshot timers
  set a target delay. A bucket outage can extend lag indefinitely. Without a journal, losing the
  primary can lose every write after the last completed remote snapshot.
- Lazy restore and fork time grows with the number of chunks (the indexes: ~28 bytes per 64KB chunk), not
  with data size; the data then arrives on first read. Chains written without tiering restore eagerly
  (500MB-class databases: seconds to tens of seconds).
- Native history reaches back to the last base. Retain independent snapshots with a management policy.
- Cold boot ~1–2s per tenant (WASM instantiate + Postgres startup); objects stay warm between requests.
- AWS: the journal, host and router are tested with real host processes against an S3
  emulator; S3 Express appends are tested against an emulation of their semantics, and the
  MicroVM spawner follows the documented API but has not run against AWS yet. Each journal batch adds two sequential PUTs for staging and publication.
- Verified in local workerd (wrangler dev), Bun, against RustFS, and on Cloudflare (Dec
  2026: HTTP, psql through `pgwire-proxy`, pgvector, replication to R2 and a restore from it, and the
  hobby and medium workloads in [docs/workloads.md](docs/workloads.md)). Local workerd doesn't enforce the 128MB isolate limit, so a
  change that adds memory can pass every local test and still fail on Cloudflare.

## Tests

```bash
bun test test/fs-model.test.ts test/fs.test.ts test/replication.test.ts   # unit + PGlite integration
bun test test/tiering.test.ts                                              # eviction, faults, lazy restore/fork, detach
bun run verify                                                            # full suite, including RustFS and workerd
bun test test/data-safety.test.ts test/upkeep.test.ts                      # unknown names, fork conflicts, new buckets, bad settings, vacuum
bun test test/sessions.test.ts test/limits.test.ts test/serving.test.ts    # per-connection settings, timeouts, cancel, threads, shutdown, CORS, grants
bun test test/node.test.ts test/dev.test.ts                                # the server on Node from dist/ (npm run build:dist first), npx blobgres dev
bun test test/values.test.ts test/package.test.ts                          # NaN, bytea and bigint over HTTP; importing the package in Node
bun test test/journal.test.ts                                              # commit journal: crash, fencing, trim, rebuild
bun test test/deferred-writes.test.ts                                      # crashes while data pages lag the WAL
bun test test/cut-tracking.test.ts                                         # tracked cuts read exactly what a scan reads
bun test test/vector.test.ts                                               # pgvector params, HNSW, replicate + restore
bun test test/extensions.test.ts                                           # pgcrypto, pg_uuidv7, pg_stat_statements, pg_textsearch, pg_ivm (+ workerd if running)
bun test test/pgwire.test.ts                                               # psql/pg wire protocol, Kysely over HTTP and pgwire
bun test test/pgwire-transports.test.ts                                    # TLS, WebSocket, pgwire-proxy, router relay, limits
bun test test/template.test.ts                                             # new databases from the template: no initdb, replicate, restore
bun test test/memory-budget.test.ts                                        # BLOBGRES_MEMORY_MB: shared_buffers share, cache sized from the heap, split between tenants
npm run dev & bun test test/e2e-client.test.ts                            # full stack in workerd (skips if not running)
bun test test/cloudflare-bench.test.ts                                     # workload mix through the Worker (workerd, or BLOBGRES_BENCH_URL)
bun test test/site.test.ts                                                 # landing page, deployment diagrams and local guide
```

## Landing page

```bash
bun run build:site
python3 -m http.server 4321 -d dist/site
```

Open [the landing page](http://localhost:4321/). The build writes `index.html` and `guide.html`
to `dist/site/`. Keep both files together. Each includes its font, styles and script.
Switch deployments below the diagram to follow Acme’s request on Cloudflare, an AWS host,
AWS MicroVMs or Fly.io. Dashed arrows show background backups.

The repo is linked to the `blobgres` Vercel project on the linesofcode team, which serves
[blobgres.vercel.app](https://blobgres.vercel.app). A push to `main` deploys the site when `site/`,
`README.md`, `package.json` or `vercel.json` change. `bun run deploy:site` builds and deploys from
your checkout without a push. `vercel.json` holds the build command and output directory.

Run `bun site/build.ts` to refresh the checked-in previews after changing the site or the
Cloudflare, curl, Drizzle or fork examples in this README. The pages are written for the
released project: the quickstart installs `blobgres` from npm and runs `npx blobgres dev`. The guide
also shows Docker, which builds the image from the public GitHub repo. No image is published.

## License

[MIT](LICENSE). The npm package includes PGlite and other WASM builds under their own licenses, listed in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
