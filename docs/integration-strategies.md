# Integrating parallel changes

**Keep strict updates. Give one reviewed PR at a time the final update against `main`.** Other authors can test and review in parallel. They gain little by racing to update every branch after each merge. In three busy PRs, checks after updates alone consumed 2,927 of 5,792 runner seconds. Some caught failures. That time is not all recoverable.

This is a research result for [#439](https://github.com/to11ai/nigel/issues/439), not a change in authority or enforcement. On 12 December 2026 the [active rules](https://api.github.com/repos/to11ai/nigel/rules/branches/main) required a PR and a strict `check`. The [workflow](https://github.com/to11ai/nigel/blob/2dd674b301e4de6e272723034dacdbbb7919019e/.github/workflows/check.yml) runs `pnpm check` on PRs and pushes to `main`. [#417](https://github.com/to11ai/nigel/issues/417) covers the cost of one run, including job layout and caching.

## Three PRs spent half their runner time checking updates

These are the three reported cases, selected for churn, not a random sample. A head is a distinct PR revision with a workflow run. An attempt includes a failed job even if a rerun passed. The last two columns count only heads that merged `main` cleanly into the previous checked head with no other edits.

| PR | Heads | Attempts | Runner seconds | Update-only heads | Their runner seconds, including retries |
| --- | ---: | ---: | ---: | ---: | ---: |
| [#472](https://github.com/to11ai/nigel/pull/472/commits) | 5 | 5 | 1,233 | 4 | 988 |
| [#475](https://github.com/to11ai/nigel/pull/475/commits) | 15 | 16 | 3,554 | 5 | 1,078 |
| [#510](https://github.com/to11ai/nigel/pull/510/commits) | 5 | 6 | 1,005 | 4 | 861 |
| Total | 25 | 27 | 5,792 | 13 | 2,927 |

For example, [#472's third run](https://github.com/to11ai/nigel/actions/runs/48980074811) started on head `ff22d1d` containing `c09ddfd`. At 13:32:13 UTC [another PR landed](https://github.com/to11ai/nigel/commit/259ed18). By the time the job passed at 13:34:50 the branch was behind. Its [next update failed](https://github.com/to11ai/nigel/actions/runs/48980539641). Conversely, [#475](https://github.com/to11ai/nigel/actions/runs/48983839244) and [#510](https://github.com/to11ai/nigel/actions/runs/48992136877) each failed then passed on a retry of the same head. Neither sequence alone identifies a cause.

To reproduce while Actions retains the data:

1. Use each PR's `head.ref` (`test/405-pure-startup`, `feat/401-ready-tickets`, `test/470-database-fixtures`, respectively). Under `repos/to11ai/nigel`, read [workflow runs](https://api.github.com/repos/to11ai/nigel/actions/runs?event=pull_request&branch=test%2F405-pure-startup&per_page=100) with `event=pull_request` and that branch. Keep `check.yml` runs whose `head_sha` belongs to the PR through its merge. Sort by creation time. Read [jobs](https://api.github.com/repos/to11ai/nigel/actions/runs/48992136877/jobs?filter=all) with `filter=all` for every run. Follow pagination and check attempt counts.
2. Sum job `completed_at − started_at` (median 226 s, range 144–283). From run creation to first job start took 2–4 s, median 3. To first job completion took 147–287 s, median 229. This measures available feedback, not when an author saw it. It excludes local work, push builds, review and repair. Billing, tokens, cache warmth and human interventions are unknown.
3. With full history and Git 2.55, require exactly two parents, the previous observed head and a commit on `git rev-list --first-parent 2dd674b`. Require `git merge-tree --write-tree HEAD^1 HEAD^2` at that revision to exit zero and print the tree from `git rev-parse HEAD^{tree}`. Exclude first observations, mixed edits and intervening commits. For example `cbe2941` includes a fix (`0257687`) since the previous CI head, so its time does not count as update-only.

## A clean merge can still break the command

In four disposable directories copy [ready.ts](https://github.com/to11ai/nigel/blob/2dd674b301e4de6e272723034dacdbbb7919019e/scripts/ready.ts#L349) and [ready.test.ts](https://github.com/to11ai/nigel/blob/2dd674b301e4de6e272723034dacdbbb7919019e/scripts/ready.test.ts#L357-L369) under `scripts/`. Use Node 26.13.1 and run `node --test scripts/*.test.ts` from each root. The tests replay data locally. This exercises the [root test task](../package.json), not the full engine suite.

- A changes `title: issue.title,` to `title: issue.title.normalize(),` in the result.
- B changes both occurrences of `Résumé` in the last test (input and expected pattern) to the literal source `Re\u0301sumé`. It checks that an accent written as a separate code point survives.

| Files relative to `2dd674b` | Passed | Exit | Seconds, one run |
| --- | ---: | ---: | ---: |
| Unchanged | 8 | 0 | 2.630 |
| A only | 8 | 0 | 2.577 |
| B only | 8 | 0 | 2.718 |
| A and B | 7 | 1 | 2.533 |

The combined test failed twice at the text assertion: A returned `é` (U+00E9) instead of `e` followed by U+0301. The two edits touch different files. Dropping either restores green, but B exposes the loss of the original spelling. If A lands first, automatically blaming the last PR would reject the test that found the defect. Preserve both revisions and the failure, then fix A before accepting the combination.

## Queues can run several proposed results at once

[pnpm's Rust workflow](https://github.com/pnpm/pnpm/blob/73aaea302e95ba41322b8a596713b7e963374919/.github/workflows/pacquet-ci.yml#L14-L50) forces the Rust suite for `merge_group` even when a PR could skip it. On 19 November three successful runs started within a second: [73aaea3](https://github.com/pnpm/pnpm/actions/runs/44609063515), [29cdf57](https://github.com/pnpm/pnpm/actions/runs/44609062880), [6e5607d](https://github.com/pnpm/pnpm/actions/runs/44609067203). Each after the first has the preceding commit as its parent. The same last PR [also passed on another prefix](https://github.com/pnpm/pnpm/actions/runs/44606715792). Parallel builds can save waiting while duplicating work.

[GitHub's queue examples](https://github.com/github/docs/blob/9fb65586695730468eb620cc391d312f00094793/content/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue.md#L32-L119) explain why: each build includes earlier entries. Removing one rebuilds affected successors. Build concurrency controls speculation. Grouping merges does not combine builds. Nigel lacks the required `merge_group` trigger. A serial queue and a speculative queue can use the same service.

Rust takes on more machinery. Its [CI](https://github.com/rust-lang/rust/blob/42f2ac587057071aca25e5d45838399db7eabfc1/.github/workflows/ci.yml#L1-L83) distinguishes PRs, trial builds and an automatic integration branch. One [successful auto build](https://github.com/rust-lang/rust/actions/runs/48999923616) tested a [rollup](https://github.com/rust-lang/rust/pull/167487). The [bors implementation](https://github.com/rust-lang/bors/blob/99faccf586cd03d091bf180c08621db7193183b1/src/bors/merge_queue.rs#L617-L680) checks approval and member revisions and [tests refusal to fast-forward behind main](https://github.com/rust-lang/bors/blob/99faccf586cd03d091bf180c08621db7193183b1/src/bors/merge_queue.rs#L1280-L1320). A rollup can amortize one run, but a red group needs smaller comparisons to isolate interactions. A separate privileged coordinator conflicts with [#390](https://github.com/to11ai/nigel/issues/390).

## The trade is waiting versus rebuilding

Model three compatible green PRs on the same base, in order A, B, C. Start the clock after their initial checks. Assume three free runners, fixed job lengths, no other writers, immediate updates and no failures. Charge 226 runner seconds and 229 seconds to feedback per additional build using the observed medians. These are illustrative CI costs, not measured savings.

| Strategy | Additional results tested | Extra runner seconds | Seconds until last result | Who recovers when the base changes? |
| --- | --- | ---: | ---: | --- |
| Strict, everyone updates immediately | AB and AC, then ABC | 678 | 458 | Both authors update, then C updates again. |
| Strict, one final update at a time | AB, then ABC | 452 | 458 | Only the next author updates. C waits for B. |
| Native queue, one build at a time | A, AB, ABC | 678 | 687 | The host reconstructs the next result. Authors handle conflicts. |
| Native queue, three speculative builds | A, AB, ABC together | 678 | 229 | The host rebuilds changed prefixes. Losing A costs up to two more jobs for B and BC. |

Including three initial checks and assuming three separate pushes to `main`, the model totals 1,808 runner seconds for strict turns and 2,034 for each alternative. A single grouped push instead of three would subtract 452 seconds from a queue's total. Local checks are separate. Every new contributor commit requires `pnpm check`. The [reference checkout](reference-checkout.md) measured 159.566 s cold versus 0.756 s for cached logs at a different revision. Neither predicts a changed tree.

Doing nothing keeps today's strict protection. The first row models one possible response to it. Accepting independent greens alone would cost zero extra jobs and miss the demonstrated failure. A local speculative AB can warn before A lands, but cannot replace the required check. If B fails only with A, block AB, keep A and B as controls and rebuild C without B. If A itself fails, discard both speculative results that include it.

Strict updates use portable Git operations and existing review practices, at the cost of manual turns and fresh reviews where required. Native queues remove some handoffs but tie landing to GitHub. Both expose documented, machine-readable revisions and job results. Git and REST return text or JSON, with no compile-time protection against confusing a PR head with a tested commit. The linked workflows demonstrate use, not adoption rates. No new SDK or model call is needed to compare IDs. Agent coordination and repair costs remain unmeasured.

For any strategy record the intended base, ordered heads, proposed merge SHA and tree, and checks with their attempts. [PR checkout uses the merge ref](https://github.com/github/docs/blob/9fb65586695730468eb620cc391d312f00094793/content/actions/reference/workflows-and-actions/events-that-trigger-workflows.md#L520-L540); the run's head alone cannot prove what ran. Recheck the exact result, dependencies, reviews, confirmations and merge authority before landing. A changed input invalidates the verdict. Missing evidence means unknown. Synchronize without force, reconsider dependent stacks and retain failures. A green job cannot lift a person's objection.

Defer a queue unless representative batches still spend more time waiting for final turns than the extra builds and recovery would cost. Maintainers would need to approve the trigger, rules and authority separately, verify every required result and preserve the [human merge boundary](roadmap.md#01-nigel-builds-nigel). Reject automation that cannot stop on a changed revision or objection. Keep strict updates as the fallback.
