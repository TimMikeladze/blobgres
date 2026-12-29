# Manage Blobgres databases

## Start a local project

```sh
bun install
export BLOBGRES_MANAGEMENT_TOKEN="$(openssl rand -hex 32)"
bun run manage
```

Open [the console](http://127.0.0.1:8799). Use the management token from the server shell. The console keeps it in session storage for this tab. Sign out when finished. For CLI access, set the same variable in a second shell.

```sh
bun run blobgres create orders --request-id create-orders
bun run blobgres exec orders 'create table orders(id bigint primary key, item text)'
bun run blobgres query orders "insert into orders values (1, 'desk') returning *"
bun run blobgres template orders orders-clean
bun run blobgres workspace trial --from orders-clean --expires-in 2h
bun run blobgres connect trial
```

`connect` requires `psql`. It opens a temporary loopback TCP proxy and connects via WebSocket. Type `\q` to quit. Startup options such as `search_path` are passed on. The console, HTTP requests and other connections keep working while you are connected; they wait only while a transaction is open. Start the service with `BLOBGRES_PGWIRE_SESSION=exclusive` to [reserve a fresh backend](sql-safety.md) per connection instead, with a pool size of one per database.

## Run SQL in the console

Open a database and switch to the SQL tab. Type SQL and press Cmd+Enter (Ctrl+Enter elsewhere) to run the selection, or the whole editor when nothing is selected. Each statement gets its own result tab. A result shows at most 1,000 rows and says how many the statement returned. Click a cell for its full value. Copy a result as CSV or JSON, or download the CSV.

The Tables pane lists tables and views with their columns. Click a column to insert its name, or the play button to preview 100 rows. It reloads after DDL. History keeps the last 100 runs per database. Drafts and history live in this browser's local storage and Sign out clears them.

Statements in one run share an implicit transaction, so a failure rolls back the earlier statements in that run. An error moves the caret to the reported position. Snapshots and templates are read-only: fork them to query. The console calls these routes with the management token:

```sh
curl -H "authorization: Bearer $BLOBGRES_MANAGEMENT_TOKEN" http://127.0.0.1:8799/api/databases/orders/sql \
  -d '{"sql":"select id, item from orders order by id"}'
# {"ms":2.1,"results":[{"fields":[{"name":"id","dataTypeID":20},...],"rows":[["1","desk"]],"rowCount":1,"affectedRows":0}]}
curl -H "authorization: Bearer $BLOBGRES_MANAGEMENT_TOKEN" http://127.0.0.1:8799/api/databases/orders/schema
```

Rows come back as arrays in column order. `int8`, `numeric`, dates and times stay as Postgres text. `NaN` and infinities are strings. A long query holds its own database until it finishes, and other databases keep running. The console has no cancel button: set `statement_timeout`, or run it through `connect`, where Ctrl+C works.

## Choose storage before creating databases

The default binds to loopback. The catalog, host SQLite files and local object store live under `.data/manage`. SQLite uses WAL and FULL synchronization. Losing that directory can lose the entire project, including snapshots. Keep it on persistent disk and back up the whole directory while stopped.

To manage a separate Blobgres host or Worker with a bucket, set `BLOBGRES_UPSTREAM` to its HTTPS base URL and `BLOBGRES_TOKEN` to its administrator secret. Use a **different** `BLOBGRES_MANAGEMENT_TOKEN`. Start with a fresh `BLOBGRES_CATALOG_DIR` per backend. Run a single manager per catalog. Keep the catalog with its matching upstream and preserve the upstream prefix. The manager checks the URL on reopen. It cannot detect swapped storage behind an unchanged URL.

A managed name maps to a unique physical tenant ID. Existing upstream tenants stay outside the catalog. Avoid editing managed IDs directly. Keep upstream credentials private. Management policies, grants and quotas apply only through the gateway. If exposing the service beyond loopback, use a trusted network with HTTPS and WebSocket forwarding. Configure `BLOBGRES_BIND`, `PORT` and the client variable `BLOBGRES_URL` accordingly.

## Issue access

```sh
bun run blobgres grant trial --expires-in 30m
bun run blobgres inspect trial
bun run blobgres revoke trial GRANT_ID
```

The first command returns the token once. Give a trusted project only that token as `BLOBGRES_GRANT`. It takes priority over the management token in the CLI. Grants allow unrestricted SQL on one writable database via HTTP and pgwire, its listen and live query streams, and reading its status and history. Browsers can use them from any origin (`BLOBGRES_CORS_ORIGIN` narrows that). They cannot administer the project. Only a digest is stored. Grants expire with their database or sooner. Revocation closes sessions and streams, and expiry is checked on messages and once per second. Work already submitted can still commit. Recreating the same name assigns a new ID.

To retry a write after a lost response, keep the same JSON file and request ID.

```sh
printf '%s\n' '[{"sql":"insert into orders values ($1, $2) returning id","params":[2,"lamp"]}]' > order.json
bun run blobgres transaction trial --file order.json --request-id order-2
```

Running that command again returns the original result. Changing the statement or parameters under the same ID returns a conflict. The CLI requires an ID for this command.

Use the management URL, grant and logical name with `createClient({ url, token }).tenant("trial")` for `query`, `exec`, `transaction`, `listen`, `live`, `status` or `history`. See [idempotent retries](sql-safety.md). Use a distinct sanitized database for each coding agent. Databases on one host run in separate threads of one process, which does not contain hostile SQL, memory growth or resource exhaustion.

## Keep restore points

```sh
bun run blobgres snapshot orders before-change
bun run blobgres policy orders --every 1h --retain 7d
bun run blobgres points orders
bun run blobgres inspect orders
bun run blobgres verify orders
bun run blobgres restore orders recovered --at yesterday --request-id recovery-1
```

To recover when the source cannot serve history, choose a saved snapshot from the console or use its ID from `points`.

```sh
bun run blobgres restore orders recovered-copy --snapshot-id SNAPSHOT_ID --request-id recover-order-copy
```

`GET /api/databases/orders/points` returns available versions and detached snapshots. A `historyError` means live versions could not be listed. The snapshot list comes from the catalog. An explicit snapshot restore uses its own stored data and physical ID. The service refuses a snapshot belonging to another database. A timestamp restore requires live history so it can compare all available points.

Choose a time covered by your history. `yesterday` means 24 hours before the initial server request. The server saves the selected point by request ID, so retrying with the same ID uses the original selection. For repeatable recovery use an explicit UTC timestamp such as `2026-12-19T15:00:00Z`, or a version number from `inspect`. Date-only inputs use UTC. Include a time zone with timestamps. The console converts local input to UTC. The result includes the selected source, version and timestamp. The service uses the most recent available point at or before the request. This can precede the requested time by many hours. A gap before the earliest point returns 409. A snapshot's time records when it became ready. Native history can shrink to one version after a new base. This is snapshot-based restore without replay to an arbitrary transaction time.

Snapshots and templates detach into independent bases. The gateway refuses direct SQL on them. Fork a writable copy to make changes. A policy becomes due immediately. A sweep runs every ten seconds while the service runs. Intervals must be at least one minute and shorter than retention. A stopped service misses scheduled snapshots. Monitor `bun run blobgres events` for failures, including quota errors. `policy orders --off` stops future snapshots. Existing snapshots keep their leases.

`verify` forks a disposable copy, scans stored tables including keyed transaction receipts and populated materialized views, and reports row counts and fingerprints. The console and `inspect` show the last successful version, table and row counts. When available they also show object and legacy pack counts. Check `events` for subsequent verification failures. Compare them with independent expected results. The embedded service also checks the copy's referenced objects. External operators can run the [read-only bucket check](recovery.md#inspect-a-bucket-without-writing). These checks do not prove completeness of application data or test every failure mode.

## Branches and migrations

```sh
bun run blobgres preview pr-142 --from orders-clean --expires-in 1h
printf '%s\n' '["alter table orders add column shipped boolean default false"]' > shipping.json
bun run blobgres migrate shipping --targets pr-142,trial --file shipping.json --dry-run
bun run blobgres migrate shipping --targets pr-142 --file shipping.json
bun run blobgres diff orders pr-142
bun run blobgres migrate shipping --targets pr-142,trial --file shipping.json
```

A preview requires a template. For a writable copy of an ordinary database use `workspace` or `fork`. A template contains the source rows. Remove any sensitive data before creating it.

Use one SQL statement per JSON string. Dry run reports recorded and pending targets. Apply to a canary before expanding. Each target uses its own atomic keyed batch. An error stops the run. Earlier commits remain. Repeat the same input to resume. Forked databases inherit receipts, so a migration present in the copy can return success without executing again. Reserve the `fleet:` key prefix and `blobgres_internal` schema. Diff compares relations, columns, defaults, views, indexes and constraints. Review the application's migrations for functions, roles and other objects outside that comparison.

Managed creates and forks accept `--request-id`. Repeat the exact name, source and options after an interruption. `list` shows IDs, errors and request IDs. A failed operation reserves its name and quota until retried or expired. Expired names stop accepting access immediately. The sweeper retries removal after active sessions finish and dependent branches release their pins. Use `detach CHILD --confirm CHILD_ID` to copy inherited data and begin a new base on that child. This replaces the child's earlier version history. Use `expire NAME --confirm ID` only to retire a database you intend to delete. Both take the current physical ID from `inspect`.

## GitHub Actions

Run this step in a trusted job with Bun, jq and an authenticated checkout of this repository. Use a sanitized template. Keep the action and job configuration on a trusted revision. Never expose the management token to untrusted PR code. The example assumes the checkout is Blobgres itself. For a different repository, check out a trusted revision of Blobgres under a separate directory and adjust the local action path.

```yaml
- uses: ./.github/actions/preview
  with:
    url: ${{ vars.BLOBGRES_URL }}
    token: ${{ secrets.BLOBGRES_MANAGEMENT_TOKEN }}
    template: orders-clean
    ttl: 1h
- run: bun test
```

The action creates a preview per run, attempt and job, checks SQL readiness with its grant and exports a masked `DATABASE_URL` for the remaining steps. The proxy uses a random loopback port. Give matrix jobs unique `name` inputs. The action checks the template ID at creation and the database ID before issuing the grant. A custom name still in use by another run returns a conflict. A subsequent run can reuse it once the old preview is retired. For manual automation, pass `--source-id ID` to `preview` and `--database-id ID` to `grant` to check the same identities. The lease cleans up canceled jobs. Pick a longer TTL before running if you want to inspect a failure.

## Capacity and metrics

| Setting | Default | Scope |
|---|---:|---|
| BLOBGRES_MAX_DATABASES | 100 | All entries including retained copies and pending cleanup |
| BLOBGRES_MAX_CONCURRENT | 8 | Active database operations, open pgwire sessions and open streams |
| BLOBGRES_MAX_PER_DATABASE | 4 | Same, per physical ID |
| BLOBGRES_MAX_BODY_BYTES | 1048576 | HTTP body or WebSocket message |
| BLOBGRES_MAX_OPEN | 6 embedded | Resident Bun host slots, including cold storage handles |

Use `BLOBGRES_MAX_RSS_MB` on a Bun host to reject new slots when RSS plus `BLOBGRES_BOOT_RESERVE_MB` (128 per cold slot) exceeds a chosen threshold. It first tries idle eviction. The estimate does not cap subsequent query allocations. Use process limits for containment. The gateway returns 429 on concurrency limits. Host admission reports SQLSTATE 53300. Apply backoff to avoid repeatedly waking the fleet.

`list` reads cached inventory without opening databases. Inspecting a database can open storage. Database size is the most recent sampled Postgres size. Stored bytes measure local chunk storage. The dashboard's counts, errors and average latency measure gateway HTTP SQL calls, excluding internal checks, direct host traffic and pgwire. The events endpoint shows the latest 100 entries. Retain an independent operations log if needed.
