# Landing page

Run `bun run build:site` to generate the static site in `dist/site/`. Serve that directory to check the build. Keep the two HTML files together. Pushes to `main` that touch the site deploy it to https://blobgres.vercel.app through the linked Vercel project. `bun run deploy:site` deploys without a push.

- `index.html` uses the selected dark Overview. Keep the isometric style, task selector and copyable examples.
- `guide.html` uses the same theme and links back to the overview. Setup instructions and current limits should work without GitHub access.

The previous interactive example and comparison stay in `site/` for design review. Keep them out of the site build.

## Copy

Keep the hero short. The headline is "Serverless Postgres on object storage." Leave "tenant" out of the hero copy; only the client call uses it. One sentence under it covers creating a database with one call, saving it to S3, R2 or Tigris, forks and restores. A two-line TypeScript call shows `client.tenant("acme")`, the database highlighted in the diagram. Versions go in the strip, not the hero. Don't mention prices anywhere on the site or in the README and deploy guides. The strip below lists the Postgres version in WASM, storage, pgvector version, ways to connect and where it runs. Use figures from the README.

How it works covers opening a database, vector search, backups, forks and recovery. Connect shows HTTP, Drizzle, Kysely and pgwire, including the WebSocket proxy. Each task and connection body is also the intro of its section in `guide.html`.

## Quickstart

The page is written for users of the released project: the repo is public and `blobgres` is on npm, with both the client and the local server. Lead with npm. Docker is an option in the guide and builds the image from the GitHub URL. No image is published. No command needs a checkout except the Cloudflare deploy, which clones the repo first. Keep the dark overview and make the first query the primary action. The two HTML pages must work offline.

- [x] Put the commands directly after the hero and specs. Link to them from the hero ("Get started") and navigation.
- [x] Start with `npm install blobgres bun` and `npx blobgres dev`, on ports 8080 and 55432 of 127.0.0.1. Show the expected result and offer Node, curl and psql.
- [x] Next steps: `npm install blobgres` with `createClient`, forking a saved version, deploying to Cloudflare.
- [x] The guide adds the 8793 port variant and the `S3_*` variables for backing up to a bucket.
- [x] Check the curl and psql commands against the packed npm package and an image built from the GitHub URL.

## Hero diagram

Show a request from the app to the acme database, with the other databases on separate paths. Let readers switch deployments without leaving the page. The switcher is labeled "Deploy on". Four numbered steps under the diagram say what happens to a query in plain words. The numbers on the diagram match them. Keep each step to one or two short sentences and avoid internal names. Match the Worker, host and router implementations and their deployment settings.

- Cloudflare routes through a Worker to one Durable Object per database. Writes persist there before background backups to R2 or S3.
- AWS on EC2 or Fargate runs separate databases on one host. S3 records commits and stores snapshots.
- AWS with MicroVMs uses a router and one VM per database. Show the S3 owner registry, S3 Express journal and S3 snapshots.
- Fly.io runs separate databases on a single Machine with a volume. Tigris records commits and stores snapshots.

## Checks

- [x] Confirm the selected layout and links.
- [x] Build the overview and guide.
- [x] Verify the request and storage paths in each diagram.
- [x] Test navigation, example selection, copying and phone widths in the built site.
