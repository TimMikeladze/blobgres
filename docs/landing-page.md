# Landing page

Run `bun run build:site` to generate the static site in `dist/site/`. Serve that directory to check the build. Keep the two HTML files together.

- `index.html` uses the selected dark Overview. Keep the isometric style, task selector and copyable examples.
- `guide.html` uses the same theme and links back to the overview. Setup instructions and current limits should work without GitHub access.

The previous interactive example and comparison stay in `site/` for design review. Keep them out of the site build.

## Copy

The hero says what blobgres is: serverless Postgres on object storage. The pitch names WASM, S3, R2 and Tigris, and the idle cost on Cloudflare. Don't describe it as a database per customer. The strip under it lists the database, storage, pgvector version, ways to connect and the smallest host price from the README. Take every number from the README; don't quote `COSTS.md` redesign figures.

How it works covers opening a database, vector search, backups, forks and recovery. Connect shows HTTP, Drizzle, Kysely and pgwire, and says pgwire is Bun host only. Each task and connection body is also the intro of its section in `guide.html`.

## Hero diagram

Show a request from the app to the acme database, with the other databases on separate paths. Let readers switch deployments without leaving the page. Match the Worker, host and router implementations and their deployment settings.

- Cloudflare routes through a Worker to one Durable Object per database. Writes persist there before background backups to R2 or S3.
- AWS on EC2 or Fargate runs separate databases on one host. S3 records commits and stores snapshots.
- AWS with MicroVMs uses a router and one VM per database. Show the S3 owner registry, S3 Express journal and S3 snapshots.
- Fly.io runs separate databases on a single Machine with a volume. Tigris records commits and stores snapshots.

## Checks

- [x] Confirm the selected layout and links.
- [x] Build the overview and guide.
- [x] Verify the request and storage paths in each diagram.
- [x] Test navigation, example selection, copying and phone widths in the built site.
