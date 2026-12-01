#!/bin/bash
# Refuses to continue unless this checkout is clean and exactly origin/main.
# Deploy only merged code: a deploy from any other commit is overwritten by the next deploy of main.
# Ignored local files (site/wrangler.toml, .env) are allowed; any other untracked or modified file is not.
# Usage: tools/check-main.sh   (prints the validated full SHA on stdout)
set -eu
cd "$(dirname "$0")/.."
git fetch --quiet origin main
status="$(git status --porcelain --untracked-files=all)"   # fails the script if git status fails
if [ -n "$status" ]; then
  echo "Refusing to deploy: this checkout has uncommitted or untracked files:" >&2; echo "$status" >&2; exit 1
fi
head="$(git rev-parse HEAD)"; main="$(git rev-parse origin/main)"
if [ "$head" != "$main" ]; then
  echo "Refusing to deploy: HEAD $head is not origin/main $main. Merge the change, update this checkout, then deploy." >&2; exit 1
fi
echo "Deploying origin/main ${head:0:7}." >&2
echo "$head"   # stdout: the validated full SHA
