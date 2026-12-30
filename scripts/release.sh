#!/usr/bin/env bash
# Release a version: bun run release (docs/releasing.md). Arguments go to bumpp.
set -euo pipefail
cd "$(dirname "$0")/.."

fail() { echo "$1" >&2; exit 1; }

# Everything that can be checked first is, because a pushed tag is awkward to take back.
[ "$(git branch --show-current)" = main ] || fail "Release from main."
git diff --quiet HEAD || fail "Commit or discard your changes first."
git fetch --quiet origin main
git merge-base --is-ancestor origin/main HEAD || fail "main is behind origin. Pull first."
npm whoami >/dev/null 2>&1 || fail "Not logged in to npm. Run: npm login"
[ -n "${GITHUB_TOKEN:-}" ] || gh auth token >/dev/null 2>&1 || fail "Not logged in to GitHub. Run: gh auth login"

bun run verify

# The site pages are checked in and show the version. Naming the files keeps stray ones out of the commit.
bunx bumpp package.json site/index.html site/guide.html site/workbench.html --commit --push --tag "$@"
tag="v$(node -p 'require("./package.json").version')"
bash scripts/release-notes.sh "$tag" | gh release create "$tag" --verify-tag --title "$tag" --notes-file -
bun publish --access public
