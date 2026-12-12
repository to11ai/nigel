# Verification timings on a reference checkout

On 12 December 2026, `pnpm check` took a median **159.566 s** to run and **0.756 s** to replay all three results at `e1056b70139db012dd08705938bbd8fcdc365564`. Only the first measures full verification. Both the local run and the GitHub job exceeded the [provisional objectives](https://github.com/to11ai/nigel/issues/390). These measurements set no gates.

## Local checks

Seconds from invocation, in run order. Each column pairs an empty Turbo cache with its immediate repeat. All three cold runs passed 2,911 tests in 130 files. The warm runs started no database and ran no tests.

| Observation | 1 | 2 | 3 | Median | Objective |
| --- | ---: | ---: | ---: | ---: | --- |
| Full check, 0/3 cached | 168.360 | 159.566 | 159.289 | 159.566 | <60 s |
| Repeat, 3/3 cached | 0.756 | 0.816 | 0.744 | 0.756 | None for replaying logs |
| Core guard, 3 tests passed | 2.148 | 2.142 | 2.015 | 2.142 | <5 s |
| Database file, 28 tests passed | 11.804 | 11.407 | 11.417 | 11.417 | <5 s |
| First diagnostic at the foreground reader | 5.874 | 5.306 | 5.857 | 5.857 | None for a full check's first error |
| Same failing command exits with status 1 | 6.350 | 5.735 | 6.315 | 6.315 | |

The guard met the targeted objective and the database file missed it. At this revision [Vitest](../packages/engine/vitest.config.ts) starts PostgreSQL even for the guard. Two files cannot establish a typical time across the suite. Three trials show the observed spread, not tail latency.

### Repeat in a disposable clone

The Linux x86-64 VM had four Intel Xeon vCPUs at 2.60 GHz, 7.8 GiB RAM, no swap, Debian 13.7, kernel 6.1.190+, glibc 2.41, C.UTF-8 and UTC. Use a non-root account, Node 26.13.1, pnpm 11.29.0 and the pinned lockfile (Turbo 2.11.13, Biome 2.6.9, effect-tsgo 0.74.1, Vitest 5.1.2, embedded-postgres 18.7.0-beta.19 with PostgreSQL 18.7). Leave worker counts and [server settings](../packages/engine/test/setup/database.ts) at their defaults. Every Vitest invocation creates a fresh cluster.

From the root in Bash 5.2, time the entire command through exit, including pnpm startup. Exclude installation. Start with unused cache directories; remote caching is off. Keep the same installation and leave OS and tool caches alone between runs. Check Turbo's `Cached:` line, since it reprints old Vitest durations on hits.

```bash
set -e
git switch --detach e1056b70139db012dd08705938bbd8fcdc365564
unset NIGEL_TEST_DATABASE_URL NIGEL_TEST_DATABASE_LOG
pnpm install --frozen-lockfile
TIMEFORMAT='%3R'
mkdir -p .amp/in/orb-backup
for i in 1 2 3; do
  for mode in cold warm; do
    log=".amp/in/orb-backup/$mode$i.log"
    time TURBO_CACHE_DIR="$PWD/.amp/in/orb-backup/cache$i" pnpm check >"$log" 2>&1
    grep '^Cached:' "$log"
  done
done
for i in 1 2 3; do
  time pnpm --filter @nigel/engine test test/guards/core-is-neutral.test.ts
  time pnpm --filter @nigel/engine test test/store/database.test.ts
done
```

For the negative control only, insert `export const feedbackProbe: number = 'probe'` at line 6 of `packages/engine/test/guards/source.ts` with a blank line after it. Run this foreground reader (Python 3.13), then undo that edit. It times receipt of the specific diagnostic at the command consumer, excluding suggestions, progress and later log inspection.

```python
import os, subprocess, time
for i in range(3):
    os.environ['TURBO_CACHE_DIR'] = os.path.abspath(f'.amp/in/orb-backup/probe{i}')
    seen = False
    start = time.monotonic()
    p = subprocess.Popen(['pnpm','check'], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    for line in p.stdout:
        if 'cache miss' in line: print(line.strip(), flush=True)
        if not seen and 'guards/source.ts' in line and 'TS2322' in line:
            print(round(time.monotonic()-start, 3), line.strip(), flush=True)
            seen = True
    print(p.wait(), round(time.monotonic()-start, 3), flush=True)
    assert seen and p.returncode != 0
```

### When the agent saw the failure

The reader gives a proxy for feedback. In three separate trials with the same edit, the agent received the file, line and TS2322 message **5.79–13.77 s**, **6.31–12.62 s** and **5.73–9.40 s** after launch. The median lies between 5.79 and 12.62 s. All three checks missed all caches and exited 1.

To bound delivery, run each `pnpm check` in its own blocking shell call with a new Turbo cache directory. Record `date +%s.%N` just before launch and after printing the diagnostic and exit status. Have the agent read that result and immediately request another timestamp. Subtract launch time from both later timestamps and round outwards. The shell returns its output together, so receipt falls between completion and that next call. The upper bound includes the agent's response time. Exact receipt is unavailable.

## GitHub Actions

The pinned push had one `check` run. It used Ubuntu 26.04, Node 24.22.3, a frozen install and zero Turbo hits. The four preceding `main` pushes give context across revisions, not repeated trials of the pin. All times are seconds, including failed attempts.

| Push (attempt 1) | Queue | Job | Of which `pnpm check` | Queue + job | Result |
| --- | ---: | ---: | ---: | ---: | --- |
| [e1056b70](https://github.com/to11ai/nigel/actions/runs/48976220623/attempts/1) | 3 | 228 | 212 | 231 | `runner/wait.test.ts:846` expected 3100 to be below 2000 |
| [57d1871d](https://github.com/to11ai/nigel/actions/runs/48975457763/attempts/1) | 3 | 243 | 220 | 246 | Passed |
| [2718592e](https://github.com/to11ai/nigel/actions/runs/48974741972/attempts/1) | 3 | 229 | 212 | 232 | Passed |
| [b8c6dc37](https://github.com/to11ai/nigel/actions/runs/48974019536/attempts/1) | 3 | 242 | 222 | 245 | Passed |
| [238ed1d1](https://github.com/to11ai/nigel/actions/runs/48971692434/attempts/1) | 3 | 250 | 226 | 253 | `runs/prompt.test.ts` timed out at 5 s |
| Median across pushes | 3 | 242 | 220 | 245 | 3 passed, 2 failed |

Even the fastest job exceeded 180 s without the queue. To recompute, take the run ID from each link and use `gh run view RUN_ID --attempt 1 --json headSha,createdAt,jobs`. Queue includes dispatch from run creation to the sole job's `startedAt`. Job and check step each span their own `startedAt` to `completedAt` at whole-second resolution. The job includes setup, install and cleanup.

## Missing observations

No local trials or CI timestamps in the tables were missing. Passing checks had no failure to deliver. GitHub timestamps do not show when an agent received a diagnostic. There are no measurements here for editor feedback (<200 ms), incremental analysis (<1 s) or minimized failure replay (<10 s). A cached success measures none of these. The local passes do not explain either CI failure.
