#!/usr/bin/env bash
# Runs on the instance (first boot via user-data, redeploys via SSM): pulls the image, replaces
# the blobgres container, keeps Caddy in front of it for HTTPS. Settings come from
# /opt/blobgres/env (written by scripts/deploy-aws.sh); the token is read from SSM, never stored
# in user-data.
set -euo pipefail
[[ -f /opt/blobgres/env ]] && . /opt/blobgres/env

: "${NAME:?}" "${HOST:?}" "${IMAGE:?}"
CADDY_TLS=${CADDY_TLS:-ip}            # ip: Let's Encrypt IP certificate; domain: normal certificate; internal: local CA
DATA=${DATA:-/var/lib/blobgres}
HTTP_PORT=${HTTP_PORT:-80}
HTTPS_PORT=${HTTPS_PORT:-443}
MEMORY=${MEMORY:-1600m}
PGWIRE_PORT=${PGWIRE_PORT:-5432}      # Postgres wire protocol with Caddy's certificate; "off" to skip
CADDY_IMAGE=${CADDY_IMAGE:-caddy:2.11.9}  # IP certificates need a release after caddyserver/caddy#7399 (fixed Apr 2026)

if [[ -z ${BLOBGRES_TOKEN:-} ]]; then
  BLOBGRES_TOKEN=$(aws ssm get-parameter --with-decryption --name "/$NAME/token" --query Parameter.Value --output text)
fi
if [[ $IMAGE == *.dkr.ecr.* ]]; then
  region=${IMAGE#*.dkr.ecr.}; region=${region%%.*}
  aws ecr get-login-password --region "$region" | docker login --username AWS --password-stdin "${IMAGE%%/*}" >/dev/null
fi
[[ ${SKIP_PULL:-} == 1 ]] || docker pull -q "$IMAGE"

mkdir -p "$DATA/blobgres" "$DATA/caddy" "$DATA/pgwire-tls"
chown 1000:1000 "$DATA/blobgres" "$DATA/pgwire-tls" 2>/dev/null || true
docker network inspect blobgres >/dev/null 2>&1 || docker network create blobgres >/dev/null

# One writer per tenant: the old container is gone before the new one starts.
# It gets time to finish requests and ship changes first.
docker stop -t 30 blobgres >/dev/null 2>&1 || true
docker rm -f blobgres >/dev/null 2>&1 || true
env_args=(-e BLOBGRES_TOKEN="$BLOBGRES_TOKEN" -e BLOBGRES_DATA_DIR=/data)
for v in BLOBGRES_JOURNAL S3_BUCKET S3_REGION S3_ENDPOINT S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY BLOBGRES_TENANT_IDLE_MS BLOBGRES_EXTENSIONS BLOBGRES_REPLICATION_DELAY_MS BLOBGRES_AUTO_CREATE BLOBGRES_CORS_ORIGIN BLOBGRES_AUTOVACUUM BLOBGRES_THREADS; do
  [[ -n ${!v:-} ]] && env_args+=(-e "$v=${!v}")
done
wire_args=()
if [[ $PGWIRE_PORT != off ]]; then
  # Caddy's certificate, copied below by blobgres-certs; the host re-reads it when it changes.
  wire_args=(-p "$PGWIRE_PORT:5432" -e BLOBGRES_PGWIRE_PORT=5432 -e BLOBGRES_PGWIRE_TLS_CERT=/tls/cert.pem
    -e BLOBGRES_PGWIRE_TLS_KEY=/tls/key.pem -v "$DATA/pgwire-tls:/tls:ro")
fi
docker run -d --name blobgres --network blobgres --restart unless-stopped --memory "$MEMORY" \
  "${env_args[@]}" "${wire_args[@]}" -v "$DATA/blobgres:/data" "$IMAGE" >/dev/null

case $CADDY_TLS in
  ip) tls=$'tls {\n    issuer acme {\n      profile shortlived\n    }\n  }' ;;
  internal) tls="tls internal" ;;
  *) tls="" ;;
esac
cat > "$DATA/Caddyfile" <<CADDY
{
  default_sni $HOST
}

$HOST {
  $tls
  # JSON rows compress about 4x: less egress for clients outside AWS.
  encode zstd gzip
  reverse_proxy blobgres:8080
}
CADDY

if [[ $(docker inspect -f '{{.Config.Image}}' caddy 2>/dev/null) == "$CADDY_IMAGE" ]]; then
  docker exec caddy caddy reload --config /etc/caddy/Caddyfile >/dev/null
else
  docker rm -f caddy >/dev/null 2>&1 || true
  docker run -d --name caddy --network blobgres --restart unless-stopped \
    -p "$HTTP_PORT:80" -p "$HTTPS_PORT:443" \
    -v "$DATA/Caddyfile:/etc/caddy/Caddyfile:ro" -v "$DATA/caddy:/data" "$CADDY_IMAGE" >/dev/null
fi
# Caddy keeps its keys readable by root only: copy the host's certificate for blobgres (uid 1000)
# when Caddy obtains or renews it (IP certificates last 6 days).
docker rm -f blobgres-certs >/dev/null 2>&1 || true
if [[ $PGWIRE_PORT != off ]]; then
  docker run -d --name blobgres-certs --restart unless-stopped --memory 32m --user 0 --entrypoint sh \
    -e HOST="$HOST" -v "$DATA/caddy:/caddy:ro" -v "$DATA/pgwire-tls:/out" "$IMAGE" -c '
    while :; do
      crt=$(ls -t /caddy/caddy/certificates/*/"$HOST"/"$HOST".crt 2>/dev/null | head -1)
      if [ -n "$crt" ] && { [ ! -f /out/cert.pem ] || [ "$crt" -nt /out/cert.pem ]; }; then
        cp "${crt%.crt}.key" /out/key.tmp && cp "$crt" /out/cert.tmp
        chown 1000:1000 /out/key.tmp /out/cert.tmp && chmod 600 /out/key.tmp
        mv /out/key.tmp /out/key.pem && mv /out/cert.tmp /out/cert.pem
        echo "copied $crt"
      fi
      sleep 60
    done' >/dev/null
fi
docker image prune -f >/dev/null
echo "up: $IMAGE behind https://$HOST"
[[ $PGWIRE_PORT == off ]] || echo "pgwire: postgres://app:<token>@$HOST:$PGWIRE_PORT/<database>?sslmode=require"
