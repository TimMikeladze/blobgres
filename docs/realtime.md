# LISTEN/NOTIFY and live queries

Each tenant has one PGlite session, shared by HTTP requests and pgwire connections. Postgres delivers a notification to the session that listened, so on its own the `A` message lands in whichever reply happens to run next. The engine takes notifications over and routes them to the subscribers that asked for each channel.

## LISTEN/NOTIFY

- The engine keeps one set of subscribers per tenant. A subscriber is a pgwire connection or an HTTP stream (`POST /v1/tenants/:id/listen`), and each has a set of channels. The PGlite session listens to the union of those sets.
- PGlite calls `onNotification` from `execProtocolRaw` and `query` (but not `execProtocolRawSync`). The engine registers that hook at every boot, then re-issues `LISTEN` for the union, because a restart (eviction, idle close) drops the session's listens.
- Notifications are buffered while an operation runs and delivered after its commit is durable (the journal append). If that fails, they are dropped. The sender pid is the pgwire connection's BackendKeyData pid, or 0 for HTTP.
- pgwire: `A` messages are stripped from cycle replies, and the engine pushes them to each listening connection. A connection holds them while a cycle is in flight or while it is inside a transaction (Postgres does the same), and sends them after its next ReadyForQuery `I`. The queue holds at most 10,000; anything past that is dropped with a warning.
- Tracking a connection's channels: the `LISTEN`/`UNLISTEN` statements in each cycle (simple Query and Parse) are parsed and held as pending until the session is idle again. They are applied if the transaction committed (no ErrorResponse since it began, and the last tag isn't `ROLLBACK`), otherwise dropped. Afterwards the session is reconciled to the union using `pg_listening_channels()`, so one connection's `UNLISTEN *` doesn't cut off another.
- HTTP `query`/`exec`/`transaction` refuse `LISTEN`/`UNLISTEN`, which would change the shared session's listens behind the engine. `NOTIFY` and `pg_notify()` work on every path.
- Channel names: nonempty, at most 63 bytes, no NUL. Up to 100 channels per HTTP stream.

## Live queries

- `POST /v1/tenants/:id/live { sql, params?, rowMode? }` runs the query and streams its result. It runs it again after commits that wrote, and sends the result only when it changed (SHA-256 of the rows JSON).
- "Wrote" means local storage flushed something during an HTTP request or a pgwire cycle. Live reruns don't count as writes, so they can't trigger each other.
- Reruns are debounced (`BLOBGRES_LIVE_DEBOUNCE_MS`, default 50) and serialized: a commit during a rerun round schedules exactly one more round. Each rerun is a `READ ONLY` transaction under the session lock, so it can't change data and waits its turn behind pgwire transactions.
- There is no per-table dependency tracking. Every live query reruns after every write, which costs CPU on write-heavy tenants. `BLOBGRES_LIVE_MAX` (default 100) caps live queries per tenant.
- While an exclusive pgwire lease holds the tenant, reruns retry every second.
- A reset from backup counts as a write, so live queries show the restored data right after it.
- A rerun error (the table was dropped, the tenant is fenced) is sent as an `error` event and closes the stream.

## Streams

Both endpoints return `text/event-stream`:

```
event: ready
data: {}

event: notification
data: {"channel":"jobs","payload":"42"}

event: rows
data: {"rows":[...],"fields":[...],"affectedRows":0}

event: error
data: {"message":"..."}
```

- `listen` sends `ready` once the session listens; `live` sends its first `rows` straight away. A `: ping` comment goes out every 10s for proxies that drop quiet connections. Workers only notice a client that went away when they next write, over RPC and fetch alike (measured in local workerd: 25s with a 25s ping, 20s with 10s), so the ping also bounds how long a dead stream lingers in a Durable Object.
- Cancelling the response body unsubscribes.
- Worker: the Durable Object returns the `ReadableStream` over RPC.
- Bun host: a stream counts as an open connection, so the tenant isn't closed while it's idle.
- Router: `text/event-stream` responses are passed through unbuffered and without the 60s request timeout.
- Tenant tokens and management grants can call both. A stream opened with a grant ends when the grant does.

## Client

```ts
const sub = await tenant.listen(["jobs"], (n) => console.log(n.channel, n.payload));
const live = await tenant.live("select * from todos order by id", [], (r) => render(r.rows));
sub.close();
```

Both resolve once the subscription is active (`ready`, or the first `rows`). `onClose(err?)` reports a dropped stream. There's no automatic reconnect.

## Checklist

- [x] Spec
- [x] Engine: notifier, wire tracking, HTTP refusal, live reruns
- [x] pgwire: strip/queue/send `A`, pid
- [x] Streams: SSE helper, worker routes, DO, host, router passthrough
- [x] Client `listen`/`live`
- [x] Tests: `test/realtime.test.ts`, router passthrough in `test/pgwire-transports.test.ts`, Worker in `test/e2e-client.test.ts`
- [x] README, docs/pgwire-kysely.md, Cloudflare check with wrangler dev
