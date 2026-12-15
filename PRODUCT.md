# blobgres

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Developers building an app that serves multiple customers. Each customer needs a separate database.

## Product Purpose

An app sends a customer ID with a request. blobgres opens that customer's Postgres database, creating it on first use. With cloud storage connected, it backs up changes and can restore a database or make a separate copy for testing.

## Constraints

Each layout works offline. Developers should be able to see how a request works and copy the code without first reading about storage internals. Keep the full setup instructions and limits in the README.
