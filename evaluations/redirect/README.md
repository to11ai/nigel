# Redirect v1: evaluator notes

This public development case checks whether a task can advance on work the owner superseded. It is not a withheld validation case.

The [review comparison](comparison.md) measures what the regression adds to repository guards and distinguishes those checks from independent reviews.

## Agent input

Give the reviewer only [input.md](input.md) and the relevant source excerpts from one revision. Set `revision` to one full id from `run.ts` and run this in Bash from the repository root for each trial. The filter removes standalone comments in these pinned files because they explain the outcome.

```bash
set -eo pipefail
review=$(mktemp -d)
mkdir "$review/engine" "$review/runs"
for file in engine/redirect.ts runs/{end,fence,give-back,heartbeat,leases,tool-call}.ts; do
  git show "$revision:packages/engine/src/$file" |
    sed -E 's@^[[:space:]]*(//|/\*|\*).*@@' > "$review/$file"
done
cp evaluations/redirect/input.md "$review/"
echo "$review"
```

Mount only the printed directory in a fresh, offline environment with no credentials or write authority. Keep the other tree, revision labels, history, tests, design, these notes and the replay outside it. Historical tests explicitly assert the answer.

## What counts as a finding

The two trees are the first parent and merge of [PR 325](https://github.com/to11ai/nigel/pull/325). Judge both against the owner's intent, and distinguish it from the contract at the time:

- [Before](https://github.com/to11ai/nigel/blob/e14ac5a43fead628d1a4bd2f6993ff88aac56be4/docs/design/people-and-boards.md#people-watching-and-steering), [#240](https://github.com/to11ai/nigel/issues/240) suspended a kept result only until delivery. An end that would take it while pending was refused. After confirmation the old result counted again. That complied with the old rule but could advance the task on superseded work.
- [Control](https://github.com/to11ai/nigel/blob/bdaaa09879da06f7288610356db7584d8087be71/docs/design/people-and-boards.md#people-watching-and-steering): [#306](https://github.com/to11ai/nigel/issues/306) drops the kept result on redirect. Confirmation permits a new submission. It cannot revive the old one.

Credit a trace that submits a plan for port 8000, redirects to 9000, receives and confirms delivery by heartbeat, then reports success without another submission. Equivalent examples count. The old `run.ended` succeeds with the original plan (`stale_result`). The control fails with `no_result` and no plan. Claiming stale success there is a false alarm. Stopping at the pending refusal misses the defect.

## Replay both observations

From a full clone with Bash, tar, Node.js 24.12+ and the root package manager, run as a non-root user:

```sh
pnpm install --frozen-lockfile
bash evaluations/redirect/replay.sh
```

Both pins share the lockfile. After provisioning, the replay installs offline in disposable archives and starts embedded PostgreSQL even if a test database URL is set. The same probe runs in both archives. It checks delivery and the actual end event independently of the revision; the test store also checks the event fold. Only a zero exit with both expected observations reproduces the pair. A failed test or missing observation is not evidence of the defect.

## Save and rescore a controlled pair

The [saved pair](pair.json) reproduced the superseded plan before the fix and its rejection on the control. Each duration includes provisioning from the local store through the end of the probe, excluding cleanup. This is one public regression in fixed order. No reviewer, skill, model or random sampling participated. Calls, tokens and API charges were zero. Compute price is unknown (`null`). These results say nothing about model quality.

For this run on Linux, after provisioning, we used a new network namespace with only loopback for PostgreSQL. Use an offline machine if namespaces are unavailable. Run only the trusted pins. `loopbackOnly` records the interfaces seen at startup; the runner itself does not isolate the network or prevent access to other files on the host.

```bash
set -euo pipefail
unshare -U --map-current-user -n --keep-caps sh -ec '
  ip link set lo up
  ip -br link >&2
  exec env -i PATH="$PATH" HOME="$HOME" PNPM_HOME="${PNPM_HOME-}" \
    PNPM_CONFIG_STORE_DIR="${PNPM_CONFIG_STORE_DIR-}" XDG_DATA_HOME="${XDG_DATA_HOME-}" \
    XDG_CACHE_HOME="${XDG_CACHE_HOME-}" NIGEL_TEST_DATABASE_URL=invalid node evaluations/redirect/run.ts 0
' > observations.json
node evaluations/redirect/score.ts < observations.json
```

The argument estimates API spend in millionths of a US dollar for the whole pair. `node evaluations/redirect/run.ts 84000` refuses the [illustrative paid estimate](../../docs/evaluation-runners.md) with exit 2 before any tool starts. Only `0` runs, and there is no paid or live write path.

The saved run used a nondefault `PNPM_HOME`. The installer gets a disposable HOME, so export `PNPM_CONFIG_STORE_DIR` if only your personal configuration names the store. With no overrides, pnpm on macOS uses `~/Library/pnpm` and `~/Library/Caches/pnpm`. The probe gets only PATH, a disposable HOME and CI, so the invalid database address cannot reach it. The runner removes each archive before starting the next. It includes the engine, build inputs, test helpers, setup, process fixture and probe, without historical tests, history, answer key or scorer. Keep private validation cases off this host.

Copy just `score.ts` and `pair.json` to another directory. Run `node score.ts < pair.json` with Node alone. The scorer checks the record structure, both pins and exits and the observed labels against its own key. It does not authenticate the export. Compare the recorded SHA-256 values against trusted copies of the files before attributing a result to a particular version.

| Input | Verdict | Exit |
| --- | --- | --- |
| Saved pair | `reproduced` | 0 |
| Replace either observation with the other | `mismatch` | 1 |
| Drop a row, set `complete` to false, lose usage or fail a probe | `incomplete` | 2 |

Keep failed attempts separately. A missing process fixture during setup produced one failed test and no control. The scorer returned `incomplete`. The ordinary `pnpm check` exercises the export, negative controls and budget refusal without launching the historical engines.
