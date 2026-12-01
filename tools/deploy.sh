#!/bin/bash
# Deploy the review site from a clean checkout of origin/main. Needs site/wrangler.toml: copy
# site/wrangler.example.toml and fill it in. Without REVIEW_PASSWORD the password-gated pages refuse every
# request, so the order below is safe.
#   tools/deploy.sh                  deploy; never changes the password
#   tools/deploy.sh --first-install  also set a generated password (or REVIEW_PASSWORD.txt) if none exists
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FIRST_INSTALL=""
case "${1:-}" in "") ;; --first-install) FIRST_INSTALL=1 ;; *) echo "usage: tools/deploy.sh [--first-install]" >&2; exit 2 ;; esac
. "$ROOT/tools/env.sh" && load_env "$ROOT/.env"
W="${WRANGLER:-wrangler}"
SHA="$("$ROOT/tools/check-main.sh")"; TAG="${SHA:0:7}"
STAGE="$(mktemp -d)"; LOCK=""
cleanup() { rm -rf "$STAGE"; [ -z "$LOCK" ] || rmdir "$LOCK"; }
trap cleanup EXIT
if [ -n "$FIRST_INSTALL" ]; then
  # Run --first-install once, by hand. The lock stops two runs from this repository from both setting a password.
  common="$(cd "$ROOT" && cd "$(git rev-parse --git-common-dir)" && pwd)"
  mkdir "$common/first-install.lock" 2>/dev/null || { echo "Another --first-install is running; nothing was deployed." >&2; LOCK=""; exit 1; }
  LOCK="$common/first-install.lock"
fi
# Deploy a snapshot of the validated commit, so later edits or branch switches in the checkout cannot ship.
git -C "$ROOT" archive "$SHA" | tar -x -C "$STAGE"
cp "$ROOT/site/wrangler.toml" "$STAGE/site/wrangler.toml"
cd "$STAGE/site"
CFG=(--config wrangler.toml)
"$W" d1 migrations apply DB --remote "${CFG[@]}"
mkdir -p public && cp ../tools/gallery.html public/gallery.html
cp ../tools/review-state.mjs public/review-state.mjs
# Name the committed entry point explicitly, so the config cannot point the deploy at another script.
"$W" deploy worker.js "${CFG[@]}" --tag "$TAG" --message "main $TAG"
[ -n "$FIRST_INSTALL" ] || { echo "Deployed ${TAG}. The password was not touched."; exit 0; }

# First install only. Rotate an existing password yourself with `wrangler secret put REVIEW_PASSWORD`.
secrets="$("$W" secret list "${CFG[@]}")" || { echo "Deployed ${TAG}, but listing secrets failed; the password was not touched." >&2; exit 1; }
if grep -q '"REVIEW_PASSWORD"' <<<"$secrets"; then
  echo "Deployed ${TAG}. REVIEW_PASSWORD is already set and was left unchanged."; exit 0
fi
PW="$ROOT/REVIEW_PASSWORD.txt"
if [ -z "$(tr -d '[:space:]' < "$PW" 2>/dev/null)" ]; then
  umask 077
  python3 -I -c "import secrets; print('-'.join(secrets.token_urlsafe(6).replace('-', 'x').replace('_', 'y') for _ in range(3)))" > "$PW"
fi
chmod 600 "$PW"
tr -d '\n' < "$PW" | "$W" secret put REVIEW_PASSWORD "${CFG[@]}"
echo "Deployed ${TAG}. The password is in $PW"
