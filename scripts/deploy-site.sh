#!/usr/bin/env bash
# Deploys the landing page to the blobgres Vercel project (linesofcode team) from this checkout,
# without waiting for a push. Pushes to main deploy on their own when site/, README.md,
# package.json or vercel.json change. Production is https://blobgres.vercel.app.
#   bun run deploy:site
set -euo pipefail
cd "$(dirname "$0")/.."

[[ -f .vercel/project.json ]] || vercel link --yes --project blobgres --scope linesofcode
vercel pull --yes --environment production >/dev/null
# Builds with the settings in vercel.json and uploads only dist/site.
vercel build --prod
vercel deploy --prebuilt --prod --yes
