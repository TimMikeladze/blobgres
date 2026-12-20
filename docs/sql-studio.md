# SQL studio

The console gets a SQL tab next to Overview on every database. It runs SQL with the management token through two management routes, so it works the same against the embedded host and an external upstream.

## Server

- `POST /api/databases/NAME/sql` with `{ "sql": "..." }`. One statement runs through `query` in array row mode, so duplicate column names survive. More than one statement runs through `exec` and the object rows are turned back into arrays by field order. Returns `{ ms, results: [{ fields, rows, rowCount, affectedRows }] }`. Each result keeps at most 1,000 rows; `rowCount` is the full count. Counts toward the database's query metrics and concurrency quota like any other query.
- `GET /api/databases/NAME/schema` returns tables, views, materialized views and foreign tables outside `pg_*`, `information_schema` and `blobgres_internal`, with columns, types, nullability, primary key membership and the planner's row estimate.
- Snapshots and templates return 409 on both routes, the same as the gateway's SQL routes. Fork them to query.
- SQL errors keep `code`, `detail`, `hint` and `position` in the error body.

## Console

- `console/studio.js` owns the studio. `app.js` mounts it in the details pane when the SQL tab is open and keeps the same DOM node across re-renders, so typing isn't interrupted when the status refresh lands.
- Editor: textarea over a highlighted `<pre>`, line numbers, Tab indents, Cmd/Ctrl+Enter runs the selection or the whole editor. Text edits go through `insertText` so undo still works.
- Schema browser: filter, expand a table for its columns, click a column to insert its name, the preview button runs `select * ... limit 100`. DDL refreshes the schema.
- History: the last 100 runs per database with time and outcome. Click to load into the editor.
- Results: one tab per statement, sticky header with column types, NULL shown distinctly, click a cell for its full value, copy as CSV or JSON, download CSV. Errors show SQLSTATE, detail and hint, and move the caret to the error position.
- Drafts and history live in localStorage keyed by database ID. Sign out clears them.
- The SQL tab widens the page.

## Checklist

Done: server routes, tests, console studio, docs, browser check.
