# Two isolated engine partitions delayed root

Keep the [single engine pool](operations/test-runs.md#worker-pool). On one four-CPU machine, the longer of two partitions finished 20 and 13 seconds sooner than the full engine. But root finished last both times. Waiting for all tests took **47 and 58 seconds longer**, and the same five engine cases failed in both split runs. Neither control failed.

## One fixed split, two local pairs

The [#1158 trial](https://github.com/to11ai/nigel/issues/1158) used [cc3197cc](https://github.com/to11ai/nigel/commit/cc3197cc588c6ac1c74893b337b4d6b99a7621ae) with the [root command](ci-and-cache.md#faster-root-replays-did-not-shorten-the-check) and [migrated template](internals/test-fixtures.md#postgresql-databases) unchanged. Weight each whole file by its reported Vitest milliseconds in [Compare database](https://github.com/to11ai/nigel/actions/runs/50806522260/job/156793576621) and [Compare pure](https://github.com/to11ai/nigel/actions/runs/50806522260/job/156793576938) on that revision. Assign the longest remaining file to the lighter partition, breaking ties by ascending path and then partition A. A got 109 files and 2,392 cases. B got 110 files and 1,917 cases. The weights totalled 582,687 and 582,689 ms. Files overlap and these weights omit startup. They do not predict elapsed time directly.

On 21 December 2026 each run paired `pnpm test` at the root with `pnpm --filter @nigel/engine test --no-cache` in a separate checkout. For the split, run two such engine commands concurrently, each in its own checkout with its assigned paths as filters. A temporary `--config` wrapper added a case observer and timed the existing setup and teardown hooks. Each invocation kept the default four workers, serial cases per file, factory staggering and case deadlines. That allowed eight engine workers to compete with root instead of four.

Each row ran to completion before the next on one Linux x64 orb with Node 26.15.1, pnpm 11.29.0, frozen installs before timing and fresh embedded PostgreSQL on disk. `CI` and the external database were unset. The trials excluded static checks and used no cached test results.

Seconds through command exit. **All** measures elapsed time from launch to last observed exit, polling every 50 ms. **Sum** adds command durations including overlap. **CPU** adds user and system seconds from GNU `time`. Neither sum measures hosted runner use. The last column times a separate local replay reading the inventories, results and root log, excluding interpreter startup.

| Run | Engine full or A | B | Root | All | Sum | CPU | Replay (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Control 1 | 446.99 | | 372.48 | 447.00 | 819.47 | 1,635.94 | 27 |
| Split 1 | 408.39 | 427.28 | 494.05 | 494.10 | 1,329.72 | 1,688.85 | 28 |
| Control 2 | 433.94 | | 366.49 | 433.96 | 800.43 | 1,605.17 | 24 |
| Split 2 | 405.65 | 421.20 | 492.29 | 492.31 | 1,319.14 | 1,680.87 | 30 |

The launcher dispatched every command within 9 ms. The [database setup](../packages/engine/test/setup/database.ts) and teardown hooks took 0.92 / 0.10 and 0.99 / 0.13 seconds in the controls. Summed across both servers they took 2.73 / 0.21 and 2.50 / 0.20 seconds in the splits. These times are inside the command durations.

## The split returned every case and five extra failures

Pin file and full name with `pnpm --silent --filter @nigel/engine exec vitest list --no-static-parse --json --no-cache`. Compare each partition with its assignment using every module's `children.allTests()` at run end. All four inventories matched all 4,309 cases including Vitest ids across runs. No skips, repeats or omissions. All four root runs passed the same 437 script titles from [Compare root](https://github.com/to11ai/nigel/actions/runs/50806522260/job/156793576988) and all 24 `.nigel/tests` basenames.

In both splits, A exceeded the five-second schema memory test deadline and the 20-second factory planning deadline. Two scale assertions exceeded ten seconds: repeated file declarations took 11.55 and 11.21 seconds, chained list additions 11.87 and 12.01. B exceeded the 20-second independent reviews deadline. Both commands exited 1 each time. These are completed test failures under contention. Neither pair isolates the cause of an individual delay.

Separate probes outside the timed pairs:

- Run the [canonical](../packages/engine/test/store/canonical.test.ts) and [database](../packages/engine/test/store/database.test.ts) files together, then in A and B respectively. Expect a null member instead of omitting `undefined`, and read `only_in_a` through the first owner instead of the second. Both arrangements reported exactly those two failures among 71 cases. All three commands exited 1. These were focused injections, not faulted full workflows.
- Run two copies of the database file together. After observing a copy alongside the template on each server, send SIGTERM to one Vitest process. It exited 143 without a case report. The other passed all 29 cases. Here and in the timed splits the live processes, data directories and listening ports differed. Both servers exited, their directories disappeared and their ports closed.
- Replay the first passing engine report against the pinned commit, tree, attempt label and case inventory. The private comparison rejected a removed, repeated, skipped or failed case, a changed tree, another attempt's report, a missing report and exit 143 even with passing cases. It also rejected the actual interruption. This comparison has no role in the gate.

## An optimistic hosted model saves no required time

**Observed once**, on the same [main push](https://github.com/to11ai/nigel/actions/runs/50806522260), in seconds. Queue runs from workflow creation to job start. Setup includes installation. Finish includes reporting and cleanup after verification. Work excludes queue.

| Job | Queue | Setup | Verify | Finish | Work |
| --- | ---: | ---: | ---: | ---: | ---: |
| Ordinary | 8 | 35 | 516 | 5 | 556 |
| Compare database | 8 | 33 | 335 | 3 | 371 |
| Compare pure | 6 | 14 | 35 | 3 | 52 |
| Compare root | 7 | 19 | 185 | 3 | 207 |

**Model only.** Replace just the two advisory engine jobs with two database-capable jobs. Assume perfect division of the 370 verification seconds, no extra fixture time and the database job's queue, setup and finish for each. Both would finish at 8 + 33 + 185 + 3 = 229 seconds from creation, after root at 214. The last matrix finish would move from 379 to 229 seconds. Engine work would rise from 423 to 442 runner seconds, taking the whole attempt from 1,455 to 1,474 if all else stayed fixed.

The [comparison verdict](../.github/workflows/check.yml) also waited for required `check`, which finished at 580 seconds. Aggregation started 21 seconds later and took 12 seconds. An earlier matrix finish alone would change neither verdict. There are no hosted split pairs on a pinned PR integration. Hosted parity, feedback, availability, tail latency and savings per verified integration remain unknown. The [matched trial](design/implementation.md#testing) cannot qualify this split.
