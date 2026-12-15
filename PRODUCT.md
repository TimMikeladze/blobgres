# blobgres

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Developers who want Postgres without running a Postgres server, and apps that need many separate databases.

## Product Purpose

Serverless Postgres on object storage. Each database is Postgres 19 compiled to WASM, with its data in S3, R2 or Tigris. An app names a database in each request (HTTP, Drizzle, Kysely, or the Postgres wire protocol on the Bun host) and blobgres opens it, creating it on first use. It backs up changes and can restore a database or make a separate copy for testing.

## Constraints

Each layout works offline. Developers should be able to see how a request works and copy the code without first reading about storage internals. Keep the full setup instructions and limits in the README.
