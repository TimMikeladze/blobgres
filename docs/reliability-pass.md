# Recovery and preview follow-up

Keep the existing PGlite host and management API. Use disposable stores and injected interruptions to test the following boundaries.

- [x] Recovery. Refuse inconsistent journal markers and gaps without replacing the evidence. Check ownership during garbage collection. Preserve the outcome of writes when commit publication races a takeover.
- [x] Management. Keep restores bound to the selected source identity and request. Expose retained snapshots when the live history is unavailable. Enforce preview source and lease rules at the server.
- [x] CLI and console. Make recovery points, verification results and expiry visible. Keep retries and named CI previews safe across runs.
- [x] Verify. Exercise both journal modes, managed SQL and recovery, browser workflows and the full RustFS and workerd suite. Stage and push the pass to main.

Local verification passed 184 tests across 23 files with no skips. The recovery probes restored 20,001 acknowledged rows. In the console, the saved snapshot returned two orders and a later timestamp returned three. A repeated CLI transaction returned an identical receipt. A short-lived CI preview connected through psql and released its template pin after expiry.
