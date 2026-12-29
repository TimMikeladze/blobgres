# Recover a database

```ts
const source = client.tenant("acme")
const { versions } = await source.history()
const copy = await source.fork("acme-check", {
  at: versions[0].hi,
  operationId: "restore-acme-20261219",
})
await copy.query("select count(*) from orders")
```

Omit `at` to include acknowledged writes through the start of the fork. A fresh journal host takes ownership and replays the tail before publishing the snapshot. An explicit version reads only committed history. The source must still have that version when the fork starts.

Retry an uncertain fork with the same source, destination, version option and operation ID. A successful retry returns the existing tenant and original fork version, even after the child has changed. The operation ID is scoped to the destination. A different request for an occupied name returns 409. A failed creator's reservation can be replaced immediately with the same operation ID or after ten minutes with a new one.

The destination reserves its HEAD before placing independent pins on the owners of its packs, indexes and file tables. These protect every inherited version. To remove a parent, first detach or delete each dependent branch. A refused deletion leaves the parent usable. Detaching copies inherited packs and writes a new base, which replaces that branch's history. Fork any older versions you need before detaching.

## Move to a new bucket

Stop the host, change `S3_BUCKET` (or the endpoint, or the R2 binding) and start it with the same `BLOBGRES_DATA_DIR`. The first backup of each database is a complete one, and a journaled host makes it before it serves the database. History starts again in the new bucket. A host scans no directories on startup, so open each database once: `status` is enough, then `replicate` to back it up at once.

A database with data that exists only in the old bucket (evicted, or not fetched since a restore or fork) refuses to use the new one and says so. Point the host back at the old bucket: nothing was changed there.

## Settings that keep Postgres from starting

An `ALTER SYSTEM` value Postgres can't start with is set aside: the database starts without its `ALTER SYSTEM` settings, `status` returns them as `rejectedSettings`, and the host logs them. Apply the good ones again: the next `ALTER SYSTEM` clears `rejectedSettings`.

## Upgrade journal hosts

1. Stop all writers using the old journal protocol. Keep the bucket contents and prefixes unchanged.
2. Start the upgraded host with the existing journal mode and bucket. The first open imports legacy numbered segments and creates `<prefix>/j/COMMIT`.
3. Verify the recovered data before resuming traffic. Keep older binaries stopped. They cannot read the new journal layout.

Both journal modes require strongly consistent conditional object writes. Each group commit stages bytes under a generation-specific segment key and adds one conditional PUT to advance `j/COMMIT`. Recovery reads only published segments and the committed length of each generation's last segment. A failed response may still mean the operation committed. Reconcile an uncertain SQL operation before retrying it.

After a Bun host restarts, reopening storage for a tenant resumes pending snapshot work. A status request is enough to trigger this without booting Postgres. The host does not scan inactive tenant directories on startup. Use an explicit replicate call when you need to wait for publication.

Background replication captures the replay segment before freezing the files. After publishing HEAD it can delete earlier segments. Never apply a bucket expiry rule to the journal or its commit marker. If the previous version already removed required segments or snapshot objects, upgrading cannot recreate those bytes.

## Interrupted recovery

If a reset fails after clearing local tables, the next open retries from the bucket. A missing base or index keeps the database unavailable until storage recovers. Preserve the original files and check the bucket before making changes.

If a journal has generation data but no `j/COMMIT`, stop writers and preserve the bucket. The host refuses to guess which staged bytes committed. A first open interrupted after writing only its initial seal can retry. Invalid generation offsets and gaps also stop recovery. Restore a consistent backup of the journal and snapshot together. Missing objects cannot be recreated from an empty database.

Garbage collection checks the writer's HEAD before listing and again before deleting. A takeover cancels that collection. Run it again on the current owner after checking its status.

## Check recovery locally

```sh
bun test test/journal.test.ts test/fork.test.ts test/replication.test.ts test/tiering.test.ts
```

The tests use disposable databases and in-memory object storage. Append mode uses an emulated offset check. Run a separate integration check against the target bucket before rollout.

## Inspect a bucket without writing

```sh
S3_BUCKET=my-backups S3_REGION=us-east-1 bun scripts/check-backup.ts PHYSICAL_TENANT_ID
```

Use GET-only credentials. For S3-compatible storage, set the host's `S3_ENDPOINT`, credentials and `BLOBGRES_PREFIX` as appropriate. Get a managed ID from `bun run blobgres inspect NAME`. Run against a stable backup. The checker reads all retained versions in that HEAD, its inherited pins, file tables, location indexes and whole packs. This can incur substantial read and transfer charges. It fails if HEAD changes during the inspection. It reports the first failure and makes no repairs.

The result counts referenced bytes by owner and reports how many packs predate body checksums. New packs carry SHA-256 over the decoded pack body. Whole-pack reads validate it. Range reads do not download a whole pack to check the digest. Older packs retain their original format. The checker does not validate the journal tail, application invariants or the authenticity of the bucket. Run a separate recovery drill with an independent list of acknowledged writes.
