# pgwire and Kysely

Ways to reach a database besides the HTTP API: a Kysely dialect over HTTP, and the Postgres wire protocol (pgwire) on the Bun host, over TCP with TLS or tunnelled through a WebSocket.

## Kysely (`blobgres/client/kysely`)

A Kysely dialect over the HTTP client: Kysely's Postgres adapter, query compiler and introspector, with a driver that sends each compiled query through `tenant.query`. Works anywhere the HTTP client works, Cloudflare included. No interactive transactions over HTTP: `db.transaction()` and streaming throw. Kysely's `Migrator` needs `disableTransactions: true`.

[Exclusive pgwire leases](sql-safety.md) are available for clients that need their own session. Set the pool size to one. Shared mode scopes driver-created named statements by connection, and settings too, but SQL `PREPARE`, temporary tables and advisory locks can be visible to other clients.

## pgwire protocol handling

`PgWireConnection` is transport-neutral: it takes bytes and writes bytes. Transports:

- **TCP** (`BLOBGRES_PGWIRE_PORT`): `node:net`, upgraded to TLS with `node:tls` after an SSLRequest. Bun's `Bun.listen` can't upgrade a server socket.
- **WebSocket** (`GET /v1/tenants/:db/pgwire` on the HTTP port; on Cloudflare the Worker forwards it to the database's Durable Object, which runs `PgWireConnection` from `src/server/pgwire.ts`, the runtime-neutral part): the raw Postgres byte stream in binary frames. The endpoint is already TLS where the HTTP API is (Caddy, ALB, MicroVM endpoint), so an SSLRequest gets `N`.

After startup, auth (cleartext password: `BLOBGRES_TOKEN` or the database's tenant token) and ParameterStatus, cycles (up to a Sync, a simple Query or a Flush) go to the database's PGlite through `execProtocolRaw` under the engine's session lock:

- The lock is held until a reply ends in ReadyForQuery `I`, so nothing runs between a Flush and its Sync or inside a transaction. A connection holding it idle for `BLOBGRES_PGWIRE_IDLE_TX_MS` (30s) is closed.
- Replies wait for the journal append.
- A cycle that failed on cold data fetches it, drops the named statements it prepared, and is replayed when it is one statement outside a transaction.
- When Postgres restarts under a connection (eviction, fencing, crash), the connection's next message gets FATAL 57P01 and it is closed; pools reconnect.
- `LISTEN`/`UNLISTEN` in a cycle are parsed and applied to the connection's channel set when its transaction commits; NotificationResponse messages are stripped from replies and the engine pushes them to the listening connections once each is idle ([realtime.md](realtime.md)).
- `COPY FROM STDIN` makes Postgres wait for COPY data PGlite can't send, which spins the WASM and hangs the whole process, so the engine refuses it on every path (HTTP, Cloudflare, pgwire).

Pre-auth limits: 10KB startup and password messages, 15s to finish startup, bytes pipelined after an SSLRequest are refused. TCP keepalive on.

## TLS

- `BLOBGRES_PGWIRE_TLS_CERT` / `BLOBGRES_PGWIRE_TLS_KEY`: PEM, `base64:` PEM, or a file path. Files are re-read when they change (Caddy renews its 6-day IP certificates); a pair that doesn't load keeps the last good one, and before any loads, TLS is declined. ALPN `postgresql`. Direct TLS (`sslnegotiation=direct`) isn't supported.
- `BLOBGRES_PGWIRE_SSL`: `require` (default) refuses password auth on a plaintext TCP connection; `prefer` allows it; `off` never offers TLS. With no certificate configured, `require` doesn't start the TCP listener (the host logs it and keeps serving HTTP). Docker Compose sets `off` (local only).

## Deploys

| Deploy | pgwire | TLS |
|---|---|---|
| Docker Compose | TCP 55432 on 127.0.0.1 | off |
| EC2 (`deploy:aws`) | TCP 5432 opened in the security group | Caddy's certificate for the domain or IP, copied by a `blobgres-certs` container (Caddy's keys are root-only) |
| Fly.io (`deploy:fly`) | TCP 5432 service with no proxy handler (`pg_tls` is reported on Fly's forum to fail with libpq 17+; not reproduced). Shared IPv4 can't carry raw TCP: IPv6 by default, `BLOBGRES_FLY_IPV4=1` allocates a dedicated IPv4 ($2/month) | self-signed certificate made by the script, stored as base64 Fly secrets, saved to `deploy/fly/pgwire-cert.pem` for `sslrootcert` |
| Fargate (`deploy:aws:fargate`) | WebSocket through the Express Mode ALB (ALB only, no raw TCP) | the ALB's |
| MicroVMs (router) | WebSocket: the router proxies `/v1/tenants/:db/pgwire` to the database's host (MicroVM ingress is HTTPS and WebSockets only) | the router's endpoint |

`bun src/node/main.ts pgwire-proxy <url>` listens on localhost and tunnels each connection over the WebSocket endpoint, for `psql` and drivers that need TCP. Over a WebSocket the server pings every 25s so ALB idle timeouts don't drop quiet connections.

## Checklist

- [x] Kysely dialect, export, test, README
- [x] Engine lock and wire cycles
- [x] Host listener, env, docker-compose port, test with `pg` and psql
- [x] Landing page Connect section
- [x] Review fixes: lock leak on fenced writable, COPY FROM STDIN refused in the engine (it hangs the process over HTTP too), restart under a connection, COPY regex, pre-auth limits
- [x] Transport-neutral connection; TCP with STARTTLS; WebSocket endpoint
- [x] Router WebSocket proxy; pgwire-proxy command
- [x] EC2, Fly, Fargate scripts; local rehearsals and dry runs
- [x] Docs, site, tests
- [x] Live deploy on Fly: TCP 5432 with TLS over a dedicated IPv4, WebSocket via pgwire-proxy. Found and fixed: listener on `::` (Fly's proxy connects over IPv6), IPs allocated by the script, 512MB too small (1GB default)
- [x] Cloudflare: Worker forwards the WebSocket to the Durable Object; e2e test under `wrangler dev` (Blob frames, 1MB outgoing frames, proxy pings)
- [x] Cloudflare live (Dec 2026): psql through pgwire-proxy, transactions, pgvector HNSW, R2 replication and restore. It needed new databases to start from a prebuilt template (src/fs/template.ts): initdb alone exceeded the 128MB isolate limit. Torn down after.
- [ ] Live deploys on EC2, Fargate, MicroVMs (not run)
