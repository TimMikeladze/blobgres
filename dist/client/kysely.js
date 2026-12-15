import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, } from "kysely";
const NO_TRANSACTIONS = "blobgres over HTTP has no interactive transactions: use tenant.transaction([...]) for an atomic batch, " +
    "or Kysely's PostgresDialect over pgwire on a Bun host";
/**
 * Kysely dialect for one database, over the HTTP client:
 *
 *   const db = new Kysely<DB>({ dialect: new BlobgresDialect(client.tenant("acme")) });
 *
 * db.transaction() and streaming throw (see NO_TRANSACTIONS).
 */
export class BlobgresDialect {
    tenant;
    constructor(tenant) {
        this.tenant = tenant;
    }
    createAdapter() {
        return new PostgresAdapter();
    }
    createDriver() {
        return new BlobgresDriver(this.tenant);
    }
    createQueryCompiler() {
        return new PostgresQueryCompiler();
    }
    createIntrospector(db) {
        return new PostgresIntrospector(db);
    }
}
class BlobgresDriver {
    connection;
    constructor(tenant) {
        this.connection = new BlobgresConnection(tenant);
    }
    async init() { }
    async acquireConnection() {
        return this.connection;
    }
    async beginTransaction() {
        throw new Error(NO_TRANSACTIONS);
    }
    async commitTransaction() {
        throw new Error(NO_TRANSACTIONS);
    }
    async rollbackTransaction() {
        throw new Error(NO_TRANSACTIONS);
    }
    async releaseConnection() { }
    async destroy() { }
}
class BlobgresConnection {
    tenant;
    constructor(tenant) {
        this.tenant = tenant;
    }
    async executeQuery(query) {
        const r = await this.tenant.query(query.sql, [...query.parameters]);
        return { rows: r.rows, numAffectedRows: BigInt(r.affectedRows ?? 0) };
    }
    // eslint-disable-next-line require-yield
    async *streamQuery() {
        throw new Error("blobgres over HTTP can't stream results; page with limit/offset or a keyset");
    }
}
/** A Kysely instance for one database. */
export function kyselyTenant(tenant, config = {}) {
    return new Kysely({ ...config, dialect: new BlobgresDialect(tenant) });
}
