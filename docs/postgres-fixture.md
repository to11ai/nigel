# PostgreSQL fixture measurements

For current work, follow the [PostgreSQL fixture rules](internals/test-fixtures.md#postgresql-databases) and [test server precautions](operations/test-runs.md#use-a-test-server). The measurements below describe a historical trial, not a change to the fixture.

Reusing the admin pool cut the time spent asking PostgreSQL to disconnect clients by 70% across two pairs. The first database run took 3.15 seconds longer with reuse and the second took 5.58 seconds less. Neither pair measures the cost of a hosted verdict.

## A copy can reuse its admin pool

On 21 December 2026 the 29 cases in `test/store/database.test.ts` used 22 copies. The requests to disconnect clients took 192 ms in total, including opening and closing a fresh connection to `postgres` each time. The control makes that request before the forced drop so clients can exit while the drop connects.

For [#1155](https://github.com/to11ai/nigel/issues/1155) the candidate kept the admin pool that created each copy until that copy's scope closed. Only the create and disconnect statements used it. In `testDatabaseUpTo`, after choosing `template`, the trial used this function instead of `onServer` for those two calls:

```ts
const admin = template
  ? (yield* Database.connect(inject('databaseOwnerAddress'))).query
  : onServer
```

This keeps an idle connection per active copy until the pool retires it or the scope closes. It shares no session between fixtures. The forced drop still runs through `onServer` even if the disconnect request fails. The test roles, migrations, fold, server settings and timeouts stayed the same.

## The phase saving did not predict elapsed time

Run order on [f200ca24](https://github.com/to11ai/nigel/commit/f200ca24bc5b48b15203370aa0018e90672723da), one Debian 13.8 x86-64 orb, four vCPUs, 7.8 GiB RAM, Node 26.15.1, pnpm 11.29.0 and one lockfile install. Leave `CI` and both `NIGEL_TEST_DATABASE_*` variables unset. Run `pnpm --filter @nigel/engine test --project database --no-cache --mode timings` to completion each time. Use the default four workers, serial cases per file and staggered factory files. Each run starts its own embedded PostgreSQL on disk.

Seconds through command exit, CPU seconds (user plus system) and maximum RSS in MiB from GNU `time` (`%e %U %S %M`, divide KiB by 1,024). RSS is a single-process high water mark, not the sum across workers. Installation and queue time are outside the command.

| Run | Wall | CPU | Max RSS | Passed |
| --- | ---: | ---: | ---: | ---: |
| Control 1 | 309.98 | 877.21 | 582.5 | 2,001 |
| Reuse 1 | 313.13 | 853.40 | 603.9 | 2,001 |
| Control 2 | 309.74 | 871.33 | 620.1 | 2,001 |
| Reuse 2 | 304.16 | 851.19 | 585.7 | 2,001 |

Phase seconds. Startup, template and stop each ran once. The other columns sum elapsed intervals across workers, including waits. **Do not add these to get wall time.** Disconnect is part of drop. Other setup includes the four databases created without the template. Drop includes those four drops too.

| Run | Startup | Template | Clone | Other setup | Case body | Fold | Disconnect | Drop | Stop |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Control 1 | 0.60 | 0.20 | 74.01 | 1.19 | 805.07 | 22.97 | 17.99 | 112.89 | 0.12 |
| Reuse 1 | 0.66 | 0.21 | 76.70 | 1.29 | 824.66 | 24.70 | 5.41 | 100.10 | 0.09 |
| Control 2 | 0.57 | 0.20 | 75.47 | 1.22 | 800.48 | 22.84 | 18.22 | 113.56 | 0.11 |
| Reuse 2 | 0.61 | 0.21 | 75.26 | 1.22 | 793.75 | 22.82 | 5.40 | 99.90 | 0.09 |

In [global setup](../packages/engine/test/setup/database.ts) temporary probes timed `startServer`, template creation through closing it to connections, and `stop`. In each worker they recorded `performance.timeOrigin + performance.now()` at entry and elapsed time at exit for setup, fold and drop, including file hooks. They also timed the 1,589 template copies within setup and the 1,589 disconnect requests within drop. For each `aroundEach` interval subtract the union of setup, fold and drop intervals inside it in that process. The remaining body time includes other hooks and waits.

Contention matters when reading these numbers. In run order 722, 701, 734 and 706 clones overlapped a clone in another process. Their median elapsed times were 49.6, 50.9, 50.2 and 50.4 ms against 41.1, 42.1, 41.4 and 41.2 ms for the rest. A longer clone also has more chance to overlap. These intervals cannot identify the cause of a delay.

## Both fixtures detected the same faults

- Before timing, collect the [database inventory](operations/test-runs.md#check-the-database-inventory) at runtime. Compare every file and full case name with the actual Vitest results at run end and compare case IDs across runs. All four matched: 130 files, 1,663 mandatory, 333 affected and five scheduled cases. No missing, repeated, unexpected or skipped cases. The bounded timing sample alone omits 1,985 cases.
- Outside the timing runs, change rollback to commit on transaction failure. On both sides `that fails leaves nothing behind` found `left_behind`. Separately point the second owner's connection at the first database. `is separate from another test database` found `only_in_a` on both sides. Each focused run exited 1 at the intended assertion in [the store tests](../packages/engine/test/store/database.test.ts). These were four targeted runs, not full faulted workflows.
- On each side run two copies of that file together. Check distinct live ports and data directories, then send SIGTERM to one Vitest process after a clone opens. Both interrupted runs exited 143. Each peer passed all 29 cases. Both ports closed and both directories disappeared in each pair. The [setup tests](../packages/engine/test/setup/database.test.ts) also passed interruption and next-run cleanup after SIGKILL in all four database runs.

## One full pair cannot qualify reuse

An initial control with `TURBO_FORCE=true` exited 1 after 439.11 s. All 4,309 engine tests passed. The root [Actions progress test](../scripts/check-report.test.ts) failed before definition cases ran. It reproduced alone with that variable and passed without it. The nested Turbo command reports `cache bypass` instead of the `cache miss` or `cache hit` that the [reporter](../scripts/check-report.ts) recognizes. The same-revision classification is inconclusive. Keep this result separate.

Remove the probes, unset the override and start each side with empty local Turbo and Vitest caches. `node scripts/check-report.ts --json` ran all four `pnpm check` tasks with zero hits: 423 root tests, 24 definition cases and 4,309 engine tests passed on both sides. Control took 437.44 s wall and 1,607.06 s CPU, reuse 428.11 s wall and 1,570.12 s CPU.

For context only, hosted [job 156719299582](https://github.com/to11ai/nigel/actions/runs/50784577249/job/156719299582) took 259.72 s in Vitest and [job 156731006072](https://github.com/to11ai/nigel/actions/runs/50788052324/job/156731006072) took 361.26 s. Both passed 2,001 cases in 130 files with four workers. Factory conformance, CLI startup, runner wait and local API all took longer in the second. Neither job used the candidate.

The [matched trial](design/implementation.md#testing) lacks repeated hosted pairs on a pinned integration, full faulted checks, feedback and required verdict times, and total runner seconds including setup, cleanup, advisory jobs and unsuccessful work. Hosted savings, availability and tail latency remain unknown. Keep the current schedule, coverage and gates.
