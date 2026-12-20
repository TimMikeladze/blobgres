#!/usr/bin/env bash
# Builds the landing page and deploys dist/site to the blobgres Vercel project (linesofcode team).
# Production is https://blobgres.vercel.app. Safe to re-run.
#   bun run deploy:site
#   BLOBGRES_SITE_SCOPE=my-team BLOBGRES_SITE_PROJECT=my-site bun run deploy:site
set -euo pipefail
cd "$(dirname "$0")/.."

scope=${BLOBGRES_SITE_SCOPE:-linesofcode}
project=${BLOBGRES_SITE_PROJECT:-blobgres}

bun run build:site
cd dist/site

vercel link --yes --project "$project" --scope "$scope" >/dev/null
# vercel link writes a .gitignore and an .env.local with an OIDC token. A static site needs
# neither, and both would be uploaded with the pages.
rm -f .env.local .gitignore
printf '.vercel\n.env*\n' > .vercelignore

vercel deploy --prod --yes --scope "$scope"
