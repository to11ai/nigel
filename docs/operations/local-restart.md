# Check local recovery after a crash

Can a detached command still act after its process group disappears? To check a trusted host, install the [pinned tools and dependencies](dependencies.md) and run the following from the repository root as a user other than root. No model or login is needed.

**Warning:** the [restart test](../../packages/engine/test/e2e/restart.acceptance.ts) starts real local processes as your user. It kills each test controller twice, leaving PostgreSQL and a detached child running for recovery. It uses two disposable installations, not your deployment.

```sh
pnpm --filter @nigel/engine exec vitest run --config test/e2e/acceptance.config.ts restart.acceptance --disableConsoleIntercept --reporter=verbose
```

Expect both cases to pass. The first crash interrupts a non-repeatable action. The second follows escalation. On each restart two `nigel up` processes compete for one folder. One must refuse startup and the other must report `recovery_required`. The thread must show one `retry` then `needs_person` for the same attempt across both restarts. Neither the original publication nor the escalation repeats. The competing task stays queued. The detached child still answers a new challenge, even with the original group absent. See [when a replacement is safe](../internals/run-lifecycle.md#when-a-replacement-is-safe).

Record the revision, host, runtime, dependencies, capacity and load with the results. Restart time runs from requesting the pair to both JSON replies. The separate warm `inspectLocalWork` probe checks the same workspace after startup, excluding the database and retry wait. Report unknown probes, holds, duplicate starts and escalations with denominators. Forced schedules establish neither incident rates nor safe timeouts. Keep the [existing limits](../design/implementation.md#default-numbers).

## Historical control

The 2026-12-17 sample at `510b2ed6` used one Amp orb: Debian 13, Linux 6.1.190+ x86_64, four CPUs, Node 26.13.1, pnpm 11.29.0, embedded-postgres 18.7.0-beta.19, `trusted_local` capacity four, one guarded action and one detached Node child per installation. This was not alpha host qualification.

| Guard record | First / second restart (ms) | First / second probe (ms) | Latest evidence unknown | Holds needing a person |
| --- | ---: | ---: | ---: | ---: |
| Intact | 6397 / 1422 | 2.411 / 1.389 | 0/2 | 2/2 |
| Removed after loss | 6483 / 1318 | 0.946 / 0.585 | 2/2 | 2/2 |

The folder lock rejected 4/4 competitors. Across four queue observations, 0/2 competing tasks started. Both actions had unknown outcomes, 2/2 escalated once and 0/2 escalated again. Both detached children answered after the second restart. The maximum observed probe rounded up to 3 ms, or 6 ms for two, excluding the grace period and bookkeeping. First restarts took 4975 and 5164 ms longer than second restarts from unrounded samples, consistent with one five-second wait.

The [later qualification](https://github.com/to11ai/nigel/issues/638#issuecomment-7834253030) covers only the selected coordinator Linux orb at its recorded revision. Neither sample covers other hosts, macOS, power loss, slow storage, other loads or real harnesses.
