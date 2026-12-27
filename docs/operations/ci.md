# Investigate a CI result

The required check passed, but a comparison failed. First find out which revision each job tested and keep the first failure. A green head alone cannot show that two [changes work together](../integration-strategies.md#a-clean-merge-can-still-break-the-command).

## Identify the checked revision

1. Record the intended base, ordered heads, proposed merge commit and tree, and all checks with their attempts. Compare the merge's parents with the current base and head. [PR checkout uses the merge ref](https://github.com/github/docs/blob/9fb65586695730468eb620cc391d312f00094793/content/actions/reference/workflows-and-actions/events-that-trigger-workflows.md#L520-L540). A changed input invalidates the verdict. Missing evidence means unknown.
2. Read the [workflow](../../.github/workflows/check.yml) summary. `ordinary` runs lint, engine typechecking and engine tests; `root` runs the root script and definition tests. Together they cover the full local `pnpm check`. The required `check` verifies both jobs on the exact event commit, selection and any required `extended` result. Account for each exclusion. `Compare` jobs can disagree [in either direction](../ci-and-cache.md#the-parallel-jobs-gave-early-feedback-but-disagreed-with-check). A comparison cannot replace `check`. **A rerun cannot clear a failure or timeout**: `check` accepts only a run's first attempt. Keep the failed run and verify the [next genuine integration](../agents/issue-tracker.md#merge-eligibility), such as a reviewed fix or an update to a newer base. Investigate failures under the [merge eligibility rules](../agents/issue-tracker.md#merge-eligibility), even outside the required job.
3. Keep the original exit, revision and diagnostics private. Match `check-<run id>-<attempt>/check.json` to that checkout. If upload failed, look for the masked report in the `ordinary` log. If `ordinary` timed out, use a trusted checkout and `gh` with read access to run `node scripts/ci-progress.ts JOB` with the completed job's numeric ID. Compare the last observed work in each phase. A heartbeat alone does not mean the tests advanced. An expired log can leave only step times.
4. For the reviews a push needs, use [measurement](measurement.md) and the separate [verification input comparison](../design/review-verdict.md#verification-inputs) from the trusted base. A [matched fixture](attestation.md#advisory-actions-report) is not evidence about the PR. Before landing, recheck the exact result, dependencies, reviews, confirmations and [merge authority](../../AGENTS.md#commits-and-pull-requests). Synchronise without force and reconsider dependent stacks. A green job cannot lift a person's objection.

## Reproduce a failure locally

**Checks execute code from the checkout.** Use a disposable environment without credentials. Start with clean copies of the failing revision and its base, or both parents for a merge. Use the [pinned tools](dependencies.md), Git, FFmpeg and FFprobe. Run `pnpm install --frozen-lockfile` at each root. Keep the database, worker count and cache conditions comparable.

Follow [Development checks](../agents/development.md#select-and-verify-each-ticket) to save and compare private reports. Check Turbo's `Cached:` line. A hit replays old output, not a fresh test. If in doubt, run with an empty local cache. Keep that result separate from the [first observation](../design/implementation.md#testing).

If independent failures cause repeated pushes, try `pnpm check --continue` locally for diagnosis. Drop the flag if waiting for the remaining tasks costs more than a second diagnosis saves. Keep the ordinary check.

### Check an import change

Run these independently before editing, after saving and after repair. Read both outputs even if one fails. The guards name the import site and forbidden package. Biome needs the whole project: inspect `diagnostics` even on exit 0.

```sh
packages/engine/node_modules/.bin/vitest run --root packages/engine test/guards/one-module-per-library test/guards/no-undeclared-import
node_modules/.bin/biome lint --only=suspicious/noImportCycles --only=correctness/noPrivateImports --reporter=json --max-diagnostics=none .
```

Neither reports a lost caller. [Check removed bindings and intentional entry points](../dependency-checks.md#keep-product-rules-separate-from-reachability) by hand. The [isolated Knip trial](../dependency-checks.md#read-the-result-while-editing) is not a workspace dependency or a gate.

## Compare CI performance

To check the readers offline, run the following from the trusted checkout in Bash. Expect the [synthetic controls](../ci-reporting.md#controlled-replay-match-an-investigation-and-measure-recovery) to pass. The [cache fixture](../../scripts/fixtures/task-cache.ts) models permissions only. It neither enables shared caching nor qualifies results for reuse.

```bash
node --test scripts/ci-{baseline,history,progress,recommendations,trials,verdict}.test.ts
node --test scripts/task-cache.test.ts
```

For a real comparison, follow the [daily history procedure](../design/implementation.md#testing) with read-only Actions access and a private directory outside the checkout. Keep queue, first feedback, first-attempt verdict and availability separate. Count retries, cancellations and simultaneous jobs in runner work. A missing integration identity can leave [work per verified integration unknown](../ci-reporting.md#reproduce-the-day-while-actions-retains-the-evidence) even when the total is known.

Compare matched integrations, inventories and individual fault detections before citing savings. A [reference checkout](../reference-checkout.md) measures one revision. [Splitting the engine](../ci-partitions.md) added failures and [deferring media tests](../ci-and-cache.md#scheduling-the-media-journeys-missed-a-failure) hid one. Neither historical timings nor local cache hits justify a change in coverage, timeouts or gates.

## Check release evidence for 0.1

To rehearse the decision without GitHub or a release, run `node --test scripts/qualification.test.ts` in a trusted Git checkout. Expect the [controls](../../scripts/qualification.test.ts) to accept the matching fixture and reject a stale revision, unresolved incident or missing result.

For a real candidate, keep credentials and private records away from candidate code. Use a trusted checkout with the candidate in its history, matching scenarios and read-only Actions access. Prepare the **Candidate CI evidence** record in [Testing](../design/implementation.md#testing). Match the ordinary main push, full deterministic tag run, campaign, scheduled incident history, applicable authorised live results and final matched comparison to the candidate. A later pass does not clear a first failure. Stop on a gap, hold or unresolved incident.

Before running the [reader](../../scripts/qualification.ts), recheck the original evidence and maintainer approval independently. Supply the maintainer's digest of the whole private record through a trusted channel. Hashing a file from the candidate does not authenticate it.

`scope: ci-only` and `consistent: true` mean the supplied evidence agrees, not that a release is approved. Check that the record's `source` is `observed`. A `fixture` record can agree too, but never qualifies a candidate. Keep the [final comparison and 90-day masked report](https://github.com/to11ai/nigel/issues/936#issuecomment-7960466924) separate from synthetic controls. The [qualification action](../../scripts/qualification/action.yml) is not active. Activation, live trials and publishing need separate approval.

Check the [target milestone](../roadmap.md#milestones), [upgrade compatibility](upgrades.md#compatibility) and [real-account proof and human Fence](https://github.com/to11ai/nigel/issues/652) separately. The [release restrictions](../roadmap.md#not-decided-yet) still apply: neither a task branch nor a login reachable from a run may start or approve a release. Publication must record where the release was built.
