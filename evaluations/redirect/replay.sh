#!/usr/bin/env bash
set -euo pipefail

node evaluations/redirect/run.ts "${1-0}" "${@:2}" | node evaluations/redirect/score.ts
