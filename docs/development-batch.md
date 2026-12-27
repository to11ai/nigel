# Development checks on three parallel changes

All three changes took longer to merge than their matches. Two had merged at the original cut. The third, #815, merged after a failed check, investigation and fresh integration. Job queues of 2–3 seconds cannot explain those gaps. **Keep the checks advisory.** Review caught five defects on green heads, and all three affected-test comparisons repeated the entire engine suite without measuring recall.

## The pairs share a problem, not a workload

Before dispatch on 14 December 2026 at `da6e29d`, [the batch](https://github.com/to11ai/nigel/issues/411) paired each ticket with the merged PR for its closest direct prerequisite by technical scope. Tracker reconciliation matched cross-ticket state rather than single-PR eligibility; context matched graph traversal rather than readiness. Keep all three pairs regardless of outcome. Sizes are files and lines added/deleted at historical merge and at new PR opening.

| Ticket | Earlier work | New work |
| --- | --- | --- |
| #423 | [#718](https://github.com/to11ai/nigel/pull/718) 1, +225/−0: generated PostgreSQL histories | [#816](https://github.com/to11ai/nigel/pull/816) 5, +316/−147: extract the model, minimize and replay a saved fixture without the generator, document the format |
| #438 | [#720](https://github.com/to11ai/nigel/pull/720) 7, +651/−119: attention command, readiness and eligibility tests | [#817](https://github.com/to11ai/nigel/pull/817) 4, +432/−7: extend existing commands, test reconciliation and check live evidence |
| #446 | [#721](https://github.com/to11ai/nigel/pull/721) 6, +400/−0: selector, Vitest reporter and planted failures | [#815](https://github.com/to11ai/nigel/pull/815) 7, +373/−76: share graph and checkout logic, test context at the Node command boundary |

The earlier PRs already passed acceptance and could use parts of the tooling. Their successors reuse their work. Three deliberately matched pairs give observed ranges only. Differences in task difficulty, workload, concurrent work and coordination prevent attributing changes to tooling.

## Two changes merged by the cut, the third in follow-up

At the observation cut (14:55 UTC on 14 December 2026), two of three changes had merged. #815 remained open after 9:17:34. Elapsed times run from PR creation to the first successful `check` on any head, the first success on the merged head and the merge itself (h:mm:ss). Job columns list **every PR check attempt** in order as seconds queued/running. Queue runs from job creation to job start. Execution runs from start to completion and includes setup. Reviews count distinct commits with a submitted GitHub review / total submissions. Automated checks can finish without submitting a review.

| PR | First green | Final green | Merge | Job seconds, queue/run | Reviews |
| --- | ---: | ---: | ---: | --- | ---: |
| #718 | 0:05:15 | 0:51:32 | 0:52:43 | 3/309, 2/240 failed, 3/339 retry, 3/231 | 2/4 |
| #816 | 0:06:06 | 1:42:17 | 1:43:39 | 2/360, 3/246 | 0/0 |
| #720 | 0:05:38 | 0:57:16 | 1:02:09 | 3/331, 2/354, 2/348, 3/234 | 3/8 |
| #817 | 0:06:13 | 1:54:13 | 1:56:40 | 3/366, 3/328, 3/298, 3/246, 2/377 | 4/11 |
| #721 | 0:05:53 | 1:10:30 | 1:11:42 | 2/347, 3/297, 2/336 | 2/2 |
| #815 at cut | None | Unknown | Held | 3/368 failed | 0/0 |
| #815 through merge | 11:32:22 | 11:32:22 | 11:33:50 | 3/368 failed, 3/254 | 0/0 |

The [#718 prompt test timed out](https://github.com/to11ai/nigel/actions/runs/49167865737/job/151251509226) and passed on the only same-run retry. Other repeated jobs checked new heads. To reproduce, join PR commit IDs to `check.yml` pull-request runs by head SHA and branch, list jobs with `filter=all` and group PR reviews by `commit_id`. The final rollup alone hides earlier failures.

The two #815 rows are cumulative snapshots of one PR. Each snapshot counts the failed attempt once. A merge is the acceptance proxy. Seconds per merge divide all matched PR job seconds, including failures, by the number merged at that point. Job seconds exclude queue time.

| Snapshot | Attempts | Merges | Job seconds | Seconds per merge | Median job seconds |
| --- | ---: | ---: | ---: | ---: | ---: |
| Historical | 11 | 3 | 3,366 | 1,122 | 331 |
| Batch at 14:55 UTC | 8 | 2 | 2,589 | 1,294.5 | 344 |
| Same batch through 17:11:16 UTC | 9 | 3 | 2,843 | 947.7 | 328 |

The fall in seconds per merge reflects the third acceptance for one more 254 s job. Median opening-to-final-green time was 1:54:13 versus 0:57:16 historically. Median opening-to-merge time was 1:56:40 versus 1:02:09. Fewer hosted job seconds per merge do not establish lower total cost. Local work, post-merge checks, reviews and related repairs outside the sample are excluded. Calls, tokens by activity and monetary cost per accepted outcome remain unknown for both groups.

No linked escaped defect surfaced in the five merged PR timelines by the original cut. Exposure was only about 7 hours for the two new merges versus 16 hours historically. Follow-up extends only #815 through its merge, with no post-merge observation time. Unlinked and later defects are unknown.

## People used the reports and still checked the sources

Owner and coordinator records establish lower bounds, not usage telemetry. All three owners ran `ready`, `test:review`, structural searches and `test:affected --compare` under the capture protocol. Only the tracker owner reported testing `attention` live. The coordinator used readiness and attention before dispatch, ran [eligibility](agents/issue-tracker.md#merge-eligibility) at least twice for #815 and three times each for #816 and #817, then used `attention --merged 817` to confirm #438. No evidence establishes routine adoption of a structural analyzer or of #815's context command.

The coordinator also ran eligibility at least twice on each of four later merges. For the six merges observed by 14:55, all final pre-merge reports returned `unknown` without verified evidence. The coordinator checked the exact integration, reviews, prerequisites and authority separately. An unknown report grants no permission. Neither zero manual work nor a reduction in lookups follows from running a command. Historical local feedback, manual counts, intervention rates and tool use were not captured consistently.

## Early feedback came from focused checks

Owner observations in UTC. First feedback starts at assignment and ends when the owner saw the first failing test output, including setup faults. Green means the first successful local `pnpm check`, before review or integration. Its duration is part of elapsed time. All three used Linux x64, four CPUs, Node 26.13.1, pnpm 11.29 and four Turbo misses. #423 reused packages, #438 had dependencies installed and #446 installed cold. Local wall times include overlapping work; CPU and queue shares are unknown.

| Ticket | Start | `ready` duration | First seen | Elapsed to green | Full check duration |
| --- | --- | ---: | ---: | ---: | ---: |
| #423 | 05:22:37 | 23 s | 104 s | 15:19 | 267 s |
| #438 | 05:22:38 | ~40 s | 117 s | 16:49 | 265.035 s |
| #446 | 05:22:41 | 9 s | 94 s | 14:16 | 247.391 s |

- #423 saw two expected failures and fixed a TypeScript narrowing error. Replay passed after 154 s. The owner classified all 17 `test:review` flags as false alarms: 11 moved checks and six virtual time advances.
- #438 saw four test-first failures and fixed a lint error. A live lookup of [#771](https://github.com/to11ai/nigel/pull/771) showed that GitHub still returned a merged PR with `includeClosedPrs: false`. The draft called it a stale claim. The owner corrected that inference and checked again (22.347 s and 22.064 s). Tests also caught unsafe stack cleanup and contradictory child evidence.
- #446 first hit fixture signing. The missing command failed at 112 s and the focused check passed at 184 s. Further failures covered stale evidence, match ordering and an inherited Git directory. #438 and #446 reported no test-review flags.

These failures came from changing working trees. They lack equivalent clean revisions for classification. No owner reported a failed first full check, conflict or human intervention before opening. All three checked at least four fact categories manually (ticket, parent, blockers, base) despite `ready` reporting unclaimed work. Exact lookup counts and time saved are unknown. Each refreshed the 51-child split. The original interview was unavailable, so the full handoff check remains incomplete.

## Shadow comparisons repeated the suite

Owners ran one [comparison](operations/test-runs.md#preview-affected-tests) per representative working edit, selected first, then full. Each row shows counts **per run**. All six runs exited 0 with no missing files, exclusions, failures or observed misses. There were zero failures against which to measure recall.

**Full here means engine Vitest only.** The [selector](../scripts/affected.ts) ran the engine replay suite for #423. For #438 and #446, changes outside the engine triggered fallback without running the changed root command tests (`scripts/ready.test.ts` and `scripts/context.test.ts`, respectively). Both comparison arms omit those tests, so even a failure in one would be invisible in the miss count. The separate cold `pnpm check` runs passed the [root Node tests and definition cases](../package.json), engine tests, lint and types. No paired root-test timings, selection recall for script defects or line coverage were measured. Working edits could change before the mandatory check.

| Ticket and fallback input | Files / cases | Selected (s) | Full (s) | Full minus selected (s) |
| --- | ---: | ---: | ---: | ---: |
| #423 docs and fixture | 172 / 3,700 | 214.935 | 210.932 | −4.003 |
| #438 shared scripts | 171 / 3,696 | 221.761 | 215.740 | −6.021 |
| #446 scripts and manifest | 171 / 3,696 | 210.674 | 204.090 | −6.584 |

The full runs took 630.762 s in total. The small differences do not measure selector overhead: #423 overlapped replay and type checking, #438 live reads and edits, and #446 editing. Summed durations measure work across machines, not batch delay. The planted edits in #721 tested narrower paths and cannot serve as a timing baseline for these broad edits.

## Green checks still left work for review

The initial [#817 check](https://github.com/to11ai/nigel/actions/runs/49221113558/job/151422739428) passed despite two defects. The owner saw review feedback 3 min 24 s after opening. A schema lookup and live query led the reviewer to [withdraw one suggestion](https://github.com/to11ai/nigel/pull/817#discussion_r4908795506). Three failing command cases confirmed [truncated claims](https://github.com/to11ai/nigel/pull/817#discussion_r4908787923) for open and not-planned issues and [rejection of SHA-256 heads](https://github.com/to11ai/nigel/pull/817#discussion_r4908806509). One [repair](https://github.com/to11ai/nigel/commit/083e0d00e8ed41696d7b4bb10a09a3472821da9d) addressed both. Two additional local checks took 151.388 s and 154.893 s. The latter reused the engine result. Refreshing the split again took 41.615 s. These are repair costs, not retries of a failed CI job.

CI passed again on `083e0d00`. Review still found [ordinary PRs reported as a stack](https://github.com/to11ai/nigel/pull/817#discussion_r4908875643) and [assignment timing inferred from current state](https://github.com/to11ai/nigel/pull/817#discussion_r4908875659). The owner reproduced both and [fixed them together](https://github.com/to11ai/nigel/commit/0104c52f69d25be47aa19df440f64a68d47f4a38). The focused check took 0.995 s, the full check with an engine cache hit took 154.252 s and the split refresh took 44.706 s.

After [another green run](https://github.com/to11ai/nigel/actions/runs/49223669987), review caught [stack advice naming the default branch instead of the actual merge target](https://github.com/to11ai/nigel/pull/817#discussion_r4908965273). The [third repair](https://github.com/to11ai/nigel/commit/3f03f766886283bd0ad51b60d96eb83b17480b2b) covered both stack paths and a missing target. The focused check took 1.386 s, the full check with an engine cache hit took 156.972 s and the split refresh took 40.859 s. Across these three rounds, five confirmed findings cost 617.505 s of additional full checks and 127.180 s of split refreshes alone.

The fourth review on `3f03f766` found nothing new. All six discussions were resolved. The [CI job](https://github.com/to11ai/nigel/actions/runs/49225235261/job/151435922663) waited 3 s and ran for 246 s to 06:16:56 UTC. Checks and reviews overlapped: 479 s from the first status (Proof skipped) to Bugbot finishing at 06:20:44. The owner verified the result at 06:48:38. The 27 min 54 s gap could include delivery delay or idle time. It counts as neither job execution nor known queue time.

The [first #815 check](https://github.com/to11ai/nigel/actions/runs/49220811306/job/151421776721) failed on Node 24.22.3 at 05:43:41 UTC. The owner saw it 40 s later. Two cases timed out in `wait.test.ts` and `removal.test.ts`; another wait case missed an accepted comment. The earlier shadow runs included the files but observed none of these failures. Different runs cannot establish a selection miss.

Diagnosis through 05:59:29 took 15 min 08 s from observation. Seed 731 and focused baseline, shuffled and two-worker probes passed. Serial uncached checks on Node 26.13.1 consumed 767.743 s: integration `aadb605e` passed (252.611 s), base `d466b5c3` failed a different `faults.test.ts` timing assertion (258.184 s, 300 vs 200 ms), head `40b67093` passed (256.948 s). A separate 1.042 s head cache hit ran no tests. Classification was **inconclusive**: the local integration did not reproduce the hosted failure, the runtime differed and no equivalent structured hosted report was available. The coordinator held the PR. None of these probes cleared the failure.

From 06:03:02 to 06:16:27 the owner repeated the clean comparison locally with the hosted Node version (24.22.3) and pnpm 11.29.0. Integration (267.769 s, 3,703 engine cases), base (270.463 s, 3,703) and head (264.011 s, 3,696) all passed uncached, including all four disputed cases. Matching Node did not reproduce the hosted environment or explain either failure. Classification remained inconclusive. The six uncached diagnostic checks took 1,569.986 s in total, separate from hosted CI and the cached head run.

## Synchronization required fresh verification

The [first #816 check](https://github.com/to11ai/nigel/actions/runs/49220910332/job/151422089793) passed at 05:44:20 UTC. The coordinator handed off the exclusive window at 07:10:59, 86 min 39 s later. The breakdown of that interval is unknown. The owner saw the request 26 s after handoff. [Merging main into the branch](https://github.com/to11ai/nigel/commit/24929e51a6da9c66ff206ffa5e7090de72268b91) and pushing took 291 s, including 256 s waiting for uncached verification. A separate split refresh took 46 s. The owner reported no conflicts or retries.

The [synced check](https://github.com/to11ai/nigel/actions/runs/49233798372/job/151463705941) finished at 07:20:31 UTC, 255 s after push: 6 s to job creation, 3 s queued and 246 s running. Security (47 s), review (104 s) and Bugbot (193 s) passed in parallel. Proof was skipped. The [merge](https://github.com/to11ai/nigel/commit/9f23f776964446cfadecf14a975b253c0cb81b0a) preserved the checked tree and closed #423 at 07:21:53, 82 s after green and 10 min 54 s after handoff.

The #817 owner started syncing at 07:23:01, 68 s after #816 merged. The [sync commit](https://github.com/to11ai/nigel/commit/74f72d5c66dd1da43dee9454ad3dd75cee8c6851) joins `3f03f766` and that merge. Of 279 s through push, the uncached check took 236.062 s. Both refs held steady with no conflict or retry. The subsequent split refresh took 48.554 s.

The [#817 sync check](https://github.com/to11ai/nigel/actions/runs/49235393930/job/151468923118) passed at 07:34:06 UTC, 386 s after push: 7 s to job creation, 2 s queued and 377 s running. Bugbot finished last at 07:34:25, 403 s after the first status. The owner verified the result 72 s later. Review found no new issues and required no further repair.

The [#817 merge](https://github.com/to11ai/nigel/commit/70e59c3238d33b48dbdddc39744892f1d8140d07) preserved the checked tree and closed #438 at 07:36:33, 13 min 53 s after the coordinator verified the window at 07:22:40.

## Late follow-up: #815 merged on a new head

Two unpublished integration checks finished after the cut, taking 289.507 s uncached and 193.641 s with the engine result cached. The owner confirmed the exclusive window at 16:59:53 UTC. The interval before that included diagnosis, verification and coordination. Its idle share is unknown. The final local check passed uncached in 292.077 s, including 3,752 engine cases. The owner also checked 14 controls and the four previously disputed cases. The split refresh took 17 s and overlapped hosted checks.

The owner pushed [the sync](https://github.com/to11ai/nigel/commit/d3d62b584e76116286d67365a53bb76977909a90) at 17:05:25. The [new job](https://github.com/to11ai/nigel/actions/runs/49343192557/job/151843824008) took 6 s to appear, queued for 3 s and ran for 254 s to 17:09:48. The last automated review finished at 17:10:37. The [merge](https://github.com/to11ai/nigel/commit/6537f74749f8b4d63c28b5a060d5ad0ca9795947) closed #446 at 17:11:16, 88 s after green and 11 min 23 s after window confirmation. The checked and merged trees both equal `da86e689`. The only new PR commit merged main. No same-head retry or separate repair commit occurred.

## Four later merges show adoption outside the matched sample

These small reliability changes were outside the frozen #390 tickets. They provide evidence about diagnosis and coordination, not replacement outcomes. Times use the same GitHub definitions. None had a submitted GitHub review or same-run retry. Local integration interruptions on #833 and #826 are separate from hosted attempts. No comparable per-owner adoption or local timing series is available for all four.

| PR and scope | Open to merge | Queue/run (s) | Evidence |
| --- | ---: | --- | --- |
| [#851](https://github.com/to11ai/nigel/pull/851) fake harness and test, +50/−11 | 0:23:09 | 2/371, 3/376 | Seed 731 passed on base. A controlled interrupt exposed lost startup work. |
| [#833](https://github.com/to11ai/nigel/pull/833) early-loss test, +7/−1 | 1:40:06 | 3/242, 2/367 | Isolated the replacement wait after #826's hosted failure. Test review flagged a moved predicate. |
| [#855](https://github.com/to11ai/nigel/pull/855) cancellation test, +8/−1 | 0:04:57 | 2/255 | A local #826 integration exposed confirmation before removal. Suppressing deletion still failed after the fix. |
| [#826](https://github.com/to11ai/nigel/pull/826) comment delivery test, +20/−2 | 3:24:27 | 2/288 [failed](https://github.com/to11ai/nigel/actions/runs/49252408162/job/151525518074), 3/264 | Reproduced #815's missing comment by delaying a reply, then kept the turn open. Test review flagged the replaced script. |

These jobs took another 2,163 s. Charging all four to #815 would overstate attribution: #851 followed a separate [interrupt investigation](https://github.com/to11ai/nigel/issues/837), and #833 and #855 concern different failures encountered integrating #826. [#825](https://github.com/to11ai/nigel/pull/825) addressed the separate base timing symptom. The [removal investigation](https://github.com/to11ai/nigel/issues/821#issuecomment-7703423656) reproduced a local timeout under CPU contention. Neither that result, the delayed-reply reproduction nor the green synced head establishes the original hosted schedule. The causes of both hosted timeouts remain unresolved.

## Targets for the next comparable batch

These recommendations change no rule or authority. The [measurement follow-up](https://github.com/to11ai/nigel/issues/411#issuecomment-7703562600) belongs to the issue.

- Advance live reconciliation as a read-only cross-check. Target one fewer duplicate retrieval per ticket without weakening freshness checks. **Why.** Reconciliation confirmed #438, yet every owner still looked up the same four categories of facts.
- Keep eligibility advisory and retain independent review. **Why.** Six final reports lacked verified evidence and review caught five defects despite green CI.
- Keep affected tests in shadow mode and retire full-versus-full runs as a speed benchmark. **Why.** The selected runs added 647.370 s across machines without narrowing scope or exercising the root command tests.
- Keep structural and test-review findings advisory. **Why.** One change drew 17 false flags. No measured benefit justifies adopting another analyzer.
- Target less than the historical medians of 57 min 16 s to final green and 1 h 02 min 09 s to merge, with no increase in missed failures, unresolved defects or incomplete outcomes. **Why.** The final median job took 328 s versus 331 s historically, yet the median time to merge increased by 54 min 31 s. The local 104 s median to first feedback measures time from starting work, not editor latency.
