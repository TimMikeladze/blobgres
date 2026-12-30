# Run the release checks

```sh
bun run verify
```

Run this from the checkout on macOS or Linux. The GitHub Actions workflow uses Bun 1.4.5, Node 24, Python 3.12 and OpenSSL. Start Docker before running the checks. The script starts an isolated `rustfs/rustfs:1.0.4` container bound to loopback. It uses disposable test keys and a random port.

The script installs dependencies from the frozen Bun lockfile, generates the WASM and Postgres template, runs TypeScript checks and builds the production site. It compiles the package into a temporary directory and compares the output against `dist`, excluding `dist/site`. If sources under `src` changed, run `bun run build:dist`, review the diff and include the generated files in your commit.

The script also packs the npm package from a copy without ignored files, as in a clean checkout, and bundles a Worker from it with a Wrangler dry run. It also starts `blobgres dev` from that package with Node. `npm pack` and `npm publish` run `build:wasm` first (`prepack`), so they need Bun.

Wrangler runs a local deploy dry run and starts workerd with temporary Durable Objects and R2 storage. It uses `example/.dev.vars.example` in a separate directory. RustFS serves S3 on another loopback port. The script supplies both URLs to Bun and removes the temporary state when the run ends. No AWS or Cloudflare credentials are required.

The full suite exercises the in-memory and SQLite stores, R2 through workerd, and S3 through RustFS, including the router and host processes. The script fails on a test failure, a skipped test or a missing `test/**/*.test.ts` file in the JUnit report. Running `bun test` directly can skip emulator and TLS checks when their dependencies are absent.
