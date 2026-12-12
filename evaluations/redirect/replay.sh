#!/usr/bin/env bash
set -euo pipefail

unset NIGEL_TEST_DATABASE_URL
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

replay() {
  local revision=$1 expected=$2 tree="$work/$1" observed
  mkdir "$tree"
  git archive "$revision" | tar -x -C "$tree"
  pnpm --dir "$tree" install --offline --frozen-lockfile
  cp evaluations/redirect/observe.ts "$tree/packages/engine/test/engine/history.test.ts"
  pnpm --dir "$tree" --filter @nigel/engine exec vitest run test/engine/history.test.ts
  observed=$(cat "$tree/packages/engine/observation")
  echo "$revision: $observed (expected $expected)"
  test "$observed" = "$expected"
}

replay e14ac5a43fead628d1a4bd2f6993ff88aac56be4 stale_result
replay bdaaa09879da06f7288610356db7584d8087be71 no_result
