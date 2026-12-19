#!/usr/bin/env bash
# Repository security hardening for the OWNER (#46). Run locally with your own
# `gh` login; agents never run --apply.
#
#   scripts/admin/repo-security.sh             # dry run (default): current state + planned requests, changes nothing
#   scripts/admin/repo-security.sh --verify    # re-read every setting, print a PASS/FAIL table (exit 1 on FAIL)
#   scripts/admin/repo-security.sh --apply     # asks y/N for each change that is not already in place
#   options: --repo owner/name (default guillaumelauzier/browserAgent), --only <change-id>, --help
#
# Idempotent: every change is read first and skipped when it already passes; the
# ruleset is found again by name and updated (PUT) instead of duplicated. Requests
# and bodies come from scripts/admin/repo-security-plan.mjs (unit-tested). Works
# with the bash 3.2 that ships with macOS and with BSD userland: no GNU-only flags.
set -euo pipefail

REPO="guillaumelauzier/browserAgent"
MODE="plan"
ONLY=""

usage() { sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --apply) MODE="apply" ;;
    --verify) MODE="verify" ;;
    --plan | --dry-run) MODE="plan" ;;
    --repo) [ $# -ge 2 ] || { echo "--repo needs owner/name" >&2; exit 2; }; REPO="$2"; shift ;;
    --only) [ $# -ge 2 ] || { echo "--only needs a change id" >&2; exit 2; }; ONLY="$2"; shift ;;
    -h | --help) usage; exit 0 ;;
    *) echo "Unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
  shift
done

case "$REPO" in
  */*) ;;
  *) echo "Invalid --repo \"$REPO\"; expected owner/name." >&2; exit 2 ;;
esac

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PLAN="$SCRIPT_DIR/repo-security-plan.mjs"

command -v gh >/dev/null 2>&1 || { echo "GitHub CLI (gh) not found. Install it: brew install gh" >&2; exit 2; }
command -v node >/dev/null 2>&1 || { echo "Node.js not found (the repository needs it anyway; see .nvmrc)." >&2; exit 2; }
gh auth status >/dev/null 2>&1 || echo "Warning: \`gh auth status\` reports a problem; if requests fail, run: gh auth login" >&2

plan() { node "$PLAN" "$@"; }

# Read-only GET; prints `gh api -i` output (status line, headers, body). Never fails the script.
gh_get() { gh api -X GET -i "$1" 2>/dev/null || true; }

# The only function that writes. It refuses unless MODE=apply.
gh_write() { # method path id
  [ "$MODE" = "apply" ] || { echo "internal error: write outside --apply" >&2; exit 3; }
  if [ "$(plan request "$3" --repo "$REPO" | cut -f3)" = "body" ]; then
    plan body "$3" | gh api -X "$1" "$2" --input - >/dev/null
  else
    gh api -X "$1" "$2" >/dev/null
  fi
}

RULESET_ID=""
refresh_ruleset_id() { RULESET_ID="$(gh_get "repos/$REPO/rulesets" | plan ruleset-id)"; }

# Prints "STATE<TAB>observed" for one change.
evaluate() { # id
  local path
  path="$(plan verify-path "$1" --repo "$REPO" --ruleset-id "${RULESET_ID:-none}")"
  if [ -z "$path" ]; then
    printf 'FAIL\tno ruleset named "main-protection (bia #46)"\n'
  else
    gh_get "$path" | plan evaluate "$1"
  fi
}

confirm() { # prompt -> 0 when the owner types y or yes
  local ans=""
  if ! { : </dev/tty; } 2>/dev/null; then echo "   No terminal to confirm on; not applied." >&2; return 1; fi
  printf '%s [y/N] ' "$1" >/dev/tty
  IFS= read -r ans </dev/tty || ans=""
  case "$ans" in y | Y | yes | YES) return 0 ;; *) return 1 ;; esac
}

IDS="$(plan ids)"
if [ -n "$ONLY" ]; then
  known=0
  for id in $IDS; do [ "$id" != "$ONLY" ] || known=1; done
  [ "$known" = 1 ] || { echo "Unknown change id \"$ONLY\". Known:" >&2; printf '%s\n' "$IDS" >&2; exit 2; }
  IDS="$ONLY"
fi

echo "Repository: $REPO   mode: $MODE   gh user: $(gh api -X GET user --jq .login 2>/dev/null || echo unknown)"
[ "$MODE" = "apply" ] || echo "No setting is changed in this mode."
echo
refresh_ruleset_id

FAILED=0
ROWS=""
for id in $IDS; do
  desc="$(plan describe "$id")"
  title="$(printf '%s\n' "$desc" | grep '^title' | cut -f2)"
  expected="$(printf '%s\n' "$desc" | grep '^expected' | cut -f2)"
  result="$(evaluate "$id")"
  state="$(printf '%s' "$result" | cut -f1)"
  observed="$(printf '%s' "$result" | cut -f2-)"

  if [ "$MODE" != "verify" ]; then
    req="$(plan request "$id" --repo "$REPO" --ruleset-id "${RULESET_ID:-none}")"
    method="$(printf '%s' "$req" | cut -f1)"
    path="$(printf '%s' "$req" | cut -f2)"
    echo "== $id: $title"
    echo "   current:  $state - $observed"
    echo "   expected: $expected"
    if [ "$state" = "PASS" ]; then
      echo "   planned:  nothing (already in place)"
    else
      echo "   planned:  gh api -X $method $path"
      body="$(plan body "$id")"
      [ -z "$body" ] || printf '%s\n' "$body" | sed 's/^/             /'
      echo "   UI:       $(printf '%s\n' "$desc" | grep '^ui' | cut -f2)"
      if [ "$MODE" = "apply" ]; then
        if confirm "   Apply $id to $REPO?"; then
          if gh_write "$method" "$path" "$id"; then
            [ "$id" != "ruleset-main" ] || refresh_ruleset_id
            result="$(evaluate "$id")"
            state="$(printf '%s' "$result" | cut -f1)"
            observed="$(printf '%s' "$result" | cut -f2-)"
            echo "   applied:  now $state - $observed"
          else
            echo "   applied:  request FAILED (nothing else is attempted for this change)"
            state="FAIL"
          fi
        else
          echo "   skipped by owner"
        fi
      fi
    fi
    echo
  fi
  [ "$state" = "PASS" ] || FAILED=$((FAILED + 1))
  ROWS="$ROWS$(printf '| %s | %s | %s |' "$id" "$state" "$observed")
"
done

echo "| Change | Result | Observed |"
echo "|---|---|---|"
printf '%s' "$ROWS"
echo
echo "$FAILED of $(printf '%s\n' "$IDS" | grep -c .) change(s) not in place (FAIL or UNAVAILABLE)."
if [ "$MODE" = "verify" ] && [ "$FAILED" -gt 0 ]; then exit 1; fi
exit 0
