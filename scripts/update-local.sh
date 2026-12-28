#!/usr/bin/env bash
# Updates a local clone to the latest main and rebuilds dist/ in place, so the
# unpacked extension keeps its folder, its ID and its local data
# (docs/UPDATING.md). It never touches Chrome, local settings or anything
# outside this clone; reloading the extension stays a manual step.
#
# Usage: scripts/update-local.sh
# Refuses uncommitted tracked changes, the wrong Node version, or an invalid
# installed/explicit Google OAuth client. Preserves the existing public
# Chrome client ID unless the owner explicitly supplies another one.
# Works with the bash 3.2 that ships with macOS.
set -euo pipefail

root="$(git rev-parse --show-toplevel)"
cd "$root"

if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "update-local: uncommitted changes to tracked files; commit or stash them first:" >&2
  git status --short --untracked-files=no >&2
  exit 1
fi

want="$(tr -d 'v[:space:]' < .nvmrc)"
have="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo none)"
if [ "$have" != "${want%%.*}" ]; then
  echo "update-local: Node $have is active but .nvmrc asks for $want; run 'nvm use' (or install Node $want) first" >&2
  exit 1
fi

# Capture the prior build's public client ID before rebuilding dist/. Never
# print it. An explicit valid value still takes precedence; a Web-client-only
# build has no oauth2 entry and continues using its stored Settings client.
if [ -z "${BIA_GOOGLE_CLIENT_ID:-}" ] && [ -f dist/manifest.json ]; then
  if ! prior_client="$(node -e '
    try {
      const m = JSON.parse(require("node:fs").readFileSync("dist/manifest.json", "utf8"));
      if (!m || typeof m !== "object" || Array.isArray(m)) process.exit(1);
      if (!Object.hasOwn(m, "oauth2")) process.exit(0);
      const id = m.oauth2?.client_id;
      if (typeof id !== "string" || id.trim() !== id || !/^[\w.-]+\.apps\.googleusercontent\.com$/.test(id)) process.exit(1);
      process.stdout.write(id);
    } catch { process.exit(1); }
  ')"; then
    echo "update-local: cannot read a valid OAuth client from the installed manifest; set the authorized BIA_GOOGLE_CLIENT_ID explicitly (docs/UPDATING.md)" >&2
    exit 1
  fi
  if [ -n "$prior_client" ]; then
    export BIA_GOOGLE_CLIENT_ID="$prior_client"
    echo "update-local: preserving the installed Chrome-extension OAuth client."
  fi
fi
if [ -n "${BIA_GOOGLE_CLIENT_ID:-}" ]; then
  if ! node -e 'const id = process.env.BIA_GOOGLE_CLIENT_ID ?? ""; if (id.trim() !== id || !/^[\w.-]+\.apps\.googleusercontent\.com$/.test(id)) process.exit(1)'; then
    echo "update-local: invalid BIA_GOOGLE_CLIENT_ID; enter only the authorized public client ID." >&2
    exit 1
  fi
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
