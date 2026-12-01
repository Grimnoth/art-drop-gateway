#!/bin/bash
# Upload an approved video through the Worker's VIDEO_UPLOAD_TOKEN route and prove the live bytes match.
#   upload-video.sh <5-digit id> <file.mp4> [--replace]   upload (refuses to overwrite unless --replace)
#   upload-video.sh --check <id>                          print live status; exits 0 for 200 or 404
#   upload-video.sh --check <id> <file.mp4>               succeeds only if live is 200 and the bytes match
#   upload-video.sh --delete <id>                         rollback: remove approved-videos/<id>.mp4
# Writing approved-videos/<id>.mp4 is what adds <id> to the site's animated list (/data animated_ids).
# REVIEW_SITE_URL: the site's https origin, e.g. https://review.example.com (required).
# REVIEW_UPLOAD_TOKEN_FILE: token file, mode 600 (default ~/.config/art-drop-gateway/upload-token).
# For a local test Worker, set REVIEW_SITE_URL=http://127.0.0.1:PORT and REVIEW_TEST_TOKEN_FILE; the
# production token file is never used over plain HTTP. The token reaches curl on stdin, never argv or logs.
set +x +a
unset TOKEN; declare +x TOKEN 2>/dev/null || true   # a caller's TOKEN never reaches any child
set -euo pipefail
case "${1:-}" in ""|-h|--help) sed -n 2,11p "$0"; exit 0;; esac
BASE="${REVIEW_SITE_URL:-}"
BASE="${BASE%/}"
if [[ "$BASE" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]]; then
  TOKEN_FILE="${REVIEW_UPLOAD_TOKEN_FILE:-$HOME/.config/art-drop-gateway/upload-token}"
elif [[ "$BASE" =~ ^http://127\.0\.0\.1:[0-9]+$ ]]; then
  # A local test Worker gets its own test token, never the production one.
  TOKEN_FILE="${REVIEW_TEST_TOKEN_FILE:-}"
  [ -n "$TOKEN_FILE" ] || { echo "upload-video: a local REVIEW_SITE_URL needs REVIEW_TEST_TOKEN_FILE" >&2; exit 2; }
  PROD_FILE="${REVIEW_UPLOAD_TOKEN_FILE:-$HOME/.config/art-drop-gateway/upload-token}"
  [ "$TOKEN_FILE" -ef "$PROD_FILE" ] && { echo "upload-video: REVIEW_TEST_TOKEN_FILE must not be the production token" >&2; exit 2; }
else
  echo "upload-video: set REVIEW_SITE_URL to the site's https origin (got '${BASE}')" >&2; exit 2
fi
die() { echo "upload-video: $1" >&2; exit "${2:-1}"; }
[ -s "$TOKEN_FILE" ] || die "missing token file $TOKEN_FILE" 2
perm="$(stat -c %a "$TOKEN_FILE" 2>/dev/null || stat -f %Lp "$TOKEN_FILE")"
[ "$perm" = 600 ] || die "$TOKEN_FILE must be mode 600" 2
# Read the token once and validate the whole value; that same value is what curl gets.
TOKEN="$(cat "$TOKEN_FILE")"
declare +x TOKEN
[[ "$TOKEN" =~ ^[A-Za-z0-9_-]{32,}$ ]] || die "$TOKEN_FILE must hold exactly one token of 32+ URL-safe characters" 2
# Over plain HTTP, compare effective token values too, so a copy of the production token is refused.
if [ -n "${PROD_FILE:-}" ] && [ -r "$PROD_FILE" ] && [ "$TOKEN" = "$(cat "$PROD_FILE")" ]; then
  die "REVIEW_TEST_TOKEN_FILE must not be the production token" 2
fi
# --disable (first) ignores any .curlrc, --noproxy bypasses proxy env vars, and the header comes from a
# config on stdin (printf is a builtin), so ps, traces, and proxies never see the token.
api() { printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" | curl --disable --noproxy '*' -sS -K - -A "art-drop-gateway-upload-video/1" "$@"; }
sha() { if command -v sha256sum >/dev/null; then sha256sum < "$1"; else shasum -a 256 < "$1"; fi | cut -d" " -f1; }
# Prints the HTTP status of HEAD; fails if curl itself fails.
status_of() { local code; code="$(api -o /dev/null -w '%{http_code}' -I "$BASE/animation/$1.mp4")" || die "HEAD request failed" 6; echo "$code"; }
verify() ( # id file
  tmp="$(mktemp)"; trap 'rm -f "$tmp"' EXIT
  code="$(api -o "$tmp" -w '%{http_code}' "$BASE/animation/$1.mp4")" || { echo "live GET failed"; exit 1; }
  [ "$code" = 200 ] || { echo "live GET returned $code"; exit 1; }
  want="$(sha "$2")"; got="$(sha "$tmp")"
  echo "local sha256 $want"; echo "live  sha256 $got"
  [ "$want" = "$got" ] || { echo "MISMATCH"; exit 1; }
  echo "MATCH: $BASE/animation/$1.mp4"
)
mode=upload
case "${1:-}" in --check) mode=check; shift;; --delete) mode=delete; shift;; esac
id="${1:-}"; [[ "$id" =~ ^[0-9]{5}$ ]] || die "id must be five digits, got '${id}'"
case "$mode:$#" in check:1|check:2|delete:1|upload:2|upload:3) ;; *) die "wrong number of arguments for $mode (see --help)";; esac
if [ "$mode" = check ] && [ $# -eq 2 ] && [ ! -f "$2" ]; then die "no such file to compare: '$2'"; fi
case "$mode" in
  check)
    s="$(status_of "$id")"; echo "HEAD $BASE/animation/$id.mp4 -> $s"
    case "$s" in 200|404) ;; *) die "unexpected HEAD status $s" 4;; esac
    if [ $# -eq 2 ]; then verify "$id" "$2"; fi
    exit 0;;
  delete)
    code="$(api -o /dev/null -w '%{http_code}' -X DELETE "$BASE/animation/$id.mp4")" || die "DELETE request failed" 6
    [ "$code" = 200 ] || die "DELETE returned $code" 5
    s="$(status_of "$id")"; [ "$s" = 404 ] || die "after DELETE, HEAD returned $s (expected 404)" 5
    echo "deleted approved-videos/$id.mp4; HEAD now 404"; exit 0;;
esac
file="${2:-}"; replace="${3:-}"
[ -f "$file" ] || die "no such file: $file"
[ -z "$replace" ] || [ "$replace" = --replace ] || die "unknown option $replace"
[ "$(head -c 8 < "$file" | tail -c 4)" = ftyp ] || die "$file is not an MP4"
before="$(status_of "$id")"
case "$before" in
  404) echo "approved-videos/$id.mp4 is empty now; uploading $(wc -c < "$file" | tr -d " ") bytes";;
  200) [ -n "$replace" ] || die "approved-videos/$id.mp4 already exists; pass --replace to overwrite it" 3
       echo "replacing existing approved-videos/$id.mp4";;
  *) die "pre-check HEAD returned $before; nothing uploaded" 4;;
esac
q=""; [ -n "$replace" ] && q="?replace=1"
out="$(mktemp)"; trap 'rm -f "$out"' EXIT
code="$(api -o "$out" -w '%{http_code}' -X PUT -H "Content-Type: video/mp4" -H "X-Content-SHA256: $(sha "$file")" \
  --data-binary @"$file" "$BASE/animation/$id.mp4$q")" || die "upload request failed" 6
cat "$out"; echo
case "$code" in 200|201) ;; *) die "upload failed with HTTP $code" 5;; esac
verify "$id" "$file"
