#!/usr/bin/env bash
# Deploys the Bun host to one Fly Machine that suspends when idle, with a volume for local
# SQLite files and a Tigris bucket for the journal and snapshots. Safe to re-run.
#   bun run deploy:fly
#   BLOBGRES_FLY_REGION=fra BLOBGRES_FLY_MEMORY=1024 bun run deploy:fly
#   BLOBGRES_TOKEN=... bun run deploy:fly     # set or rotate the token
set -euo pipefail
cd "$(dirname "$0")/.."

fly auth whoami >/dev/null 2>&1 || fly auth login

# App names are global on Fly: generate one once and keep it in deploy/fly/.app (gitignored).
app=${BLOBGRES_FLY_APP:-$(cat deploy/fly/.app 2>/dev/null || true)}
if [[ -z $app ]]; then
  app=blobgres-$(openssl rand -hex 3)
  echo "$app" > deploy/fly/.app
fi
region=${BLOBGRES_FLY_REGION:-iad}
org=${BLOBGRES_FLY_ORG:-personal}
memory=${BLOBGRES_FLY_MEMORY:-512}
volume_gb=${BLOBGRES_FLY_VOLUME_GB:-1}

log() { printf '\n== %s\n' "$*"; }

log "app $app ($region)"
# Captured first: `grep -q` exiting early would SIGPIPE fly and fail the pipeline under pipefail.
apps=$(fly apps list --json)
grep -q "\"$app\"" <<<"$apps" || fly apps create "$app" --org "$org" >/dev/null

volumes=$(fly volumes list -a "$app" --json)
if ! grep -q '"blobgres_data"' <<<"$volumes"; then
  fly volumes create blobgres_data -a "$app" -r "$region" -s "$volume_gb" --yes >/dev/null
fi

secrets=$(fly secrets list -a "$app" --json)
if ! grep -q AWS_ENDPOINT_URL_S3 <<<"$secrets"; then
  log "Tigris bucket $app"
  fly storage create -a "$app" -n "$app" --yes >/dev/null
fi

generated=""
token=""
if [[ -n ${BLOBGRES_TOKEN:-} ]]; then
  token=$BLOBGRES_TOKEN
elif ! grep -q BLOBGRES_TOKEN <<<"$secrets"; then
  generated=$(openssl rand -hex 32)
  token=$generated
fi
# On stdin, so the token never appears in a process listing. Single-quoted: a # would start a comment.
if [[ -n $token ]]; then
  [[ $token != *"'"* && $token != *$'\n'* ]] || { echo "BLOBGRES_TOKEN can't contain ' or a newline"; exit 1; }
  printf "BLOBGRES_TOKEN='%s'\n" "$token" | fly secrets import -a "$app" --stage >/dev/null
fi

log "deploy"
fly deploy . -a "$app" -c deploy/fly/fly.toml --dockerfile deploy/fly/Dockerfile \
  --primary-region "$region" --ha=false --vm-memory "$memory" \
  -e S3_BUCKET="$app" -e S3_REGION=auto --yes

ok=""
for _ in $(seq 1 30); do
  curl -sf -m 20 "https://$app.fly.dev/healthz" >/dev/null && { ok=1; break; }
  sleep 5
done
[[ -n $ok ]] || { echo "https://$app.fly.dev/healthz is not answering; see: fly logs -a $app"; exit 1; }

echo
echo "BLOBGRES_URL=https://$app.fly.dev"
if [[ -n $generated ]]; then
  echo "BLOBGRES_TOKEN=$generated"
  echo "Generated on first deploy and stored as a Fly secret. Put both in your app's env."
fi
