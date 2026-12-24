#!/usr/bin/env bash
# What a change passes before a session stops. CI runs this file too, and beside it what is
# too slow for here: the image build and the drills in a browser (apps/e2e).
set -uo pipefail
cd "$(dirname "$0")/.."
logs=$(mktemp -d)

bun install --frozen-lockfile --silent || exit 1

code() {
  set -e
  bunx vp check
  bun run --filter '*' typecheck
}
shared() (cd packages/shared && bun run test)
api() (cd apps/api && bun run test)
engine() (cd apps/engine && bun run test)

pids=()
sides=(code shared api engine)
for side in "${sides[@]}"; do
  ("$side") > "$logs/$side" 2>&1 &
  pids+=($!)
done

failed=0
for i in "${!sides[@]}"; do
  side=${sides[$i]}
  if wait "${pids[$i]}"; then
    echo "$side: passed"
  else
    failed=1
    echo "$side: FAILED"
    tail -n 60 "$logs/$side"
  fi
done
exit $failed
