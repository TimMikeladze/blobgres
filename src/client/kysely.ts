import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type DatabaseIntrospector,
  type Dialect,
  type DialectAdapter,
  type Driver,
  type KyselyConfig,
  type QueryCompiler,
  type QueryResult,
} from "kysely";
import type { TenantClient } from "./index";

const NO_TRANSACTIONS =
  "blobgres over HTTP has no interactive transactions: use tenant.transaction([...]) for an atomic batch, " +
  "or Kysely's PostgresDialect over pgwire on a Bun host";

/**
 * Kysely dialect for one database, over the HTTP client:
 *
 *   const db = new Kysely<DB>({ dialect: new BlobgresDialect(client.tenant("acme")) });
 *
 * db.transaction() and streaming throw (see NO_TRANSACTIONS).
 */
export class BlobgresDialect implements Dialect {
  constructor(private readonly tenant: TenantClient) {}
  createAdapter(): DialectAdapter {
    return new PostgresAdapter();
  }
  createDriver(): Driver {
    return new BlobgresDriver(this.tenant);
  }
  createQueryCompiler(): QueryCompiler {
    return new PostgresQueryCompiler();
  }
  createIntrospector(db: Kysely<any>): DatabaseIntrospector {
    return new PostgresIntrospector(db);
  }
}

class BlobgresDriver implements Driver {
  private readonly connection: BlobgresConnection;
  constructor(tenant: TenantClient) {
    this.connection = new BlobgresConnection(tenant);
  }
  async init() {}
  async acquireConnection() {
    return this.connection;
  }
  async beginTransaction(): Promise<void> {
    throw new Error(NO_TRANSACTIONS);
  }
  async commitTransaction(): Promise<void> {
    throw new Error(NO_TRANSACTIONS);
  }
  async rollbackTransaction(): Promise<void> {
    throw new Error(NO_TRANSACTIONS);
  }
  async releaseConnection() {}
  async destroy() {}
}

class BlobgresConnection implements DatabaseConnection {
  constructor(private readonly tenant: TenantClient) {}
  async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
    const r = await this.tenant.query<R>(query.sql, [...query.parameters]);
    return { rows: r.rows, numAffectedRows: BigInt(r.affectedRows ?? 0) };
  }
  // eslint-disable-next-line require-yield
  async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
    throw new Error("blobgres over HTTP can't stream results; page with limit/offset or a keyset");
  }
}

/** A Kysely instance for one database. */
export function kyselyTenant<DB>(tenant: TenantClient, config: Omit<KyselyConfig, "dialect"> = {}): Kysely<DB> {
  return new Kysely<DB>({ ...config, dialect: new BlobgresDialect(tenant) });
}
