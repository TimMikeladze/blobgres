# Running blobgres on Fly.io

```bash
bun run deploy:fly                                   # app, volume, Tigris bucket, token; prints BLOBGRES_URL
BLOBGRES_FLY_REGION=fra BLOBGRES_FLY_MEMORY=2048 bun run deploy:fly
BLOBGRES_TOKEN=... bun run deploy:fly                  # set or rotate the token
```

`scripts/deploy-fly.sh` creates, if missing: the app (`blobgres-<random>`, kept in `deploy/fly/.app`), a
1GB volume `blobgres_data` (`BLOBGRES_FLY_VOLUME_GB`), a Tigris bucket named after the app (`fly storage
create`, which sets `AWS_ENDPOINT_URL_S3` and the `AWS_*` keys as secrets), and the `BLOBGRES_TOKEN`
secret, printed once. Then it deploys `deploy/fly/Dockerfile` with `deploy/fly/fly.toml` to one Machine
in `iad` (`BLOBGRES_FLY_REGION`, `BLOBGRES_FLY_ORG`, default `personal`). Re-running it deploys the current
code. The endpoint is `https://<app>.fly.dev` on Fly's shared IPv4, which is free.

The Machine suspends when Fly's proxy sees no traffic and resumes on the next request with memory
intact, so Bun and Postgres's code are already loaded. Tenants idle for 60 s were closed before that
and reopen from the volume. If Fly can't resume it, the Machine cold-starts: SQLite files are on
the volume and every commit is in the Tigris journal (`BLOBGRES_JOURNAL=objects`), so nothing is lost
either way. Snapshots ship every 5 minutes.

## Postgres wire protocol

`fly.toml` exposes 5432 as a raw TCP service and the host terminates TLS itself. On first deploy the
script makes a self-signed certificate for `<app>.fly.dev`, stores it as the `BLOBGRES_PGWIRE_TLS_*`
secrets, and saves the certificate to `deploy/fly/pgwire-cert.pem` (gitignored):

```bash
psql "postgres://app:$BLOBGRES_TOKEN@<app>.fly.dev:5432/acme?sslmode=verify-full&sslrootcert=deploy/fly/pgwire-cert.pem"
```

Fly's shared IPv4 only carries HTTP, so raw TCP needs the app's IPv6 address (free) or a dedicated IPv4
(`BLOBGRES_FLY_IPV4=1`, $2/month). Without either, tunnel over the HTTPS endpoint:
`bun src/node/main.ts pgwire-proxy https://<app>.fly.dev`, then connect to `127.0.0.1:55432`. Fly's
`pg_tls` handler isn't used: a report on Fly's forum says it fails the handshake with libpq 17+ (I
haven't reproduced it). Verified on Fly in Dec 2026 with psql 18 over a dedicated IPv4: `verify-full`
against the saved certificate, a transaction, plaintext and wrong-password logins refused, and the same
database through `pgwire-proxy` with a 20MB result. A pool holding connections open keeps the
Machine from suspending.

## Cost

From Fly's pricing page (Dec 2026), `iad`:

| | Monthly |
|---|---|
| shared-cpu-1x, 1GB (default), if it ran all month | $6.70 |
| Same, suspended (rootfs only, $0.15/GB) | about $0.10 |
| 1GB volume | $0.15 |
| Shared IPv4, IPv6, `fly.dev` certificate | $0 |
| Dedicated IPv4 for pgwire (`BLOBGRES_FLY_IPV4=1`) | $2 |
| Egress to the internet | $0.02/GB |

You pay for the Machine only while it runs, so an app used a few hours a day costs well under $1 plus
Tigris (storage and requests at Tigris's list price, on the Fly invoice). Fly's Free plan includes $5 of
usage a month once a card is on the account.

## Limits

- One Machine. Tenants are single-writer; don't `fly scale count` past 1.
- 1GB is the smallest size that works. On a Fly Machine the host used 635MB with one tenant open, and
  each further tenant adds about 130MB, so 1GB fits about 3 tenants active at once. With 512MB the
  first tenant's boot runs the Machine out of memory and the host stops answering. A tenant is closed
  after 60 s without requests (`BLOBGRES_TENANT_IDLE_MS`); one with changes not yet in a snapshot
  ships them first. Use `BLOBGRES_FLY_MEMORY=2048` for about 10.
- `deploy:fly` sets `BLOBGRES_MEMORY_MB` to 60% of the Machine (614 on 1GB), shared by the tenants
  open at once, for `shared_buffers` and chunk caches. With it, the hobby workload in
  `docs/workloads.md` went from 53 to 231 req/s.
- shared-cpu Machines run at a fraction of a core once their burst balance is spent: a long bulk load
  (20k vector inserts) measured 95% steal. Use a performance Machine for sustained load.
- The first request after a cold start waits for the Machine, Bun and the tenant's Postgres to boot.
  A resume from suspend skips most of that.
- Tigris buckets are global; reads from another region can briefly be stale. The host only talks to
  the bucket from its own region, where conditional writes are consistent.
