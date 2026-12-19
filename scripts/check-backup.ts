import { storesFromEnv, type HostEnv } from "../src/node/host";
import { prefixFor, TENANT_RE } from "../src/engine/tenant-engine";
import { checkBackup } from "../src/replication/integrity";

const tenant = process.argv[2];
const env = process.env as HostEnv;
const { store } = storesFromEnv(env);
if (!store || !tenant || !TENANT_RE.test(tenant)) throw new Error("Set S3_BUCKET and supply a physical tenant ID");
console.log(JSON.stringify(await checkBackup(store, prefixFor(env, tenant)), null, 2));
