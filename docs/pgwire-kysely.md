# pgwire and Kysely

Two more ways to reach a database, then list Drizzle, Kysely and pgwire on the landing page.

## Kysely (`blobgres/client/kysely`)

A Kysely dialect over the HTTP client: Kysely's Postgres adapter, query compiler and introspector, with a driver that sends each compiled query through `tenant.query`. Works anywhere the HTTP client works, Cloudflare included.

Same limit as Drizzle's `pg-proxy`: no interactive transactions over HTTP. `db.transaction()` and streaming throw and point at `tenant.transaction([...])`. For interactive transactions on a Bun host, use Kysely's own `PostgresDialect` over pgwire.

## pgwire on the Bun host

`BLOBGRES_PGWIRE_PORT` starts a Postgres wire-protocol listener next to the HTTP API (off when unset). The startup `database` parameter names the database; the password is `BLOBGRES_TOKEN` or a tenant token for that database. Cleartext password auth, no TLS: keep the port on a private network.

Not available on Cloudflare: Workers and Durable Objects can't accept inbound TCP. Not through the router either (HTTP only), so not on MicroVMs.

How a connection runs:

- The listener handles startup, SSL refusal and auth itself, then forwards protocol messages to the database's PGlite with `execProtocolRaw`, one cycle at a time (messages up to a Sync, a simple Query, or a Flush).
- Each database has one Postgres session. An engine lock serializes every HTTP request and wire cycle. While a wire client has a transaction open (ReadyForQuery status `T` or `E`) it keeps the lock, so HTTP requests and other connections wait. An idle open transaction is rolled back and the connection closed after `BLOBGRES_PGWIRE_IDLE_TX_MS` (default 30000).
- After each cycle the engine flushes and waits for the journal append, as HTTP requests do, before the reply goes out.
- Cold data: a cycle that faulted on chunks only in object storage fetches them. It is replayed only when it started and ended outside a transaction and holds one statement (a replayable simple Query, or one Execute). Otherwise the client gets the error.
- Named prepared statements a connection creates are deallocated when it closes. Names are shared across connections to the same database (one session), so two connections preparing the same name collide.
- Eviction and idle close skip a database while a wire transaction is open or a connection is attached.

## Checklist

- [x] Kysely dialect, export, test, README
- [x] Engine lock and wire cycles
- [x] Host listener, env, docker-compose port, test with `pg` and psql
- [ ] Landing page: Connect strip item and a Connect section with HTTP, Drizzle, Kysely, pgwire
- [ ] PRODUCT.md positioning
