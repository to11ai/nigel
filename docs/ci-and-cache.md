# CI and cache measurements

For a current failure, [investigate the CI result](operations/ci.md). The [reporting cycle and trial results](ci-reporting.md) compare the historical measurements with the full check on 21 December 2026. Reproduce fault injections only in disposable checkouts at the named revisions, without credentials.

The original trial favoured keeping the [single job](https://github.com/to11ai/nigel/blob/2dd674b301e4de6e272723034dacdbbb7919019e/.github/workflows/check.yml), fresh embedded PostgreSQL and local-only Turbo cache. The hosted job missed the [provisional three-minute objective](https://github.com/to11ai/nigel/issues/390), but installation alone took six seconds. Sharing test results would also share trust across different runtimes. The strongest case for changing anything was to report independent failures together.

## Faster root replays did not shorten the check

Keep the root command unchanged. In [Compare root](https://github.com/to11ai/nigel/actions/runs/50784577249/job/156719299476), Node reported 178 seconds for 413 script tests inside a 197-second step. One [check-report case](../scripts/check-report.test.ts) took 66 seconds: `compare the first failure with checks of clean revisions`. Files run concurrently, so those 66 seconds need not translate into 66 seconds of waiting. The subsequent CLI ran 24 definition cases. This hosted observation motivated the trial and is outside the sample.

### Two local pairs on 21 December 2026

On [f200ca24](https://github.com/to11ai/nigel/commit/f200ca24bc5b48b15203370aa0018e90672723da), set `env.NODE_COMPILE_CACHE = join(cwd, '.turbo', 'compile')` immediately after `checkout(t)` in just that case for the candidate. It lets child processes reuse compiled code within one disposable checkout. Every check, assertion and Git operation still runs. The control has no such assignment.

Run `node scripts/check-report.ts --json` to completion each time, in table order, on one four-CPU Linux x64 machine with Node 26.15.1, pnpm 11.29.0, the same installed dependencies and four Vitest workers. Start with empty `.turbo/cache` and `packages/engine/node_modules/.vite` directories. All four Turbo tasks missed each time. A separate pilot with `TURBO_CACHE=local:w` failed: the override reached nested Turbo and replaced the cache miss that the Actions progress test expects with a bypass. The same test failed with that override on the untouched base and passed without it. Exclude the pilot from the pairs.

Seconds from the Node results, Turbo task intervals and whole check report. Root includes the scripts, CLI and command overhead. Engine ran alongside root and finished last every time. Do not add those columns.

| Run | Replay case | All scripts | Root | Engine | Full check |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 control | 89.8 | 264.9 | 295.5 | 376.5 | 377.3 |
| 1 candidate | 84.4 | 266.5 | 298.7 | 387.1 | 387.9 |
| 2 control | 91.4 | 273.3 | 305.5 | 384.1 | 384.9 |
| 2 candidate | 86.2 | 266.4 | 300.1 | 390.0 | 390.8 |

Both sides passed twice. The replay saved about five seconds each time, but root moved in opposite directions. Median full time rose from 381.1 to 389.3 seconds. Nearest-rank p95 was simply each side's slower run. Lint finished first in 2.9 and 3.1 seconds for control, 2.8 and 2.6 for candidate. These local observations establish neither a tail estimate nor a causal effect on engine time. The [matched trial reader](design/implementation.md#testing) returned `inconclusive`: the local runner has no hosted class or Actions runs. Hosted feedback, availability and total runner seconds per verified integration remain unknown.

### Faults and inventory

Pin the unique script titles from the [same revision's root log](https://github.com/to11ai/nigel/actions/runs/50785686986/job/156723123643), the `.nigel/tests` basenames and the file and full name from `pnpm --filter @nigel/engine exec vitest list --no-staticParse --json --no-cache`. Compare with Node results before the recap, CLI case lines and, on both sides, a temporary Vitest `onTestRunEnd` observer recording each module's `children.allTests()` names and states. All four timed runs matched all 423 scripts, 24 definitions and 4,309 engine cases exactly.

Three further control/candidate pairs each failed the full check on both sides. Neither side lost a detection or added a duplicate or unexpected case. Keep the missing cases visible even when both sides omit them.

- Expect `regression` instead of `integration_conflict` in the replay's final JSON comparison. Only that script failed. The root command's `&&` prevented all 24 definitions from running. The candidate's compile directory disappeared with the failed fixture.
- Expect `cancelled` in `small.yaml`. The CLI rejected the schema before running any definition. The same 25 factory conformance and two factory review cases also rejected that suite on both sides.
- To exercise an actual case mismatch separately, omit `outcome` from the expected path of `small` instead. All 4,756 cases ran. Only `small` failed, at entry 16.

### Where the time went on the next revision

[bd2327cb](https://github.com/to11ai/nigel/actions/runs/50792136402/job/156744746435) added 14 script tests, bringing the total to 437. It changed neither the replay nor the definition suite. Keep this diagnostic separate: one run per side of the replay alone and then `nigel test .nigel`, without concurrent engine tests. Times below are control / candidate in seconds.

- The replay took 56.29 / 47.36. Creating the Git fixture took 0.028 / 0.030. All 33 reporter and 64 classifier launches together spent 5.55 / 2.74 starting Node and loading modules, measured with `performance.now()` at the first statement after imports in each child. The remaining 50.71 / 44.59 includes nested pnpm and Turbo work, Git changes, assertions and cleanup. The two runs used distinct temporary checkouts and removed them both.
- The CLI took 0.76 / 0.75 through imports and 0.47 / 0.48 more to enter `runSuite`. Starting PostgreSQL, migrating and applying the definition took 0.98 / 0.90 until the first `runCase`. The 24 calls including case cleanup took 17.65 / 17.39. Closing the suite took 0.08 / 0.07. Neither run left a suite directory. In a separate interruption during the first case, SIGTERM returned 143, stopped the observed server and removed its directory.

## Restoring dependencies saved about a second locally

Keep the cold frozen install. In two historical pairs at [f200ca24](https://github.com/to11ai/nigel/commit/f200ca24bc5b48b15203370aa0018e90672723da), restoring the pnpm store shortened the install command by 4.61 and 5.18 seconds. After copying, verifying and unpacking, dependency setup saved **0.83 and 1.38 seconds excluding seed costs**. In a separate seed measurement at the same revision, compression and hashing alone cost 4.84 seconds, more than both savings together.

Seconds in execution order on one four-CPU Debian 13.8 x64 orb, Node 26.15.1, pnpm 11.29.0. Prep includes local checkout, input and runtime checks. Media covers only the version probes for preinstalled FFmpeg and FFprobe 7.1.6. Cleanup includes saving evidence and removing the checkout, home, store and any transferred archive. Phase differences use millisecond readings. Totals use elapsed time before rounding.

| Run | Prep | Media | Copy | SHA-256 | Unpack | Install | Full check | Cleanup | Total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Cold 1 | 0.89 | 0.14 | – | – | – | 12.267 | 452.13 | 0.66 | 466.08 |
| Warm 1 | 0.90 | 0.13 | 0.471 | 0.465 | 2.846 | 7.658 | 436.58 | 0.76 | 449.82 |
| Cold 2 | 0.92 | 0.15 | – | – | – | 12.344 | 430.14 | 0.73 | 444.28 |
| Warm 2 | 0.87 | 0.13 | 0.396 | 0.468 | 2.940 | 7.161 | 432.19 | 0.77 | 444.92 |

Both sides passed twice. Cold took 910.36 seconds in total and warm took 894.75 excluding seed costs. Of that difference, 13.50 seconds came from the checks themselves. The cold checks alone varied by 21.99 seconds, and the second warm run finished later than its control. Two pairs on one revision cannot establish a verdict improvement or a tail latency.

We lack [matched hosted trials](design/implementation.md#testing) of dependency restoration with network transfer, writer provenance, queues, misses, cancellations and work across all jobs. Hosted savings per verified integration remain unknown.

### How to reproduce the disposable comparison

1. At the pinned revision, seed a private empty store with `pnpm install --frozen-lockfile --fetch-retries=0 --store-dir=PATH`. Archive only that store with tar and `zstd -1 -T1`. Keep its SHA-256 separately before any transfer.
2. For each row start with a fresh clone, empty home and no installed modules or Turbo results. Match OS, architecture, Node, pnpm, both manifests, workspace rules and lockfile to the seed. Only accept the local seed's regular file. Copy without reflinks, check the copy against the original digest **before extraction**, then unpack into the empty job directory. Cold starts with no store. Run the same frozen command either way. Every timed install checked 257 lock entries online. Cold downloaded all 177 packages. Warm reused all 177 with zero package downloads.
3. In each disposable clone append `['json', { outputFile: '.turbo/results.json' }]` to the existing Vitest reporters. Run `node scripts/check-report.ts --json` with fresh embedded PostgreSQL and the default four Vitest workers. The identical reporter edit marks the reports dirty. Compare sorted Node pass names without times, definition `pass:` names and Vitest file plus full case names, checking outcomes and duplicates separately.

All four Turbo task hashes matched across the four timing runs, all missed locally and remote caching stayed disabled. Each ran the same 4,756 cases at that revision: 423 root tests, 24 definition cases and 4,309 engine tests in 219 files, without skips or duplicates.

### Rejected entries still exposed a real failure

In disposable copies, change the API's `wrong_origin` response from 403 to 401. Reject a missing entry or changed lockfile (append a comment) before copying. Truncate a transferred copy by one byte and reject it on digest mismatch before unpacking.

Test the source separately. A missing file could look like a rejected source, so repeat with a fresh seed and two distinct regular files. Check both with `stat`, SHA-256 and `cmp` before offering the alternate path. Both held the same 471,001,847 bytes. The alternate passed the file checks but failed the path comparison before transfer. The allowed path with the same digest restored all 177 packages. This tests a local allowlist only.

In this separate probe the frozen seed install including pnpm bootstrap took 17.955 seconds, compression 4.341 and hashing 0.498. An offline install with an empty store and home failed in 1.162 seconds for missing packages and metadata. Removing the seed and offline control took 0.874 seconds, deleting both archives 0.128 and removing the private pnpm copy 0.035. These measurements do not enter the timing pairs.

Each rejection started a fresh frozen install with 177 downloads and zero reuse. `pnpm --filter @nigel/engine test test/api/health.test.ts` ran all 21 cases each time, including on the allowed restore. Only `checks Host and Origin before credentials on every route` failed, with the expected 401 versus 403 diagnostic.

After the timing pairs, run the full check with the same fault once cold and once with a verified restore. Both ran all 4,756 cases and exited 1. Both caught exactly the same two failures: the Host and Origin case and the authenticated reads case in `test/local/api.test.ts`. No failure disappeared. The [failure classifier](operations/test-runs.md#compare-clean-revisions) was inconclusive on the edited checkouts. The comparison uses the actual case results and diagnostics, not a classification of clean commits.

## The 62-second setup delay came from media resolution

The [database comparison on 21 December](https://github.com/to11ai/nigel/actions/runs/50760033424/job/156636866262) spent 62 seconds resolving factory packages. APT reported 5,320 kB of signed index updates in 59 seconds, with progress through the last fetch. Even a media cache hit needs those indexes to [verify the packages](design/implementation.md#testing). The [ordinary job](https://github.com/to11ai/nigel/actions/runs/50760033424/job/156636866298) took five seconds to resolve them and [affected](https://github.com/to11ai/nigel/actions/runs/50760033424/job/156636866266) took four on the same first attempt. The logs do not explain why the fetch rates differed.

The database job ran for **384 seconds** (08:26:35 to 08:32:59 UTC). Its steps spanned 380 seconds, with one second before the first step and three after the last. Read job and step boundaries with `gh api repos/to11ai/nigel/actions/jobs/156636866262` and use the job log for intervals **within** steps:

| Interval | Seconds | What ran |
| --- | ---: | --- |
| Before first step | 1 | No step attribution |
| Runner, checkout and pnpm setup | 7 | Before media resolution |
| Resolve factory packages | 62 | Refresh indexes and compute the package list |
| Set up Node and restore media | 2 | 66,334,796 bytes, 1.40 s from hit to restored |
| Install verified factory packages | 8 | 81 copies and hash checks in about 0.36 s from reuse notice to last OK, then APT without downloads and tool probes |
| Frozen dependency install | 8 | 177 downloaded, zero reused. The media store is separate. |
| Database tests | 292 | Engine project only |
| Record result and clean up | 1 | Through the last step |
| After last step | 3 | No step attribution |
| Total | 384 | Job start to finish, excluding queue |

## The parallel jobs gave early feedback but disagreed with check

At these revisions `check` ran the full `pnpm check` itself. On two of the three [#1052](https://github.com/to11ai/nigel/pull/1052) revisions the database job failed while `check` passed. An earlier main run disagreed in the other direction. These are differences in observed failures. Neither a coverage omission nor a common cause is established. The [comparison](design/implementation.md#testing) remains advisory. No change to protection or merge authority follows from these results.

### All three PR runs and the landing on 17 December 2026

Each row pairs jobs in one `check.yml` run, attempt 1, with no retries. To reproduce, read the linked run's Actions jobs and steps with the [baseline command](#hosted-feedback-and-runner-use). Match `check-<run>-1/check.json`'s integration to the checked-out commit, then compare its Git tree and ordered PR parents with the verdict log and the report's base and head. On push compare the previous and pushed commits instead. The last PR merge and the main push share tree `98907a56`, not a commit. All five matrix parts reported on each run. Affected deferred to full projects on all three PRs (211/211, 212/212, 212/212 files). Main explicitly excluded it as PR-only. No expected jobs were missing.

Times are seconds. Queue runs from creation to job start (check / range across parallel inputs including affected). Each side's elapsed times start at its own first job start. Feedback ends at the first verification step completion, excluding affected deferrals. Inputs end at the last parallel input job finish. Verdict ends at job completion, including cleanup. Work sums job durations, including affected and the verdict on the parallel side.

| Run and integration | Queue | Feedback check / parallel | Inputs | Verdict check / parallel | Work check / parallel | Result check / parallel |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| [PR 3a4f3f55](https://github.com/to11ai/nigel/actions/runs/50019239070) | 4 / 4–20 | 597 / 23 | 437 | 600 / 620 | 600 / 834 | pass / fail |
| [PR 905b97aa](https://github.com/to11ai/nigel/actions/runs/50028488709) | 4 / 3–24 | 510 / 40 | 428 | 514 / 526 | 514 / 804 | pass / fail |
| [PR 1bd78290](https://github.com/to11ai/nigel/actions/runs/50048869403) | 12 / 4–8 | 586 / 39 | 390 | 589 / 614 | 589 / 743 | pass / pass |
| [main ad985971](https://github.com/to11ai/nigel/actions/runs/50050976977) | 4 / 4 | 400 / 32 | 343 | 403 / 413 | 403 / 666 | pass / pass |

The [targets](https://github.com/to11ai/nigel/issues/936) are feedback within 60 s and a required verdict at 180 s median, 300 s p95. The first parallel checks met 60 s, but neither database failure surfaced that early. PR median / nearest-rank p95 was 589 / 600 s for `check` and 428 / 437 s even just for parallel inputs. The actual advisory verdict (614 / 620 s) waits for `check` too. It started 3, 3 and 8 s after `check` finished. This does not measure a standalone replacement. Parallel jobs added 2,381 runner seconds to 1,703 for `check` (4,084 together). Three revisions of one PR cannot establish typical latency or tail reliability. The ten-minute job limit is unchanged.

### A separate PR failed only in the required job

On [#1058, attempt 1](https://github.com/to11ai/nigel/actions/runs/50053931184), the [required check](https://github.com/to11ai/nigel/actions/runs/50053931184/job/154307168940) exited 1 in the engine tests. Its report recorded one failed case, `-362434757_19` in factory conformance (9,557 ms). The [parallel verdict](https://github.com/to11ai/nigel/actions/runs/50053931184/job/154312962218) passed on the same merge `9b7312d0` (base `ad985971`, head `e83cf3d6`, tree `dc1b7d16`). All expected jobs reported. Affected deferred all 212 files to the full projects. The eligibility reader blocked the PR. The report does not identify the failing assertion. [#1056](https://github.com/to11ai/nigel/issues/1056) investigates the failure.

Keep this observation outside the #1052 sample. The required job queued for 4 s and ran for 554 s. Parallel inputs queued for 3–8 s and finished in 361 s from first start. The advisory verdict took 565 s from that start, including the wait for `check`. Parallel jobs consumed another 712 runner seconds.

### Failure and rollback controls

- On the first PR revision the [four-round conflict case](https://github.com/to11ai/nigel/actions/runs/50019239070/job/154188174282) did not reach the expected state. On the second the [one-millisecond renewal case](https://github.com/to11ai/nigel/actions/runs/50028488709/job/154219814389) saw 1000, 1501, 1502, missing 1500. Both database failures reached the aggregate despite green workflow conclusions. The third revision clears neither observation.
- Two historical controls predate smoke. On [main a4dd6a16](https://github.com/to11ai/nigel/actions/runs/50043095223) `check` recorded four failed engine cases and the parallel verdict passed. On [#1043's run](https://github.com/to11ai/nigel/actions/runs/49935809885/job/153910862787) `check` passed but affected failed before selection: merge `69747c69` had first parent `39ab7cb0`, not event base `52497181`. There was no aggregate yet. Exclude that stale pair from timings. The current verdict rejects mismatched parents. It does not repair selection.
- Local fault injections on `ad985971` held the fake turn for 21 virtual seconds before asking or before submitting in the delayed clock case. With `CI=true`, the filtered engine test both with and without `--project database` failed at `execution.ts:225:5` in each fault, with one session. `initial` ended at `run.tools` without a delayed read. `completion` ended at `steering.delivered` with a 4,000 ms read. Both unheld controls passed quietly. These are targeted controls, not hosted fault runs. The split emits timing lines but does not itself upload the [masked check report](../scripts/check-report.ts).
- [Verdict tests](../scripts/ci-verdict.test.ts) reject missing, skipped, cancelled, failed, stale and retried inputs and require a reason for the push exclusion. For rollback, replay the [eligibility fixture](../scripts/eligibility.test.ts) with the second PR integration's pins and synthetic confirmations. With or without a green `Compare verdict`, a failed `check` blocked. Advisory alone was unknown. Removing all comparison contexts left a successful `check` eligible only with matching independent evidence. Changing base, head, merge or tree individually made it unknown. This exercises the reader, not live protection. No switch needs reverting.

## Hosted feedback and runner use

On 14 December 2026 UTC, **none of 193 observed PR results arrived within 60 seconds**. The first attempt reached a verdict in 330 seconds at the median and 394 at p95, against advisory targets of 180 and 300. The median queue added only three seconds. These step records cannot tell us when a failure first appeared in a live log or when an author saw it.

Run `node scripts/ci-baseline.ts 2026-12-14` from the repository with `gh` signed in while Actions retains the [records](https://api.github.com/repos/to11ai/nigel/actions/workflows/check.yml/runs?created=2026-12-14). Unlike the [three selected PRs](integration-strategies.md#three-prs-spent-half-their-runner-time-checking-updates), this includes every `check.yml` run created that day. Cells give **sample size, median / p95 in seconds** using the [hosted baseline definitions](design/implementation.md#testing).

| Group | Queue | First feedback | Verdict | Runner time per run | Total runner seconds | Retries (seconds included) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Ordinary PR | 194, 3 / 4 | 193, 328 / 389 | 193, 330 / 394 | 194, 337 / 400 | 64,909 | 5 (1,645) |
| Push to `main` | 55, 3 / 4 | 55, 322 / 377 | 55, 325 / 379 | 55, 325 / 379 | 17,609 | 0 (0) |

First attempts failed on 29 PR runs and six pushes. [One cancelled PR attempt](https://github.com/to11ai/nigel/actions/runs/49393432757/attempts/1) used 615 runner seconds without a result. Its successful retry added 410 seconds. No extended job ran, so extended timing and cost are unavailable. Runner seconds measure work, not billing.

## The check took 168 of 186 seconds

On 12 December 2026, [main at 2dd674b](https://github.com/to11ai/nigel/actions/runs/49031276043) ran the same four tasks as the local trials. Node 24.22.3 downloaded all 73 packages. Turbo missed four times. The eight root tests and 3,051 engine tests in 135 files passed. Vitest took 165.50 s inside `pnpm check`. Even a free install would leave 180 s before any cache transfer.

Seconds from the Actions jobs API (`gh api repos/to11ai/nigel/actions/runs/RUN/jobs`). Queue runs from job creation to start, setup from start to the check step, including install. Job includes cleanup, excludes queue. Workflow creation to completion adds scheduling overhead. The other pushes show variation only: all include [the fixture change](https://github.com/to11ai/nigel/pull/510), but their suites differ. The [older baseline](reference-checkout.md) predates template copies and the pure project.

| Main push | Queue | Setup | Install within setup | Check | Job |
| --- | ---: | ---: | ---: | ---: | ---: |
| [2dd674b](https://github.com/to11ai/nigel/actions/runs/49031276043) | 3 | 12 | 6 | 168 | 182 |
| [9e51f9e](https://github.com/to11ai/nigel/actions/runs/49020025424) | 3 | 13 | 6 | 169 | 186 |
| [0b3a83e](https://github.com/to11ai/nigel/actions/runs/49018322818) | 2 | 16 | 8 | 190 | 209 |
| [549a985](https://github.com/to11ai/nigel/actions/runs/49016517288) | 3 | 26 | 9 | 177 | 205 |
| [f441308](https://github.com/to11ai/nigel/actions/runs/48993860245) | 3 | 17 | 9 | 176 | 196 |
| [1a31425](https://github.com/to11ai/nigel/actions/runs/48992912228) | 4 | 28 | 6 | 105 | 137 |

Three hosted jobs at the measured revision's rates would spend 36 setup seconds instead of 12. With three slots and equal queues, work starts after 3 s. With one slot, later jobs also wait for preceding jobs to finish. Each job still needs cleanup. An aggregate job would have its own wait. These are scenarios, not observations of extra runners. No experimental workflow ran.

## Both same-machine splits failed

I used one Linux x86-64 orb (Debian 13.8, four vCPUs, 7.8 GiB RAM, Node 26.13.1, pnpm 11.29.0) at `2dd674b301e4de6e272723034dacdbbb7919019e`. Install once with `pnpm install --frozen-lockfile`, unset both `NIGEL_TEST_DATABASE_*` variables and leave worker counts at their defaults. Use `/usr/bin/time -f '%e %U %S %x'` per command through exit. Seconds below exclude installation and queues. Work sums command wall times; CPU sums user and system time. The longest parallel command approximates elapsed time.

| Trial in run order | Longest | Work | CPU | Result |
| --- | ---: | ---: | ---: | --- |
| `pnpm check`, empty `TURBO_CACHE_DIR` | 142.77 | 142.77 | 388.89 | All passed |
| Immediate repeat | 0.85 | 0.85 | 0.94 | Four hits |
| Three concurrent commands | 133.76 | 192.21 | 411.69 | Pure and database failed |
| `pnpm check --force` | 139.57 | 139.57 | 392.58 | All passed |
| Immediate ordinary repeat | 0.82 | 0.82 | 0.92 | Four hits |
| Three concurrent commands | 129.54 | 185.92 | 402.53 | Pure failed |

Start these together and retain **every** exit code. Static checks took 11.37/10.94 s, pure 47.08/45.44 s, database 133.76/129.54 s. The [two projects](https://github.com/to11ai/nigel/blob/2dd674b301e4de6e272723034dacdbbb7919019e/packages/engine/vitest.config.ts) accounted for 1,945 + 1,106 tests in 75 + 60 files. Only the database project started PostgreSQL.

```sh
pnpm exec turbo run lint typecheck '//#test' --force
pnpm --filter @nigel/engine test --project pure
pnpm --filter @nigel/engine test --project database
```

`ways-in.test.ts:77` hit its 5 s timeout twice. The first database run saw no output events where `runner.test.ts:1557` expected three. The second pure run also took 10,017 ms against the 10,000 ms limit in `scale.test.ts:54`. The later database pass does not clear the first failure. These trials show a risk under contention, not its cause. Other short probes shared the orb during the first baseline. Two pairs cannot estimate a failure rate or tail latency.

In a second clone at the same revision, each command passed alone: 6.00 s static, 30.82 s pure and 115.53 s database. On three identical idle machines that suggests 115.53 s elapsed for 152.35 s of work before setup. At 12 s setup per machine the split would consume 188.35 runner seconds versus 151.57 for the forced check plus one setup, before cleanup. This combines local timings with a hosted setup assumption to price duplication, not to predict hosted speed. The commands alone do not satisfy [the required `pnpm check`](design/implementation.md#testing). Any split would need one verdict rejecting missing, cancelled or failed parts.

## One job can report independent faults

In `scripts/ready.test.ts`, insert `export const feedbackProbe:number = 'probe'` after the imports and change the first expected `blocked` to `ready`. Time the static command alone with a foreground line reader on combined stdout and stderr, starting immediately before launch. Record the first file-specific format diagnostic, failing test name and TS2322, not task startup. One trial each, seconds:

| Execution | Format | Assertion | Type | Exit |
| --- | ---: | ---: | ---: | --- |
| Turbo default | 2.61 | Missing | Missing | 1 at 3.35 |
| Same with `--continue` | 2.37 | 4.32 | 5.94 | 1 at 6.09 |
| Concurrent `pnpm lint`, `pnpm test`, `pnpm --filter @nigel/engine typecheck` | 1.48 | 3.71 | 5.45 | All 1 by 5.57 |

This measures delivery to the command reader, not hosted notification or human response. [Turbo's continuation modes](https://github.com/vercel/turborepo/blob/c5ec6b7daecd18283bd3a931ff297f4dafcf3b71/apps/docs/content/docs/reference/run.mdx#L161-L175) matter: plain `--continue` also runs failed tasks' dependents. These tasks have no such edges. Continuing a full check could keep the database suite busy long after a decisive failure. The static trial excludes that cost.

## Keeping PostgreSQL alive cost about three seconds more

Run `pnpm --filter @nigel/engine test test/store/database.test.ts -t '^(?!.*the test server)'`. Start one disposable server with [startServer](https://github.com/to11ai/nigel/blob/2dd674b301e4de6e272723034dacdbbb7919019e/packages/engine/test/setup/database.ts#L35-L116), await each child asynchronously and stop the server in `finally`. Set `NIGEL_TEST_DATABASE_URL` to its address only for the two middle runs. The same 23 tests passed each time:

| Embedded | Kept | Kept | Embedded |
| ---: | ---: | ---: | ---: |
| 8.17 s | 11.16 s | 11.29 s | 8.24 s |

The kept server even got its 0.66 s startup free. It migrates each database, cannot serve concurrent runs that reset the same role, and omits embedded-only checks. The filter excludes those checks on both sides. An earlier synchronous driver stalled on the second kept run and was stopped after 76 s (other trials 8.18, 11.02 and 7.91 s). That driver blocked the parent event loop. The stall's cause is unknown. This sample covers one file only.

## Scheduling the media journeys missed a failure

**Reject this partition.** A fault in the PostgreSQL thread reader failed the video conversion case in the full run. The proposed schedule omitted it despite a direct import of the changed file. Three other cases caught the same injection, so comparing only the two failing exits would have hidden the miss. Keep the complete PR check, including all five media journeys, the affected candidates and every mandatory case. Any coverage change needs separate human approval.

These historical comparisons used `f200ca24` with the [database shadow command](operations/test-runs.md#compare-database-selections) added. They cannot verify a later integration. Each row ran all 219 engine files, then the candidate on the same input, with Node 26.15.1, Vitest 5.1.2, four workers, no Vitest cache and fresh embedded PostgreSQL on one Linux x64 orb. The full run had 4,309 cases: 2,308 pure and 2,001 database (1,663 mandatory, 333 affected, five scheduled). Times in seconds include setup and teardown. Work sums both sequential runs.

| Input | Candidate cases | Full | Candidate | Full minus candidate | Work | Failures full / candidate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Transcript 1 | 4,183 | 308.670 | 312.582 | −3.912 | 621.252 | 0 / 0 |
| Transcript 2 | 4,183 | 307.944 | 305.670 | 2.274 | 613.614 | 0 / 0 |
| Thread read | 4,290 | 311.507 | 307.342 | 4.165 | 618.849 | 4 / 3 |
| Migration lock | 4,280 | 317.095 | 315.858 | 1.237 | 632.953 | 1 / 1 |

Both timing pairs increased the repeated prefix in `test/runner/transcripts.test.ts` from 32,768 to 32,769 characters. The candidate kept that file, all 118 mandatory or mixed files and all 89 pure files. The 126 omissions match the [reviewed cases](../scripts/database-inventory.json) in 11 whole files: `api/content` (7), CLI `answer` (12), `download` (32), `retry` (8), `show` (13), `wait` (17), `walk` (18), `runner/timings` (7) and `setup/timing` (7) had no import path. The schedule deferred CLI `content-factory` (2) and `video-converter` (3). Across both pairs the candidate took 618.252 s against 616.614 s full, 1.638 s more. Two opposite differences cannot establish a speedup, a tail or hosted runner savings.

Each fault started from the original input. In `src/store/thread.ts`, excluding `artifact.added` rows with a `path` ending in `.mp4` from `rowsAfter` left one of two attachments in `video-converter without a harness: conversion`. Both runs failed the two runner artifact transports and the run tool's file replacement case. The candidate omitted only the media journeys and the two timing files.

In `src/store/migrate.ts`, replacing `pg_advisory_xact_lock` with `pg_try_advisory_xact_lock` without checking its answer let two migrations race. Both runs failed the concurrent migration case with PostgreSQL 23505. This selection also omitted `api/content` and `runner/transcripts`. No pair had unexpected, duplicate or missing cases beyond its declared omissions. These injections do not establish detection for the other deferred cases or for dependencies the import graph cannot see.

## Local results do not establish equivalence across machines

The first local frozen install downloaded 73 packages (pnpm reported 9.6 s). The second clone's `pnpm install --offline --frozen-lockfile` reused all 73 (847 ms reported by pnpm). This changes network mode and excludes cache transfer. It measures local provisioning, not a hosted saving.

The [task inputs](https://github.com/to11ai/nigel/blob/2dd674b301e4de6e272723034dacdbbb7919019e/turbo.json) gave the **same four keys** locally and in the hosted log despite Node 26 versus 24. For example the engine test key was `173b1897940460ba` in both. Matching keys cannot certify the runtime, installed native binaries or server state. A replay prints old test counts and durations. Read `Cached:` before attributing a result to this run.

In a disposable clone, compare `pnpm check --dry=json` task hashes with clean inputs, change one input at a time and restore it. Run the named file with `pnpm --filter @nigel/engine test` regardless of the prediction.

| Change | Engine test key | Fresh observation |
| --- | --- | --- |
| Reverse `byCodeUnit` in `src/store/canonical.ts`, read through `src/store/hash.ts` | `910e9b2517ec7ec1` | `test/store/hash.test.ts` failed the event hash, five tests passed |
| Drop `--frozen-lockfile` from the workflow text without executing it | `752ca0b6401de2e4` | `test/guards/workflow.test.ts` named line 23, one failed and 95 passed |

Both edits invalidated lint and retained the root test hit. Only the first invalidated typechecking. These two caught faults do not prove complete inputs. Even an unrelated edit inside the engine package can invalidate the entire suite.

For a writer boundary control, use only disposable directories. Copy the clean root test cache entry to another clone's `TURBO_CACHE_DIR` and run `pnpm exec turbo run '//#test'`. The reader accepted that other writer's result (`93168313d50a84ad`, one hit). An empty separate directory executed all eight tests. `--force` executed them even with the hit available. In another copy, removing `.turbo/turbo-test.log` and truncating the archive to eight bytes produced a miss and eight passes. Removing the log matters: [Turbo can skip the archive](https://github.com/vercel/turborepo/blob/c5ec6b7daecd18283bd3a931ff297f4dafcf3b71/crates/turborepo-cache/src/fs.rs#L136-L179). Recovery from damage establishes no writer identity.

Treat untrusted jobs as separate writers with no access to trusted storage. Separate paths under one account only simulate separation. [Optional remote signature verification](https://github.com/vercel/turborepo/blob/c5ec6b7daecd18283bd3a931ff297f4dafcf3b71/crates/turborepo-cache/src/http.rs#L758-L834) cannot fix incomplete keys or distinguish writers sharing signing authority. No remote service or credentials were used for these probes. On doubt discard the entry and execute fresh; a failed or incomplete execution stays blocking.

## What transfers from larger projects

- [Effect's check run](https://github.com/effect-ts/effect-smol/actions/runs/29354395132) passed lint, types and four test jobs. Its [matrix](https://github.com/effect-ts/effect-smol/blob/3a1128c7684e04d34d9f541f77adaac38a513056/.github/workflows/check.yml#L111-L149) crosses two shards with Node and Deno, keeps siblings running and pulls service images in each. [Setup](https://github.com/effect-ts/effect-smol/blob/3a1128c7684e04d34d9f541f77adaac38a513056/.github/actions/setup/action.yaml#L14-L33) caches pnpm and still installs. nigel has one CI runtime and no equivalent image pull to hide.
- [n8n's mainline run](https://github.com/n8n-io/n8n/actions/runs/48921459610) passed two CLI unit and three CLI integration shards. [The caller](https://github.com/n8n-io/n8n/blob/51a1e384065dee75257fb14c660a43f416024f45/.github/workflows/ci-master.yml#L40-L50) also pays for [PR-specific cache warming](https://github.com/n8n-io/n8n/blob/51a1e384065dee75257fb14c660a43f416024f45/.github/workflows/test-unit-reusable.yml#L269-L286). Its [database matrix generator](https://github.com/n8n-io/n8n/blob/51a1e384065dee75257fb14c660a43f416024f45/.github/scripts/db-test-matrix.mjs#L151-L190) assigns unsharded checks once. The [database workflow](https://github.com/n8n-io/n8n/blob/51a1e384065dee75257fb14c660a43f416024f45/.github/workflows/test-db-reusable.yml#L41-L76) forces tests on unknown or changed orchestration inputs. nigel already hashes workflow files and has only one engine test task to reuse.

## Decision for [#417](https://github.com/to11ai/nigel/issues/417)

Keep the current job. The existing [agent rules](../AGENTS.md#tests), typed Vitest configuration and [Turbo JSON dry run](https://github.com/vercel/turborepo/blob/c5ec6b7daecd18283bd3a931ff297f4dafcf3b71/apps/docs/content/docs/reference/run.mdx#L202-L212) work locally. The peers demonstrate adoption, not comparable savings. Workflow matrices add host-specific setup and aggregation that TypeScript cannot check. A kept service adds lifecycle and isolation work. A dependency cache still needs frozen installation. Shared results add key maintenance, writer isolation, integrity checks and fresh comparisons. None of these commands needs model tokens. Extra diagnosis, review tokens and billing are unknown.

For independent failures, use [local diagnosis](operations/ci.md#reproduce-a-failure-locally). Revisit splitting only with repeated isolated hosted measurements that preserve coverage and reduce time through a correct result after queues, setup and retries. Revisit dependency reuse if installation dominates. Remote reuse needs separate approval and evidence that untrusted writes, changed runtimes and failed restores cannot produce a false pass. [Integration strategies](integration-strategies.md) cover repetition across revisions.
