#!/usr/bin/env bash
set -euo pipefail
cli="$GITHUB_ACTION_PATH/../../../src/manage/cli.ts"
name=${TARGET:-pr-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}-${GITHUB_JOB}}
unset BLOBGRES_GRANT
[[ "$BLOBGRES_URL" == https://* || "$BLOBGRES_URL" == http://127.0.0.1:* ]] || { echo 'Use HTTPS or loopback'; exit 1; }
source_id=$(bun "$cli" inspect "$SOURCE" | jq -er '.database | select(.kind == "template" and .state == "ready") | .id')
request_id="ci-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT-$name"
id=$(bun "$cli" preview "$name" --from "$SOURCE" --source-id "$source_id" --expires-in "$TTL" --request-id "$request_id" | jq -er .database.id)
grant=$(bun "$cli" grant "$name" --database-id "$id" --expires-in "$TTL" | jq -er .token)
echo "::add-mask::$grant"
unset BLOBGRES_MANAGEMENT_TOKEN
BLOBGRES_GRANT="$grant" bun "$cli" query "$name" "select 1" >/dev/null
log=$(mktemp)
bun "$cli" proxy --port 0 > "$log" 2>&1 < /dev/null &
pid=$!
for _ in {1..100}; do
  port=$(awk '/^PGWIRE [0-9]+$/ {print $2}' "$log")
  [[ -n "$port" ]] && break
  kill -0 "$pid"
  sleep 0.1
done
test -n "$port"
url="postgresql://app:$grant@127.0.0.1:$port/$name?sslmode=disable"
echo "::add-mask::$url"
echo "DATABASE_URL=$url" >> "$GITHUB_ENV"
printf 'name=%s\nid=%s\n' "$name" "$id" >> "$GITHUB_OUTPUT"
