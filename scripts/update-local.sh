#!/usr/bin/env bash
# Updates a local clone to the latest main and rebuilds dist/ in place, so the
# unpacked extension keeps its folder, its ID and its local data
# (docs/UPDATING.md). It never touches Chrome, local settings or anything
# outside this clone; reloading the extension stays a manual step.
#
# Usage: scripts/update-local.sh
# Refuses to run with uncommitted changes to tracked files, or when the
# installed build had a Google OAuth client (oauth2 in dist/manifest.json) but
# BIA_GOOGLE_CLIENT_ID is not set for the new build.
# Works with the bash 3.2 that ships with macOS.
set -euo pipefail

root="$(git rev-parse --show-toplevel)"
cd "$root"

if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "update-local: uncommitted changes to tracked files; commit or stash them first:" >&2
  git status --short --untracked-files=no >&2
  exit 1
fi

if [ -f dist/manifest.json ] && grep -q '"oauth2"' dist/manifest.json && [ -z "${BIA_GOOGLE_CLIENT_ID:-}" ]; then
  echo "update-local: the installed build uses a Chrome-extension OAuth client; export BIA_GOOGLE_CLIENT_ID first (docs/UPDATING.md)" >&2
  exit 1
fi

want="$(tr -d 'v[:space:]' < .nvmrc)"
have="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo none)"
if [ "$have" != "${want%%.*}" ]; then
  echo "update-local: Node $have is active but .nvmrc asks for $want; run 'nvm use' (or install Node $want) first" >&2
  exit 1
fi

old="$(git rev-parse --short HEAD)"
git fetch origin
if [ "$(git rev-parse --abbrev-ref HEAD)" != "main" ]; then
  git switch main
fi
git pull --ff-only origin main
new="$(git rev-parse --short HEAD)"

npm ci
npm run build

echo
echo "update-local: $old -> $new (package.json version $(node -p 'require("./package.json").version'))"
echo "update-local: now open chrome://extensions and click the reload icon on Browser Intelligence Agent,"
echo "update-local: then check Settings -> About this build shows commit $new."
