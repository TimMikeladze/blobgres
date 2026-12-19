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

`connect` requires `psql`. It opens a temporary loopback TCP proxy and connects via WebSocket. Type `\q` to quit. The embedded host reserves a fresh backend per connection by default. Set a pool size of one per database. [Shared mode and session limits](sql-safety.md) also apply through the gateway.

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

The first command returns the token once. Give a trusted project only that token as `BLOBGRES_GRANT`. It takes priority over the management token in the CLI. Grants allow unrestricted SQL on one writable database via HTTP and pgwire. They cannot administer the project. Only a digest is stored. Grants expire with their database or sooner. Revocation closes sessions, and expiry is checked on messages and once per second. Work already submitted can still commit. Recreating the same name assigns a new ID.

Use the management URL, grant and logical name with `createClient({ url, token }).tenant("trial")` for `query`, `exec` or `transaction`. See [idempotent retries](sql-safety.md). Use a distinct sanitized database for each coding agent. A shared Bun process does not contain hostile SQL, memory growth or resource exhaustion.

## Keep restore points

```sh
bun run blobgres snapshot orders before-change
bun run blobgres policy orders --every 1h --retain 7d
bun run blobgres inspect orders
bun run blobgres verify orders
bun run blobgres restore orders recovered --at yesterday --request-id recovery-1
```

Choose a time covered by your history. `yesterday` means 24 hours before the command. For repeatable recovery use an explicit UTC timestamp such as `2026-12-19T15:00:00Z`, or a version number from `inspect`. The result includes the selected source, version and timestamp. The service uses the most recent available point at or before the request. This can precede the requested time by many hours. A gap before the earliest point returns 409. A snapshot's time records when it became ready. Native history can shrink to one version after a new base. This is snapshot-based restore without replay to an arbitrary transaction time.

Snapshots and templates detach into independent bases. The gateway refuses direct SQL on them. Fork a writable copy to make changes. A policy becomes due immediately. A sweep runs every ten seconds while the service runs. Intervals must be at least one minute and shorter than retention. A stopped service misses scheduled snapshots. Monitor `bun run blobgres events` for failures, including quota errors. `policy orders --off` stops future snapshots. Existing snapshots keep their leases.

`verify` forks a disposable copy, scans stored user tables and populated materialized views, and reports row counts and fingerprints. Compare them with independent expected results. The embedded service also checks the copy's referenced objects. External operators can run the [read-only bucket check](recovery.md#inspect-a-bucket-without-writing). These checks do not prove completeness of application data or test every failure mode.

## Branches and migrations

```sh
bun run blobgres preview pr-142 --from orders-clean --expires-in 1h
printf '%s\n' '["alter table orders add column shipped boolean default false"]' > shipping.json
bun run blobgres migrate shipping --targets pr-142,trial --file shipping.json --dry-run
bun run blobgres migrate shipping --targets pr-142 --file shipping.json
bun run blobgres diff orders pr-142
bun run blobgres migrate shipping --targets pr-142,trial --file shipping.json
```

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

The action creates a preview per run, attempt and job, checks SQL readiness with its grant and exports a masked `DATABASE_URL` for the remaining steps. The proxy uses a random loopback port. Give matrix jobs unique `name` inputs. The lease cleans up canceled jobs. Pick a longer TTL before running if you want to inspect a failure.

## Capacity and metrics

| Setting | Default | Scope |
|---|---:|---|
| BLOBGRES_MAX_DATABASES | 100 | All entries including retained copies and pending cleanup |
| BLOBGRES_MAX_CONCURRENT | 8 | Active database operations and open pgwire sessions |
| BLOBGRES_MAX_PER_DATABASE | 4 | Same, per physical ID |
| BLOBGRES_MAX_BODY_BYTES | 1048576 | HTTP body or WebSocket message |
| BLOBGRES_MAX_OPEN | 6 embedded | Resident Bun host slots, including cold storage handles |

Use `BLOBGRES_MAX_RSS_MB` on a Bun host to reject new slots when RSS plus `BLOBGRES_BOOT_RESERVE_MB` (128 per cold slot) exceeds a chosen threshold. It first tries idle eviction. The estimate does not cap subsequent query allocations. Use process limits for containment. The gateway returns 429 on concurrency limits. Host admission reports SQLSTATE 53300. Apply backoff to avoid repeatedly waking the fleet.

`list` reads cached inventory without opening databases. Inspecting a database can open storage. Database size is the most recent sampled Postgres size. Stored bytes measure local chunk storage. The dashboard's counts, errors and average latency measure gateway HTTP SQL calls, excluding internal checks, direct host traffic and pgwire. The events endpoint shows the latest 100 entries. Retain an independent operations log if needed.
