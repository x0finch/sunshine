#!/usr/bin/env bash
# What a change passes before a session stops. CI runs this file too, and beside it what is
# too slow for here: the image build and the drills in a browser (apps/e2e).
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
  uv run pytest -q -p no:cacheprovider
}

typescript() {
  set -e
  pnpm install --frozen-lockfile --silent
  pnpm exec vp check
  pnpm -r typecheck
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
