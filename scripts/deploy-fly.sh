#!/usr/bin/env bash
# Deploys the Bun host to one Fly Machine that suspends when idle, with a volume for local
# SQLite files and a Tigris bucket for the journal and snapshots. Safe to re-run.
#   bun run deploy:fly
#   BLOBGRES_FLY_REGION=fra BLOBGRES_FLY_MEMORY=2048 bun run deploy:fly
#   BLOBGRES_TOKEN=... bun run deploy:fly     # set or rotate the token
#   BLOBGRES_FLY_IPV4=1 bun run deploy:fly    # dedicated IPv4 for pgwire on 5432 ($2/month); IPv6 is free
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
memory=${BLOBGRES_FLY_MEMORY:-1024}   # 512 runs out of memory booting the first tenant
volume_gb=${BLOBGRES_FLY_VOLUME_GB:-1}
# Shared by the tenants open at once (shared_buffers plus chunk cache); the rest is Bun and Postgres's
# own memory. 600 of 1024 held a 850MB database; two tenants at 600 each did not.
memory_budget=${BLOBGRES_MEMORY_MB:-$((memory * 6 / 10))}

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

# pgwire TLS: a self-signed certificate for $app.fly.dev, made once. The certificate is its own
# root: clients verify with sslrootcert=deploy/fly/pgwire-cert.pem, or use sslmode=require.
if ! grep -q BLOBGRES_PGWIRE_TLS_KEY <<<"$secrets"; then
  log "pgwire certificate"
  tls=$(mktemp -d); trap 'rm -rf "$tls"' EXIT
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=$app.fly.dev" \
    -addext "subjectAltName=DNS:$app.fly.dev" -keyout "$tls/key.pem" -out "$tls/cert.pem" 2>/dev/null
  cp "$tls/cert.pem" deploy/fly/pgwire-cert.pem
  printf "BLOBGRES_PGWIRE_TLS_CERT='base64:%s'\nBLOBGRES_PGWIRE_TLS_KEY='base64:%s'\n" \
    "$(base64 < "$tls/cert.pem" | tr -d '\n')" "$(base64 < "$tls/key.pem" | tr -d '\n')" |
    fly secrets import -a "$app" --stage >/dev/null
fi

log "deploy"
fly deploy . -a "$app" -c deploy/fly/fly.toml --dockerfile deploy/fly/Dockerfile \
  --primary-region "$region" --ha=false --vm-memory "$memory" \
  -e S3_BUCKET="$app" -e S3_REGION=auto -e BLOBGRES_MEMORY_MB="$memory_budget" --yes

# fly deploy allocates no addresses when fly.toml has a raw TCP service: shared IPv4 (HTTP, free),
# IPv6 (free, carries 5432), and a dedicated IPv4 only when asked for.
ips=$(fly ips list -a "$app" --json)
grep -q '"shared_v4"\|"v4"' <<<"$ips" || fly ips allocate-v4 --shared -a "$app" >/dev/null
grep -q '"v6"' <<<"$ips" || fly ips allocate-v6 -a "$app" >/dev/null
if [[ -n ${BLOBGRES_FLY_IPV4:-} ]] && ! grep -q '"v4"' <<<"$ips"; then
  log "dedicated IPv4"
  fly ips allocate-v4 -a "$app" --yes >/dev/null
fi

ok=""
for _ in $(seq 1 30); do
  curl -sf -m 20 "https://$app.fly.dev/healthz" >/dev/null && { ok=1; break; }
  sleep 5
done
[[ -n $ok ]] || { echo "https://$app.fly.dev/healthz is not answering; see: fly logs -a $app"; exit 1; }

echo
echo "BLOBGRES_URL=https://$app.fly.dev"
echo "pgwire: psql \"postgres://app:\$BLOBGRES_TOKEN@$app.fly.dev:5432/<database>?sslmode=require\""
[[ -n ${BLOBGRES_FLY_IPV4:-} ]] || echo "  (IPv6 only; without IPv6, set BLOBGRES_FLY_IPV4=1 or use: bun src/node/main.ts pgwire-proxy https://$app.fly.dev)"
if [[ -n $generated ]]; then
  echo "BLOBGRES_TOKEN=$generated"
  echo "Generated on first deploy and stored as a Fly secret. Put both in your app's env."
fi
