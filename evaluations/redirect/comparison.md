# What the second check caught

Keep [both reviews](../../docs/roadmap.md#01-nigel-builds-nigel). Adding the redirect regression to the repository guards caught one missed defect on [this public pair](README.md#what-counts-as-a-finding). **No independent reviewer reports were available.** These checks exercise parts of Standards and Spec. They cannot tell us how often reviewers discover a defect without a test written for it. That part of [#444](https://github.com/to11ai/nigel/issues/444) remains open.

## The guards passed on both revisions

We held the Standards output fixed and compared it alone with its union with Spec. This isolates the added findings without assuming that a single reviewer given both assignments would behave like either one. For this measurement Standards means all 334 historical guard tests. Spec means one regression from the fix, run separately without the guard results. The [saved probe](pair.json) independently establishes what happened to the original plan. The old implementation met the old contract. We judge it against the owner's intent.

| Checks | Detected | Missed | False alarms | Precision | Known recall | Critical misses |
| --- | --- | --- | ---: | --- | --- | --- |
| Guards alone | None | `stale_result` | 0 | Undefined (0 reports) | 0/1 | Unknown severity |
| Guards plus regression | `stale_result` | None | 0 | 1/1 | 1/1 | 0 |

Only the regression flagged success after confirmation without resubmission. Neither check flagged the control. There were no shared findings or unexpected defects. The two runs per revision agreed. They give one known defect and one clean control, not four independent samples. Selection from the fix favors the regression. There is no sampling basis for a population interval or a policy change.

| Wall seconds in execution order, excluding install | Guards | Regression | Regression | Guards |
| --- | ---: | ---: | ---: | ---: |
| Before | 6.800 | 2.908 | 2.746 | 5.353 |
| Control | 6.593 | 2.649 | 2.601 | 5.554 |

Both the pilot and scored checks used zero model calls, tokens and API dollars. Compute price, investigation time and repair cost are unknown. Process time includes startup and is no substitute for those costs. No skills or models judged either tree.

## Reproduce the comparison offline

Use a provisioned full clone on an offline machine without credentials or write authority to external systems. We used Linux x64, Node 26.13.1, pnpm 11.29.0, Vitest 5.1.2, a populated local store and [loopback only](README.md#save-and-rescore-a-controlled-pair). Use the same store and cache settings with disposable HOME. No sampling or seed applies. Run from the root with Bash:

```bash
set -euo pipefail
node evaluations/redirect/score.ts < evaluations/redirect/pair.json
before=e14ac5a43fead628d1a4bd2f6993ff88aac56be4
fixed=bdaaa09879da06f7288610356db7584d8087be71
file=packages/engine/test/engine/redirect.test.ts
for rev in "$before" "$fixed"; do
  d=$(mktemp -d)
  git archive "$rev" | tar -xC "$d"
  git show "$fixed:$file" | sed '432,435c\
          yield* report(attempt, { state: "succeeded" })' > "$d/$file"
  (
    cd "$d"
    HOME="$d" pnpm install --offline --frozen-lockfile
    cd packages/engine
    for axis in guards spec spec guards; do
      args=(test/guards/)
      if [[ $axis == spec ]]; then
        args=(test/engine/redirect.test.ts -t 'leaves the run without a result once')
      fi
      echo "$rev $axis"
      time env -i PATH="$PATH" HOME="$d" CI=true node node_modules/vitest/vitest.mjs run "${args[@]}" || echo "exit $?"
    done
  )
  rm -rf "$d"
done
```

Inspect every result before scoring. The pilot used the unmodified fixed test on both trees. Twice on the old tree it stopped at `undefined` versus `{ queued: false }` before reading `run.ended`. Both controls passed. Exclude that inconclusive pair. The `sed` above removes only the return-value assertion from the archived test in both trees. The scored failures (exit 1) reached the event assertion: expected `failed`, received `succeeded`. Both controls passed with `failed` and `no_result`. All guard runs exited 0. A different failure, missing test or disagreement needs investigation, never automatic credit.

A separate reproduction during `pnpm check` was **incomplete**. The control's first guard run timed out at 5 s in `ways-in.test.ts:68` (333 passed, one timeout). The second passed. Neither a finding nor a clean pair follows from that run. The loop prints process exits and continues to collect evidence. Its own exit status is not a verdict.

## Score adjudicated findings

`node evaluations/redirect/compare.ts < evaluations/redirect/checks.json` rescores the [recorded observations](checks.json) with Node alone. To score a rerun, supply its own record instead. Preserve the two revision IDs in order. Use `checks` for executable checks, `fixture` for synthetic controls and `reviews` only for actual independent reports. The scorer trusts that attribution. Keep [trial metadata and sanitized evidence](../../docs/evaluation-runners.md#the-verdict-survives-without-a-provider) separately. Never supply the answer key to reviewers.

For each revision, a person groups equivalent claims by cause and rule across both reports. Use `stale_result` only for the [full trace](README.md#what-counts-as-a-finding). On the control this claim counts as a false alarm. Give other claims stable lowercase IDs and record `valid:id` only after independent confirmation, `false:id` after rejection. Leave `complete` false for any unresolved claim or failed review. An empty array means a completed check with no findings. Missing reports, conflicting labels or incomplete trials exit 2 without scores.

The scorer counts each ID once per revision. Shared IDs appear in `duplicates`. Precision includes confirmed unexpected defects in the numerator and every distinct claim in the denominator. Only the known defect contributes to recall. The [synthetic control](../../scripts/redirect.test.ts) exercises overlap, an unexpected defect and a false alarm. Its scores say nothing about reviewers.

Revisit when independent, matched Standards and Spec reports are available on defective and clean changes with blinded inputs, varied order, severity judgments and measured investigation and repair costs. Until then all reviewer metrics remain unknown.
