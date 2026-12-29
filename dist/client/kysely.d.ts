import { Kysely, type DatabaseIntrospector, type Dialect, type DialectAdapter, type Driver, type KyselyConfig, type QueryCompiler } from "kysely";
import type { TenantClient } from "./index.js";
/**
 * Kysely dialect for one database, over the HTTP client:
 *
 *   const db = new Kysely<DB>({ dialect: new BlobgresDialect(client.tenant("acme")) });
 *
 * db.transaction() and streaming throw (see NO_TRANSACTIONS).
 */
export declare class BlobgresDialect implements Dialect {
    private readonly tenant;
    constructor(tenant: TenantClient);
    createAdapter(): DialectAdapter;
    createDriver(): Driver;
    createQueryCompiler(): QueryCompiler;
    createIntrospector(db: Kysely<any>): DatabaseIntrospector;
}
/** A Kysely instance for one database. */
export declare function kyselyTenant<DB>(tenant: TenantClient, config?: Omit<KyselyConfig, "dialect">): Kysely<DB>;
