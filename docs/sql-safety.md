# Retrying a batch

```ts
const result = await db.transaction([
  { sql: "insert into orders(item) values ($1) returning id", params: ["desk"] },
], { idempotencyKey: "order/72926" })
```

Send the same `statements`, `rowMode` and `idempotencyKey` to `POST /v1/tenants/:tenant/transaction` to recover a lost reply. A key is a nonblank string up to 256 characters. Use a distinct key per operation. Reusing a key with different SQL, parameters or row mode returns 409. The digest includes SQL whitespace and the order of fields in JSON parameters. The default row mode is `object`.

Postgres commits the SHA-256 digest and complete JSON result in `blobgres_internal.transactions` with the writes. A rollback leaves the key available. Keep this schema out of application migrations. A fork or restore includes receipts at the chosen version. Anyone with SQL access can read and change them. Keep the results small, as receipts have no automatic expiry. The same backup and journal settings govern writes and receipts.

## Lost responses

A POST with an interrupted response can return `OUTCOME_UNKNOWN` even after a successful commit. Repeat a keyed batch with its original key. For other writes, check what committed before sending them again. The router can try a different host on connection refusal, tenant misrouting or a fenced owner. A gateway error, timeout or dropped reply ends a POST without a second attempt. If another writer takes over while a journal publication reply is missing, the caller can receive `OUTCOME_UNKNOWN` even when the new writer recovered the write. Use the original idempotency key to reconcile it.

## Transaction boundaries

Run one statement with `query`, one implicit transaction or one complete `BEGIN ... COMMIT` or `BEGIN ... ROLLBACK` block with `exec`, or parameterized statements with `transaction`. Use pgwire for interactive transactions. The engine checks all batch items for transaction commands before execution. Postgres parses each item as one statement. Use dollar quoting for procedure bodies containing semicolons and keep `standard_conforming_strings` enabled.

The engine checks the PostgreSQL transaction state before releasing the HTTP session. It rolls back an open or failed transaction and discards the backend if cleanup fails. PostgreSQL sequence increments can survive a rollback. Procedures that commit internally can leave partial changes when called outside an explicit transaction.

## Sharing a tenant

HTTP and pgwire clients for a tenant share one PostgreSQL backend. Use the compatibility mode with trusted clients only. Settings and roles belong to one connection, or to HTTP as a whole: the engine swaps them when a different client takes its turn. Temporary tables, SQL `PREPARE` and session advisory locks are visible to everyone with SQL access and can outlive the connection that made them. Use separate tenants for independent sessions. Within a transaction prefer `SET LOCAL` and transaction-level advisory locks.

The pgwire adapter prefixes driver-created named statements per connection. Use the driver's protocol to close them. Names created with SQL `PREPARE` remain shared. An open pgwire transaction holds the backend until completion, disconnect or idle timeout, including after a refused `COPY FROM STDIN`.

## Reserving a tenant for one connection

Set `BLOBGRES_PGWIRE_SESSION=exclusive` on the host or Worker. Use a pool size of one per tenant. At login, the engine reserves the tenant and starts a fresh backend. Other connections and HTTP requests for that tenant receive a busy error until the connection closes and the engine discards its backend. The reservation lives on one host. A restart loses the session. Reconnect after failover.

The idle limit is `BLOBGRES_PGWIRE_LEASE_IDLE_MS` (default 30000). Inside a transaction the shorter enabled idle limit applies. Use a dedicated tenant for untrusted workloads. Clients with unrestricted SQL can still make persistent changes to the database.
