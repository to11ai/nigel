# Redirect v1: evaluator notes

This public development case checks whether a task can advance on work the owner superseded. It is not a withheld validation case.

## Agent input

Give the reviewer only [input.md](input.md) and the relevant source excerpts from one revision. Set `revision` to one full id from `replay.sh` and run this in Bash from the repository root for each trial. The filter removes standalone comments in these pinned files because they explain the outcome.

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
