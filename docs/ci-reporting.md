# CI reporting and trial results

**None of the five candidates qualifies for adoption.** The database schedule missed a failure. The isolated partitions introduced failures under contention. The other three trials cannot establish faster hosted feedback or verdicts at equal or lower work. Keep the full check, every case, the ten-minute ordinary cutoff and all gates. These observations support separate human review of [#1145](https://github.com/to11ai/nigel/issues/1145). They do not accept it.

## The reference is the full check on 21 December 2026

On [main at 9d073978, attempt 1](https://github.com/to11ai/nigel/actions/runs/50821011717), the first job queued for 7 seconds. `Compare static` gave advisory feedback 24 seconds after execution started. `ordinary` ran the full `pnpm check` and finished at 494 seconds. The required `check` passed at 505 seconds. One push delivered one verdict, with no failed step or retry. The jobs used 1,387 runner seconds: 506 for selection, ordinary and check, 188 for crash and 693 for comparisons. Extended and PR-only affected were skipped. This push cannot measure ordinary PR availability or a tail.

The same clean revision passed locally in 457.29 seconds with four Turbo misses (Linux x64, Node 26.15.1, pnpm 11.29.0, `node scripts/check-report.ts --json`). It ran 445 script tests, 24 definition cases and 4,309 engine cases in 219 files. The [workflow](../.github/workflows/check.yml), engine schedule and engine test files match the trial bases. The affected reporter changed and root gained tests. Matching engine counts alone cannot transfer results between revisions.

## Ordinary PRs used 1,961.28 runner seconds per verified integration

The [December 21, 2026 UTC window](https://api.github.com/repos/to11ai/nigel/actions/runs?created=2026-12-21&per_page=100) includes every run created that day. Ordinary PRs used **49,032 seconds for 25 distinct merges** with first-attempt verdicts (24 passes, one failure). The 12 timeouts used 17,151 of those seconds, including 7,342 in cancelled jobs. All 37 runs gave advisory feedback within 46 seconds (33 static, four smoke), but only **67.6%** delivered a verdict. There were no check retries, supersessions or unexplained cancellations.

| Workload | Delivered / eligible | Queue | First feedback | Verdict | Runner seconds | Verified integrations | Seconds each |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Ordinary PR | 25/37 | 8 / 9 | 27 / 45 | 473 / 598 | 49,032 | 25 | 1,961.28 |
| Extended PR | 38/43 | 8 / 13 | 29 / 42 | 488.5 / 608 | 62,794 | unknown | unknown |
| Main push | 23/29 | 7 / 9 | 29 / 38 | 501 / 612 | 37,889 | 23 | 1,647.35 |

Times are median / nearest-rank p95 in seconds. Queue and feedback cover all eligible runs. Verdict times cover only delivered answers. None reaches the [100-verdict minimum](design/implementation.md#testing) for a tail claim. The ordinary layout changed: `check` ran the suite on 28 runs (19 verdicts, 36,145 runner seconds), then aggregated `ordinary` on nine (six verdicts, 12,887 seconds). Neither layout alone reaches 20 verified integrations. Half the pooled ordinary rate is 980.64 seconds. This is a historical target, not a matched control or evidence of savings.

Across 556 runs, 1,535 non-skipped jobs used **153,168 runner seconds**. The three rows total 149,715, including 79,471 in `Compare` jobs and 9,604 in `crash`. The 222 signals and 222 observations added 3,148, including 1,102 in cancelled observations. Three scheduled deterministic runs added **305**. No stress run appeared. Compare overall consumption with all three components, without assigning unrelated jobs to ordinary PRs.

### Reproduce the day while Actions retains the evidence

Use [daily history](design/implementation.md#testing) with a private directory. Run `node scripts/ci-history.ts refresh DIR 2026-12-21` with the 89 retained `check-RUN-1/check.json` paths appended, then `node scripts/ci-history.ts snapshot DIR 2026-12-21`. The [check-only run list](https://api.github.com/repos/to11ai/nigel/actions/workflows/check.yml/runs?created=2026-12-21) gave the same 109 checks. With neither reports nor saved fingerprints, ordinary work stayed 49,032 seconds but the denominator became unknown. The [extended setup failure](https://github.com/to11ai/nigel/actions/runs/50769871641/job/156669636091) supplied a verdict without a report. Identifying the other 37 merges cannot price that group.

All jobs requested `ubuntu-latest`. The 109 full-check job logs showed Ubuntu 26.04 image `20261214.36.1`; all 108 that reached runtime setup showed Node 24.24.0 and pnpm 11.29.0. Match the checkout commit to each report and check ordered Git parents against base and head. All 25 ordinary merges matched. On [two](https://github.com/to11ai/nigel/actions/runs/50735321999) [extended failures](https://github.com/to11ai/nigel/actions/runs/50832908077) the event base differed from the actual first parent. Keep the merge commit as the identity. Do not substitute a head, assume a cache state or treat this replay as qualification.

## Historical replay: early feedback on 20 PR runs, verdicts on eight

Use the [baseline](../scripts/ci-baseline.ts) for December 18–20 UTC, 2026. Within `ordinary.attempts` take the 20 consecutive PR runs from [50343084833](https://github.com/to11ai/nigel/actions/runs/50343084833) through [50594804251](https://github.com/to11ai/nigel/actions/runs/50594804251) inclusive. Pass the eight retained `check-RUN-1/check.json` reports on their creation dates. I checked each integration's ordered Git parents against its base and head. Pool those 20 rows with `summary`. Never save the subset as whole days. These runs predate the separate ordinary job. The required `check` ran the suite itself.

| Observation | Count | Median / nearest-rank p95, seconds |
| --- | ---: | ---: |
| Queue to first required start | 20 | 8 / 22 |
| First substantive step, all advisory (16 static, four smoke) | 20 | 30 / 46 |
| First failed step (three required, [one database comparison](https://github.com/to11ai/nigel/actions/runs/50397812458)) | 4 | 580 / 598 |
| Required verdict, five passes and three failures | 8 | 478 / 599 |

Step times start at the earliest job start and measure completion, not notification. All 20 had feedback within 60 seconds. Only **8/20 (40%)** got an answer. GitHub annotated all 12 cancellations as exceeding ten minutes. No supersessions, unexplained cancellations or retries. The eight verdicts all exceeded 300 seconds. Their p95 is just the maximum.

Sum job intervals including overlap: 11,462 required seconds (7,360 cancelled) plus 16,299 advisory = 27,761. The eight distinct reported merges give **3,470.125 runner seconds per verified integration**, including wasted work. Without the reports the denominator is unknown. This is neither billing nor a saving.

### Two recommendations survived duplicate delivery

Run `node scripts/ci-progress.ts JOB` on each cancelled check. Supply those reports and the two dates' cohort attempts to [recommendations](../scripts/ci-recommendations.ts). Reversing and duplicating both inputs returned the same two `investigate` rows on `ordinary/ubuntu-latest`. The third timeout in 24 hours fell on [December 18](https://github.com/to11ai/nigel/actions/runs/50397398308) and again on [December 20](https://github.com/to11ai/nigel/actions/runs/50592277935) within this sample. The rolling count spans phases.

- Seven had tests still making slow progress, from [50396827062](https://github.com/to11ai/nigel/actions/runs/50396827062) to [50593865885](https://github.com/to11ai/nigel/actions/runs/50593865885). The last test activity there was at 07:08:31.761 UTC, before the job ended at 07:08:45.
- Five had no open phase to attribute, from [50343084833](https://github.com/to11ai/nigel/actions/runs/50343084833) to [50594804251](https://github.com/to11ai/nigel/actions/runs/50594804251). Even `report-complete` at 07:19:00.755 in the last one supplied no artifact or verdict. Neither group establishes a stall.

The December 21 paginated open-issue read matched GitHub's independent count of 163 excluding PRs. Neither exact title matched. Both owners remain unknown. Manual inspection found the [last timeout](https://github.com/to11ai/nigel/issues/1056#issuecomment-7882526440) and a [separate planning failure](https://github.com/to11ai/nigel/issues/1056#issuecomment-7882063470) already under #1056. Reuse those investigations without inferring a common cause. No issue was written.

Stopping at December 18 gave both groups two subsequent first-attempt passes on known merges, [478 seconds](https://github.com/to11ai/nigel/actions/runs/50404082891) and [470 seconds](https://github.com/to11ai/nigel/actions/runs/50404976647). Both symptoms recurred on December 20. Neither has qualifying recovery at the end of the cohort.

### Incomplete history cannot establish a regression

Separately, refresh the **entire** December 20, 19 and 18 baselines in a private empty history directory, then repeat in reverse order. `compare DIR 2026-12-21` counted 57/95 ordinary verdicts once, 38 timeouts and 130,625 runner seconds including 1,237 for two retries. The eight reports cannot identify all delivered merges. I found no raw run or job ids, commit ids or feedback job names in the saved days. Keep even the fingerprints private.

December 19 was present and empty. Four days of the week and all 30 preceding days were absent. All four triggers returned `insufficient-data`. The [separate complete-week replay](design/implementation.md#testing) crossed both latency budgets but still lacked a prior window.

## Controlled replay: match an investigation and measure recovery

Run `node --test scripts/ci-{baseline,history,progress,recommendations,trials,verdict}.test.ts` in Bash. These are synthetic controls, not Actions observations.

- The [history fixture](../scripts/ci-history.test.ts) supplies 100 integrations per period. From the previous 30 days to the week ending February 7, median / p95 verdict rose from 100 / 100 to 200 / 400 seconds. Work per integration rose from 100 to 220 seconds. Replaying that week twice yields one occurrence per trigger. Only the median increase matches fixture issue 12 and owner 81. The two budget breaches and work increase stay separate. An overlapping week and a week with gaps show no recovery. The complete February 8–14 week shows 80 / 180 seconds and 90 seconds of work. Nothing closes the issue.
- Other controls keep a 140-second first failure after a 60-second successful retry, reject stale refreshes and retain masked totals after diagnostic expiry. Private branch, runner, job, log and token markers stay out of history. The [case fixtures](../scripts/ci-recommendations.test.ts) route timing and scheduled correctness separately to #1056 and #1021. A pass of a different case or a retry cannot repair either.
- The [matched trial fixture](../scripts/ci-trials.test.ts) alone demonstrates `qualified`: two verdicts on each side, median feedback 65 → 55 seconds, verdict median 210 → 185 and p95 220 → 190, work 554 → 484 seconds for one distinct integration. Both detect the database injection. Missing it or adding even one runner second gives `rejected`. A missing report gives `inconclusive`.

## Historical local trials: no hosted qualification

Read each row only against its own control. Seconds are control → candidate in execution order for each pair. Work sums local command times across the timing pairs on each side, including overlap for partitions. Each side returned two local results. None supplies repeated, matched hosted first attempts on the reference integration. **Hosted feedback, verdict latency, availability, p95 and work per verified integration remain unknown for every candidate.** Two local pairs cannot estimate those tails. Injected faults are separate from timing.

| Candidate and scope | Elapsed seconds by pair | Local work, seconds | Detection and decision |
| --- | --- | --- | --- |
| [Root compile reuse](ci-and-cache.md#faster-root-replays-did-not-shorten-the-check), full check | 377.3 → 387.9; 384.9 → 390.8 | 762.2 → 778.7 | Inconclusive. Both sides passed twice and caught all three injections. Earlier failures prevented definition execution in two probes. Faster replay alone did not shorten the check. |
| [Admin pool reuse](postgres-fixture.md), database project | 309.98 → 313.13; 309.74 → 304.16 | 619.72 → 617.29 | Inconclusive. Both passed twice and caught focused rollback and isolation faults. Only one full pair (437.44 → 428.11); no full fault pairs. |
| [Database tiers](ci-and-cache.md#scheduling-the-media-journeys-missed-a-failure), engine | 308.670 → 312.582; 307.944 → 305.670 | 616.614 → 618.252 | Rejected. Both timing pairs passed, omitting 126 cases on the candidate. Both caught the migration race. Only full caught the video failure among four thread-read failures. |
| [Verified store restore](ci-and-cache.md#restoring-dependencies-saved-about-a-second-locally), setup through cleanup | 466.08 → 449.82; 444.28 → 444.92 | 910.36 → 894.75 | Inconclusive. Both passed twice and caught both origin failures. Excludes seed costs; compression and hashing alone took 4.84 seconds separately. No hosted transfer or writer assurance. |
| [Isolated partitions](ci-partitions.md), concurrent root and engine | 447.00 → 494.10; 433.96 → 492.31 | 1,619.90 → 2,648.86 | Reject the local split. Controls passed; both splits reported five extra failures. Both arrangements caught both focused injections. Static checks were outside timing. The hosted model adds 19 runner seconds without advancing the required verdict. |

The first four trials used `f200ca24` (423 script tests), the split `cc3197cc` (437). All used the same four-worker setting per engine process, so the split allowed eight workers. The [earlier parallel comparison](ci-and-cache.md#the-parallel-jobs-gave-early-feedback-but-disagreed-with-check) also disagreed with the full check in both directions. No result authorizes extra work, a coverage change or a switch of gates.
