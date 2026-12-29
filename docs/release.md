# Blobgres release checklist

Build against the December audit. Keep Postgres per database. Ship a management service alongside the existing HTTP service, compatible with both Workers and Bun upstreams. It owns an on-disk SQLite inventory, runs on Bun, and keeps the upstream administrator secret server-side. Use a separate management token. Give projects scoped and revocable HTTP access through the service. Keep direct Postgres credentials for trusted operators.

- [x] P0. Protect the snapshot replay boundary and journal ownership, retry failed replication, preserve every branch dependency and fix latest forks and refused deletion. Cover J1–J2, R1 and B1–B4.
- [x] P0. Enforce stateless HTTP transaction boundaries, durable keyed batches, safe router errors, pgwire timeout handling and automated regression checks. Cover T1–T3 and document S1.
- [x] P1. Track databases, grants, quotas, branch leases, retained restore points, verification and safe restore into a new name.
- [x] P2. Add a CI preview action, disposable workspaces, templates, schema comparison and repeatable fleet migrations.
- [x] P3. Provide a CLI and local management dashboard, with setup instructions and end-to-end checks.

Verify on disposable tenants with actual PGlite, local emulators and browser checks. Keep live deployments, existing database removal and publishing out of this work.

## Verification and rollout

Run `bun run verify` with Docker running. [CI](ci.md) checks the client build, local Worker with R2, RustFS, the PGlite host, recovery and management integration tests. Run `bun docs/audit-repro.ts` for the original probes. The recovered row count for J1 was 20,001 of 20,001. J2 refused the stale writer. B1–B4 and R1 preserved readable databases. T1 and T2 rejected transaction control before execution. T3 sent one write and reported an unknown outcome.

S1 remains observable in shared compatibility mode for temporary tables, SQL `PREPARE` and advisory locks. Settings are kept per connection. [Exclusive mode](sql-safety.md) reserves one connection per database and clears state between sessions. Enable it explicitly on existing hosts if your driver can use a single connection.

The [management guide](management.md) covers recovery, project credentials and the preview action. Local checks included restoring orders into a new name from the console and connecting to two concurrent previews through psql. The previews disappeared after their leases.

Before rolling out, follow the [journal upgrade procedure](recovery.md) and test failover and recovery on the intended provider. S3 Express append semantics use an in-memory test double. Cloud service limits, power loss, hostile workloads and fleet capacity require separate validation. The checklist covers this release's scope. The [original audit](audit.md) also proposes longer-term experiments and integrations.
