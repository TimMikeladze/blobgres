# blobgres

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Developers building an app that serves multiple customers. Each customer needs a separate database.

## Product Purpose

An app sends a customer ID with a request. blobgres opens that customer's Postgres database, creating it on first use. With cloud storage connected, it backs up changes and can restore a database or make a separate copy for testing.

## Constraints

The landing page is a single file that works offline. Use plain language for the customer flows. Keep setup instructions and limits in the README.
