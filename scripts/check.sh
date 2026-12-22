#!/usr/bin/env bash
# What a change passes before a session stops. CI runs this file too, and beside it what is
# too slow for here: tests/test_hosted_seller.py (over five minutes), the database suites,
# the image builds, the rehearsal and the browser drills (apps/e2e).
set -uo pipefail
cd "$(dirname "$0")/.."
logs=$(mktemp -d)

engine() {
  set -e
  cd apps/engine
  uv sync --frozen --quiet
  uv run ruff check .
  uv run ruff format --check .
  uv run mypy
  uv run pytest -q -p no:cacheprovider --ignore=tests/test_hosted_seller.py --ignore=tests/v3
  # The v3 engine confines package code, which takes root, as on its own machine.
  as_root=$([ "$(id -u)" = 0 ] || echo "sudo -n -E env PATH=$PATH")
  $as_root "$(command -v uv)" run --frozen pytest -q -p no:cacheprovider tests/v3
}

typescript() {
  set -e
  pnpm install --frozen-lockfile --silent
  pnpm exec vp check
  pnpm --filter @sunshine/signer typecheck
  pnpm --filter @sunshine/web typecheck
  for app in shared kit api console sign e2e; do
    pnpm --filter "@sunshine/$app" typecheck
  done
  pnpm --filter @sunshine/signer test
  pnpm --filter @sunshine/web test
  pnpm --filter @sunshine/shared test
  pnpm --filter @sunshine/api test
}

(engine) > "$logs/engine" 2>&1 &
engine_pid=$!
(typescript) > "$logs/typescript" 2>&1 &
typescript_pid=$!

failed=0
for side in engine typescript; do
  pid=${side}_pid
  if wait "${!pid}"; then
    echo "$side: passed"
  else
    failed=1
    echo "$side: FAILED"
    tail -n 60 "$logs/$side"
  fi
done
exit $failed
