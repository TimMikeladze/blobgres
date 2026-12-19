# Blobgres audit and release plan

December 19, 2026 · [revision 3715715](https://github.com/TimMikeladze/blobgres/tree/3715715779c5fab6c7e3f9dd3a96944e4fe48b55) · self-hosted Postgres on object storage

This is the original audit. For the changes since this revision see the [release checklist](release.md), [recovery guide](recovery.md) and [management guide](management.md).

**Keep PGlite. Hold production rollout for irreplaceable data.** The first release I'd target lets a developer fork a small application database, apply a migration in CI, run tests with their existing Postgres driver and automatically retire the fork. The existing client can create the fork and run migrations today. The service needs to make creation, recovery and cleanup safe to repeat.

The highest risk is silent loss. With two acknowledged writes during a snapshot, one local database had **20,001 rows** and a replacement host recovered **1**. A separate duplicate fork returned the expected conflict but removed the protection keeping the first fork readable. I reproduced both locally. I did not inspect deployed databases.

| Audit work | Result |
|---|---|
| Storage, tenant routing, clients and deployment defaults | Reviewed against the README and tests |
| Build and integration suite | 154 tests passed, 0 failed, no skips with both emulators running |
| Failure and compatibility checks | [11 observations across eight probes](audit-repro.ts), including one documented session limitation |
| Release plan | [Blockers](#release-blockers), [operational gaps](#operational-gaps), [feature sequence](#what-to-build), [measurement plan](#what-to-measure) |

No engine changes in this audit. The priorities, target customers and release criteria below are recommendations.

## What works

- **A database per name.** HTTP SQL, Drizzle, Kysely and the Postgres wire protocol all reach PGlite. Local tests cover parameterized queries, transactions, TLS, WebSockets, migrations, pgvector and tenant separation. Keep [one engine](../src/engine/tenant-engine.ts) behind both runtime adapters.
- **Storage bigger than the heap.** The [filesystem](../src/fs/do-storage-fs.ts) pages compressed 64 KiB chunks through SQLite. Indexed snapshots and [range reads](../src/tiering/fetcher.ts) allow lazy restore. Keep the tests for cold reads, checkpoints, crash recovery and deferred writes.
- **Cheap branch creation.** A fork can refer to existing immutable files and diverge independently. The first query still pays for restore. Keep both timings visible.
- **Deployment choices.** Workers, Bun and Docker are useful development targets. The tests exercise routed hosts and object storage locally. Treat the [AWS MicroVM path](../deploy/aws/README.md) as experimental until provider tests cover recovery, replacement and credentials.

## Release blockers

P0 means an acknowledged operation can disappear, happen twice, partially commit or invalidate a recoverable copy. P1 blocks the indicated operating mode or promise. The IDs match the output of the [local probes](#repeat-the-audit). Each row describes an observed result and a test to keep after the repair.

### Journal and snapshots

| ID | Observed at 3715715 | Repair and acceptance test |
|---|---|---|
| **J1 · P0** | [Snapshot start](../src/replication/replicator.ts#L421) freezes the files, then awaits hashing and a node upload before sampling the journal position. During the upload I inserted two batches of 10,000 IDs. The [background cleanup](../src/engine/tenant-engine.ts#L653) kept segment 4 and removed segment 3. Recovery read 1 of 20,001 rows. | Capture a conservative replay position synchronously with the cut, before any await. Include pending group commits. Trim only a prefix proven covered by the published snapshot. Pause uploads at each boundary, kill the owner, then compare every acknowledged ID and checksum on a fresh host. |
| **J2 · P0** | In [objects mode](../src/journal/journal.ts#L248) the previous writer creates its next numbered object if absent. A successor sealed, wrote and [trimmed](../src/journal/journal.ts#L279) that number. The old writer successfully returned ID 4. A third host saw only 1, 2 and 3. | Keep ownership and the monotonic committed log position in a durable conditional record that survives cleanup. An obsolete generation must fail to publish even after a long pause. Test takeover, trim, lost replies and segment rollover with both journal modes. A preliminary ownership read alone leaves a race. |
| **R1 · P1** | A single failed node-table upload after [beginCut](../src/replication/replicator.ts#L421) left an open cut without a saved shipping job. Two subsequent backups returned `a cut is already open`. | Persist recoverable intent with the cut, or safely abandon an unowned cut and rebuild change tracking. Force failure before each upload, retry on the same process and after restart, restore a second database and compare. |

**J1 control experiment.** In a disposable checkout I moved the journal-position read immediately before `beginCut` and reused that value when saving the shipping job. The original recovered 1 row. With the change, three consecutive runs each recovered 20,001. This isolates the timing error for this case. The change still needs tests with pending group commits and rollovers before adoption. It is absent from the shipping code.

**Exposure.** J1 and J2 reproduced on Bun using the in-memory store with `BLOBGRES_JOURNAL=objects`. The [EC2](../scripts/deploy-aws.sh#L28), [Fargate](../scripts/deploy-aws-fargate.sh#L71) and [Fly](../deploy/fly/fly.toml#L9) defaults select that mode. Cloudflare [turns off the journal](../src/server/tenant-database.ts#L81). R1 is in shared replication code. S3 Express append mode needs separate rollover tests. Switching off journaling on an ephemeral host would remove its durable commit path.

### Branches and recovery

| ID | Observed at 3715715 | Repair and acceptance test |
|---|---|---|
| **B1 · P0** | A [duplicate fork](../src/replication/replicator.ts#L762) replaces the existing child's pin and deletes it on the HEAD conflict. Parent history went from one fork to none. After a new base, opening the original child failed with `restore: missing index`. | Reserve the destination, give each attempt distinct pin ownership and clean up only its own pins. Recover a lost success response by operation ID. Race two creations, repeat after a lost reply, rebase, collect garbage and cold-open the winner. |
| **B2 · P0** | The [pin set](../src/replication/replicator.ts#L750) includes just the selected file table. A child advertised two versions after its parent's rebase. A grandchild forked from the first failed with `restore: missing node table`. | Derive all dependencies from the exact child manifest, including every inherited file table. Test every advertised version after parent compaction, detach and collection. |
| **B3 · P0** | A [latest fork](../src/engine/tenant-engine.ts#L1009) as the first operation on a fresh journal host copied HEAD without replaying the tail. Child had ID 1. Parent had 1 and 2, both acknowledged before the fork. | Route a latest fork through the current owner or recover and checkpoint to the acknowledged boundary. Keep the fast path for explicit historical versions. Test before the first base and after a base with pending log records. |
| **B4 · P1** | [Destroy](../src/engine/tenant-engine.ts#L1063) closed the parent before checking pins. The expected 409 was followed by `500 PGlite is closed` on a parent read. | Serialize lifecycle operations with queries and replication. Refuse before closing, clear cached handles on all exits, then test a read, write and backup immediately after refusal. |

**Existing deployments.** Preserve independent copies of the bucket, journal and local state before repair. Avoid duplicate destination names, destructive maintenance or forced rebases on data you need. Automatic rebases can also reclaim files. A manual GC pause alone is insufficient. Build a read-only checker that compares every retained HEAD with pins, node tables, indexes and packs, reports missing objects and verifies a restore into a separate destination. Do not reconstruct missing data by guessing from the current parent.

### SQL and client behavior

| ID | Observed at 3715715 | Repair and acceptance test |
|---|---|---|
| **T1 · P0** | HTTP A issued `BEGIN`. HTTP B inserted ID 2 and got it back. A rolled back and B's row vanished. Repeated on Bun and local workerd. [The session lock](../src/engine/tenant-engine.ts#L545) ends with the call. | Each HTTP response must leave Postgres idle. Reject open transaction boundaries on stateless routes and roll back or discard the session on every non-idle exit. Preserve complete, supported atomic blocks. Test interleaved SQL over HTTP and pgwire. |
| **T2 · P0** | The [atomic batch](../src/engine/tenant-engine.ts#L792) accepted an insert, `COMMIT` and a division by zero. The API returned 400 and the inserted row survived. | Validate the complete batch before execution with Postgres-aware parsing. Reserve transaction control for the engine. Test aliases, comments, savepoints, errors and a cold-data retry without partially committed rows. |
| **T3 · P0** | The [router](../src/node/router.ts#L268) retried a POST when its successful response was lost. With a simulated transport failure and both routes pointing at the same table, one client insert produced two rows. | Retry only proven pre-execution failures. Return an explicit unknown outcome otherwise. Store a request ID, input digest and result atomically with supported mutations. A duplicate must return the original outcome, a changed payload must conflict. Test response loss after commit and after takeover. |
| **S1 · P1** | Two pgwire connections to **one tenant** shared `application_name` and a temporary table. [Shared settings are documented](../README.md#L254). This is a limit of the current session model. No cross-tenant read was observed. | Document a compatibility mode for trusted clients. Isolate session state or explicitly prohibit unsupported session features. Test temp tables, search paths, roles, prepared names, advisory locks and disconnects before claiming independent sessions. |

Promote the probes into [journal](../test/journal.test.ts), [fork](../test/fork.test.ts), [client](../test/e2e-client.test.ts), [router](../test/aws-local.test.ts) and [pgwire](../test/pgwire.test.ts) regression tests. Keep failure injection deterministic. Compare acknowledged operations against an independent record of client results after every recovery.

## Operational gaps

These findings come from code and configuration review. They need tests beyond the reproductions above.

### Backup safety and availability

| Gap | Next change | Acceptance check |
|---|---|---|
| A time interval appears as a hard loss bound in the [README](../README.md#L565). The [alarm](../src/engine/tenant-engine.ts#L631) retries after outages. A base also shortens history. | Publish per-runtime durability semantics. Show last confirmed remote version and age, oldest restorable version, oldest unshipped write, backlog and reason for a stalled backup. | Disable the bucket during writes. Warn while lag grows. After recovery, verify the newest promised version and restore the oldest promised version. |
| [Local SQLite](../src/node/sqlite-storage.ts#L7) uses WAL with `synchronous=NORMAL`. With no journal, a system crash or power loss can roll back recent commits. [SQLite documents the distinction](https://www.sqlite.org/pragma.html#pragma_synchronous). | Offer a durable disk profile with FULL sync and document latency. Distinguish process exit, disk loss and power loss. | Rehearse recovery at each boundary on disposable storage. A process kill alone cannot establish power-loss durability. |
| [Idle close](../src/node/host.ts#L138) consumes newly scheduled timers, including the five-second replication backoff. [pgwire](../src/server/pgwire.ts#L261) clears the idle timeout before locally rejecting COPY. | Keep retry deadlines, bound work per idle sweep and rearm transaction timeouts after every cycle. | A bucket outage leaves other tenants responsive. A rejected operation in an idle transaction releases the session by its deadline. |
| [AWS multi-delete](../src/aws/s3-express-store.ts#L84) discards the response. [S3 can return per-key errors on success](https://docs.aws.amazon.com/AmazonS3/latest/API/API_DeleteObjects.html). [Destroy](../src/engine/tenant-engine.ts#L1059) spans several non-atomic deletes. | Introduce a durable deletion state, retry failed keys and block reopening under the old identity. Preserve audit metadata separately. | A mixed success response and a process exit halfway through removal both resume safely. Verify emptiness before reporting completion. |
| A saved snapshot depends on multiple objects. The [pack reader](../src/replication/pack.ts) and lazy range path need end-to-end integrity checks. | Version the manifest and verify per-range or per-chunk checksums on read. Add an offline inventory and scheduled restore drill. | Inject one missing, truncated or modified object per file class. Identify the affected branch and version without serving an apparently valid empty database. |

### Tenant boundaries and capacity

- **Identity.** [Tenant tokens](../src/server/worker.ts#L35) derive from a global secret and a name. They grant SQL access and have no independent expiry or revocation. Reusing a name can restore access for a previous holder. Introduce immutable database IDs, an incarnation on recreation, expiring grants, separate lifecycle permissions and revocation on HTTP and pgwire. Test name reuse, rotation, active sessions and branch credentials. Treat unrestricted SQL as trusted until enforced roles exist.
- **Admission.** [The host](../src/node/host.ts#L170) splits a budget after opening slots. Existing shared buffers persist and the [cache floor](../src/engine/tenant-engine.ts#L607) is 16 MiB before a configured cap. Measure process RSS and reserve boot memory before opening tenants. Queue with a deadline, evict only safe idle slots and reject excess work with an explicit retry policy. Test a cold burst while one tenant is writing.
- **Request bounds.** [HTTP](../src/server/worker.ts#L115) materializes bodies and results. [pgwire](../src/server/pgwire.ts#L21) permits a 1 GiB ready-state message, above a [Worker isolate's memory limit](https://developers.cloudflare.com/workers/platform/limits/). Set runtime-specific byte, row, connection, queue and execution limits. Carry cancellation through to execution where supported. Return a distinct unknown write outcome on timeout. Test a slow reader and a large result alongside a small lookup.
- **Operations.** `/healthz` answers without storage. [Tenant status](../src/engine/tenant-engine.ts#L904) already exposes useful counters, but collecting it can initialize storage. Add a passive fleet inventory, readiness checks, request IDs, latency histograms, lag and fence alerts, and a lifecycle audit log. An inventory scan must leave idle databases asleep. Keep tenant IDs in access-controlled logs and out of unbounded metric labels.
- **Blast radius.** The single Bun host shares a process, memory and event loop. A separate database per tenant alone does not prove isolation for arbitrary customer or agent SQL. Start with trusted CI. Require resource containment, sanitized fork inputs, restricted networking and a tested termination path before hosting untrusted jobs.

### Developer experience and release engineering

| Today | Refinement |
|---|---|
| [The package](../package.json) is private, the README describes a published client, and Git tracks the client build. No repository license file or GitHub Actions workflow was present. | Document the supported install path with an exact revision. Smoke-test packed client imports in Node and Bun. Decide distribution and licensing before any public release. Pin deployment images and record the engine, template and storage format versions. |
| The clean checkout requires generated WASM before type-checking. Integration tests can quietly skip when endpoints are absent. | Add a single verification command and CI that starts isolated endpoints, verifies test counts, builds the client and Worker, and checks the generated site. Run longer model, compatibility and fault tests separately. |
| [HTTP adapters](../src/client/kysely.ts) lack interactive transactions and streaming. Default `COPY FROM STDIN` imports are unsupported. Local psql succeeded. pg_dump 18.6 refused Postgres 19.0, as [documented by PostgreSQL](https://www.postgresql.org/docs/current/app-pgdump.html). | Publish a driver and tool matrix by transport. Test matching-version pg_dump, a supported restore path such as batched INSERTs, schema migration rollback, timestamps, bytea, large integers and extension data on a fresh tenant. A working SELECT does not establish migration compatibility. |
| The [README](../README.md#L21) gives an older fixed cache description. [The site](../site/build.ts#L81) summarizes backups in seconds while journaled deployments snapshot every five minutes. [The landing brief](landing-page.md) still says Bun-only pgwire. | Generate runtime-specific defaults and prerequisites from one source. Show local commit, journal confirmation and last successful remote snapshot separately. Explain the WebSocket proxy, shared settings and active-connection costs in the quickstart. |
| Storage formats, patched WASM and extensions must survive upgrades. The [build](../build/build-wasm.mjs) patches memory and precompiles modules, while [configuration](../src/config.ts) assumes PostgreSQL pages cannot tear. | Retain fixtures per released format. Check cold boot, rollback to a compatible binary, journal replay, extension versions and branching across upgrades. Refuse incompatible PostgreSQL major versions before touching existing data. |

## What to build

Use the following order. The first two milestones unblock the rest.

1. **Make every recovered write explainable.** Fix J1, J2, R1, T1, T2 and T3. Start with the J1 regression in `test/journal.test.ts`. Add a small state-machine test that interleaves acknowledgements, cuts, object failures, ownership changes, cleanup and restarts. Compare durable results with an external receipt list. Require no missing or duplicate acknowledged mutations. Preserve explicitly unknown outcomes for reconciliation.
2. **Make the whole branch lifecycle repeatable.** Fix B1–B4. Add operation IDs, an authoritative database catalog, stable identities, retained named snapshots and a read-only integrity checker. Inventory should report parent, children, version, creation time, expiry, own bytes, bytes held for descendants and last verified restore. Retrying a timed-out fork must reopen the same child. An interrupted deletion must resume without reviving an old tenant.
3. **Ship one complete preview workflow.** Start with a sanitized template. A CLI and CI action create a branch per pull request, issue short-lived access, wait for a successful SQL readiness query and print a connection URL. Run the project's migrations and tests. Close or expire the branch using a lease with a fallback sweeper. Preserve a failed preview on explicit request. Verify two concurrent builds, canceled jobs, abandoned branches, credential expiry and zero leaked pins. Keep schema promotion in the application's migration tool.
4. **Operate many mostly idle databases.** Add quotas and admission control, usage attribution, a read-only dashboard over the catalog, backup alerts and restore-to-new-database by timestamp. Resolve a timestamp to an available version and display its actual age. Return an explicit gap outside retention. Support batched migrations with canaries, checkpoints, pause and resume. Gate rollout on measured resource limits and a practiced recovery runbook.
5. **Expand compatibility and integrations.** Resolve S1 for clients that require session independence. Add bulk import and portable export, statement cancellation, schema diff and a documented upgrade path. Evaluate an optional Dux feed from an application outbox with stable event IDs, replay and deduplication. Prove logical replication compatibility separately before promising CDC.

**Defer** a second SQL engine, arbitrary data connectors, cross-tenant analytics and automatic query routing. Dux already covers analytical storage and source integrations. The earlier DuckDB test measured a grouped scan against a local Parquet copy. It supplies no evidence about the cost of transactional writes, safe recovery or the first usable query on a branch.

### First feature after the repairs

Make a preview database usable in one CI job. A proposed CLI could expose the following operations. These commands are a design sketch.

```sh
blobgres branch create pr-142 --from sanitized-main --expires-in 24h --request-id build-142
blobgres branch wait pr-142 --sql "select 1"
blobgres branch inspect pr-142
blobgres branch expire pr-142
```

The create result should include a stable branch ID and the exact source version. Repeating the same request returns that branch even if the parent advanced. Supply a driver URL through a masked CI output or a local proxy, never ordinary logs. Inspect should show whether the database is ready, when access expires, which files it retains and the last restore check. Expiration revokes access before asynchronous cleanup. A cleanup failure remains visible and retryable.

This workflow exercises the same operations needed for a database per customer or agent. Test it with private datasets only after a sanitization policy is in place. A writable copy contains the source data.

## What to measure

The following local workerd sample used sequential requests on loopback, a disposable R2 binding, a single-row parent and the current generated template. Each median uses the nearest ranked observation. The first query on the copy dominated perceived wait time.

| Operation | Samples | Median | Slowest |
|---|---:|---:|---:|
| First SELECT 1 on a new name | 10 | 201 ms | 291 ms |
| Warm SELECT 1 | 40 | 3 ms | 76 ms |
| Fork from the current parent | 10 | 18 ms | 87 ms |
| First SELECT on a fresh fork | 10 | 584 ms | 725 ms |

These numbers include local HTTP. They exclude the public network, cloud resource enforcement and production object storage. [Existing cloud measurements](workloads.md) are more relevant for deployment choices. The medium Cloudflare runs sustained about 50 requests/s with server p95 of 812 and 1,772 ms. The 100 ms target is still open. The Fly medium run was incomplete. Measure queue wait, cold reads and journal latency separately before changing the query engine.

| Proposed experiment | Decision it supports |
|---|---|
| Repeat a branch from 1 MiB, 100 MiB and 1 GiB parents with short and long delta chains. Time create through first indexed query, count object requests and bytes. | Decide whether to prefetch startup files, flatten metadata or warm templates. Report fork response and time to usable SQL separately. |
| Create 100, then 1,000, then 10,000 dormant databases on isolated infrastructure. Wake 1%, 10% and a bounded burst. Record RSS, billable storage, cold p50/p95/p99, queue time and failures by host size. | Establish a supported density and a hard cap before extrapolating to larger fleets. Stop a run at its resource budget. |
| Send the [existing workload](../bench/workload.ts) alongside a scan, bulk import and snapshot. Record unrelated tenant p95 and failed writes against a quiet control. | Choose process isolation, queue limits and memory reservations per deployment. Revisit larger hardware only after identifying the bottleneck. |
| Run an outage and restore drill for every supported store. Lose one local disk, delay HEAD, drop replies and interrupt cleanup. Track missing acknowledgements, recoverable time range and time to successful use. | Publish recovery objectives by failure type only after observed results support them. |
| Reconcile [the cost model](../bench/cost-model.ts) with measured usage per idle database-month, active hour, 1,000 commits and branch-day including pinned bytes and retained versions. | Decide defaults for idle close, checkpoint interval and branch TTL. Separate shared-host costs from tenant costs and treat [redesign estimates](../COSTS.md) as hypotheses. |

## Repeat the audit

From the repository root with dependencies installed, run the isolated observations with Bun. No cloud account, running service or existing database is used. The pgwire check opens an ephemeral loopback port.

```sh
bun docs/audit-repro.ts
bun docs/audit-repro.ts snapshot
```

Each `OBS` line records the result at the checked-out revision. The script reports behavior, so a zero exit means the probes ran. The tables above define correctness. Each probe runs in a separate process with disposable in-memory storage. The journal probes invoke a background tick directly. The router probe simulates a lost reply. The helper accesses a private host slot and needs updating if the host layout changes.

For the integration suite I used Bun 1.4.5, local Wrangler 4.172.1 with a fresh persistence directory and the test token, and Moto on a separate loopback port. The following commands assume those ports are free. Start the two servers in separate terminals.

```sh
bun run build:wasm
bun run typecheck
bun run build:client
bun run build:site

# Terminal 1
moto_server -H 127.0.0.1 -p 51493

# Terminal 2
(cd example && ../node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 51947 --inspector-port 51948 --persist-to "$(mktemp -d)" --var BLOBGRES_TOKEN:dev-token)

# Terminal 3
BLOBGRES_URL=http://127.0.0.1:51947 S3_TEST_ENDPOINT=http://127.0.0.1:51493 bun test
```

At the audited revision the suite ran 154 tests in 21 files with 117,193 expectations. A clean Git archive using the installed dependencies failed type-checking before the WASM build with TS2307 for the generated imports. Building WASM first resolved it. The client and site builds, shell syntax checks and Worker dry run passed. The dry run reported 9,524 KiB gzipped. The checked-in client output matched a separate client build.

This was a repository review and local verification. It did not deploy infrastructure, inspect production data, test real provider failure behavior, certify an isolation boundary, remeasure cloud prices or validate a PostgreSQL 19 dump/restore round trip.
