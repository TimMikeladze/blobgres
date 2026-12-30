#!/usr/bin/env bash
# Print the GitHub release notes: every commit since the previous tag, newest first.
#   bash scripts/release-notes.sh [tag or commit]    # default HEAD
set -euo pipefail
cd "$(dirname "$0")/.."

to="${1:-HEAD}"
url=https://github.com/TimMikeladze/blobgres
from="$(git describe --tags --abbrev=0 "$to^" 2>/dev/null || true)"

git log --no-merges --invert-grep --grep='^chore: release v' \
  --format="- %s ([%h]($url/commit/%H))" "${from:+$from..}$to"
[ -z "$from" ] || printf '\n[All changes](%s/compare/%s...%s)\n' "$url" "$from" "$to"
