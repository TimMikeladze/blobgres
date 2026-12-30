# blobgres

**Serverless Postgres on object storage.**

One call creates a database. blobgres saves it to S3, R2 or Tigris, so you can fork or restore any version.

[Get started](#run-your-first-query) · [Read docs](https://blobgres.vercel.app/guide.html) · [Website](https://blobgres.vercel.app) · [Reference](docs/reference.md)

```ts
const db = client.tenant("acme");
await db.create();
await db.query("select 1");
```

<!-- deployments -->
### Cloudflare

![How a query reaches acme on Cloudflare](docs/diagrams/cloudflare.svg)

1. **Your app asks for acme** — It sends a query over HTTP and names the database it wants.
2. **blobgres finds it** — A Worker checks your token and passes the query to acme.
3. **acme saves, then replies** — Each database is a Durable Object running its own Postgres. It stores the change itself.
4. **The bucket gets a copy** — Seconds later, in the background, the change is backed up to R2 or S3.

<details>
<summary>AWS host</summary>

![How a query reaches acme on AWS host](docs/diagrams/aws.svg)

1. **Your app asks for acme** — It sends a query over HTTP and names the database it wants.
2. **blobgres opens it** — The server checks your token and starts acme if it is asleep.
3. **acme saves, then replies** — Each database is its own Postgres on that server. The change goes to S3 first.
4. **The bucket gets a snapshot** — Snapshots go to S3 in the background, so a restart is quick.

</details>

<details>
<summary>AWS MicroVMs (experimental)</summary>

![How a query reaches acme on AWS MicroVMs](docs/diagrams/microvm.svg)

1. **Your app asks for acme** — It sends a query over HTTP and names the database it wants.
2. **blobgres finds its VM** — The router looks up where acme runs in S3, and starts its VM if needed.
3. **acme saves, then replies** — Each database is a MicroVM running its own Postgres. The change goes to S3 Express first.
4. **The bucket gets a snapshot** — Snapshots go to S3 in the background.

</details>

<details>
<summary>Fly.io</summary>

![How a query reaches acme on Fly.io](docs/diagrams/fly.svg)

1. **Your app asks for acme** — It sends a query over HTTP and names the database it wants.
2. **blobgres opens it** — The server checks your token and starts acme if it is asleep.
3. **acme saves, then replies** — Each database is its own Postgres on that Machine. The change goes to Tigris first.
4. **The bucket gets a snapshot** — Snapshots go to Tigris in the background, so a restart is quick.

</details>
<!-- end deployments -->

| Database | Storage | Vectors | Connect | Runs on |
| --- | --- | --- | --- | --- |
| [Postgres 19 in WASM](https://pglite.dev) | S3 / R2 / Tigris | pgvector 0.8.7 | HTTP / Drizzle / Kysely / pgwire | Cloudflare / AWS / Fly.io |

## Run your first query

Install blobgres from npm and start a local server. You’ll need Node.js 22.13 or later.

```sh
npm install blobgres
npx blobgres dev
```

Your databases stay in a `.blobgres` folder until you [add a bucket](https://blobgres.vercel.app/guide.html#local).

Then create the `acme` database and send it a query. Save this as `query.mjs` in the same directory.

```js
import { createClient } from "blobgres/client";

const client = createClient({ url: "http://localhost:8080", token: "dev-token" });
const db = client.tenant("acme");
await db.create();

const { rows } = await db.query("select 1 as one");
console.log(rows); // [ { one: 1 } ]
```

In a second terminal, run the file.

```sh
node query.mjs
# [ { one: 1 } ]
```

<details>
<summary>Run the same query with curl</summary>

```bash
curl -X POST localhost:8080/v1/tenants/acme/create -H 'authorization: Bearer dev-token'
curl -X POST localhost:8080/v1/tenants/acme/query \
  -H 'authorization: Bearer dev-token' -H 'content-type: application/json' \
  -d '{"sql":"select 1 as one"}'
# {"rows":[{"one":1}],"fields":[{"name":"one","dataTypeID":23}],"affectedRows":0}
```

</details>

## How it works

### Open a database

Create a database once, then name it in each query. A name that doesn’t exist is an error, so a typo can’t make a new one. An idle database boots again in one to two seconds.

### Search vectors

pgvector 0.8.7 is bundled, with HNSW and IVFFlat indexes. Enable it with `await db.exec("create extension if not exists vector")`, then pass a JavaScript array or `Float32Array` to a parameterized query. See [vector search and indexing](docs/reference.md#vectors-pgvector) for a complete example.

### Back up changes

Cloudflare schedules uploads within seconds. Journaled hosts log writes before replying and take snapshots separately.

With a bucket connected, add this to `query.mjs` to save pending changes and list the available backups.

```js
await db.replicate();
const { versions } = await db.history();
console.log(versions);
```

### Test on a copy

A fork points at the original’s backup files instead of copying them, so it takes a few writes at any size. Writes to the fork stay on the fork.

```js
const preview = await db.fork("acme-preview");
await preview.exec("create table drafts (id int primary key)");
```

### Recover data

Fork from an earlier version to get back a deleted row without rolling back newer writes. History reaches back to the last full snapshot.

<details>
<summary>Compare a fresh fork with the fourth saved version</summary>

This example needs at least four versions. Replace `3` with the index you want.

```ts
const main = client.tenant("acme");
const preview = await main.fork("acme-pr-142");              // current state
const { versions } = await main.history();                   // [{ hi, kind, at }, ...]
const before = await main.fork("acme-before-import", { at: versions[3].hi });
```

</details>

## Connect

Every host serves the same JSON API. The TypeScript client runs on Vercel, Workers, Node, Bun and in browsers. Send a batch with `db.transaction([...])` to commit several statements in one request. For interactive transactions, connect with a Postgres driver.

Keep `BLOBGRES_TOKEN` on the server. A browser with a [tenant token or grant](docs/management.md) can run **any SQL** on the database it names.

<details>
<summary>psql and node-postgres</summary>

Once you’ve created `acme`, connect to the local Postgres port.

```bash
psql "postgres://app:dev-token@127.0.0.1:55432/acme"
```

This `pg` example assumes an `orders` table with an integer ID and a text description.

```ts
import pg from "pg";

const pool = new pg.Pool({
  connectionString: "postgres://app:dev-token@127.0.0.1:55432/acme",
});
await pool.query("insert into orders values ($1, $2)", [1, "lamp"]);
```

</details>

<details>
<summary>Drizzle</summary>

Set `BLOBGRES_URL` and `BLOBGRES_TOKEN` on your server. Use your schema and the migrations generated by Drizzle Kit.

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

</details>

<details>
<summary>Kysely</summary>

Use the client from the quickstart and your own `DB` type.

```ts
import { kyselyTenant } from "blobgres/client/kysely";

const db = kyselyTenant<DB>(client.tenant("acme"));
const orders = await db.selectFrom("orders").selectAll().where("total", ">", 50).execute();
```

</details>

## Next steps

[Deploy to AWS](deploy/aws/README.md) · [Deploy to Fly.io](deploy/fly/README.md) · [Start the local console](docs/reference.md#start-the-local-console)

### Deploy to Cloudflare

To deploy to Cloudflare, clone this repository and run these commands from its root with Bun and a Workers Paid account.

```bash
bun install
bun run deploy
```

The script creates the R2 bucket if needed. Save the access token it prints on the first deploy.

## Current limits

Each database handles one write at a time. The first request after an idle period can take one to two seconds. Cloudflare backups can lag behind acknowledged writes. The AWS Lambda MicroVM deployment is experimental and untested on AWS.

[Workload measurements](docs/workloads.md) · [Recovery](docs/recovery.md) · [SQL safety](docs/sql-safety.md) · [Management console](docs/management.md)

**Upgrading a journaled host?** [Stop older writers first](docs/recovery.md#upgrade-journal-hosts). They cannot read the new commit marker.

## License

[MIT](LICENSE). Bundled WebAssembly builds have [their own licenses](THIRD_PARTY_NOTICES.md).
