// A runner claims the queued run of the oldest task that it can execute, and
// the claim starts an attempt with a lease (see Runs and leases in
// docs/design/runs-and-sandboxes.md#runs-runners-and-workspaces).

import { DateTime, Effect } from 'effect'
import { engine } from '../engine/enter.ts'
import { buildSpec, type RunSpec, recordOf } from '../engine/spec.ts'
import { Database } from '../store/database.ts'
import { defaults } from '../store/defaults.ts'
import { noUsage } from '../store/event-types.ts'
import { withTask } from '../store/with-task.ts'
import { RunnerInputError } from './errors.ts'
import { lockRun, wantsRun } from './fence.ts'

/** What a runner claims with. */
export interface Claim {
  /** The id of the runner, which the control plane takes from the runner. */
  readonly runner: string
  /** The sandbox providers that the runner has. */
  readonly providers: ReadonlyArray<string>
  /** For each harness type, the versions that the adapters of the runner name. */
  readonly harnesses: Readonly<Record<string, ReadonlyArray<string>>>
}

/** What the runner gets for the attempt that its claim started. */
export interface Claimed {
  readonly run: string
  /** Every later call names the run and this attempt. */
  readonly attempt: number
  readonly leaseMs: number
  readonly heartbeatMs: number
  readonly task: string
  readonly project: string
  readonly stage: string
  readonly kind: 'agent' | 'action'
  /** The spec of the run: the runner needs nothing else to start it. */
  readonly spec: RunSpec
}

/**
 * Claims a queued run whose provider the runner has: the oldest task first,
 * and within one task the oldest run. It reads the candidates without a lock
 * and tries each in a change to its task, which locks the task and then the
 * run. It takes the first run that is still queued and that its task wants,
 * and writes nothing for the others. It gives nothing when it finds none.
 * The change that takes the run builds its spec and appends `run.spec` after
 * `run.started`.
 */
export const claimRun = (claim: Claim) =>
  Effect.gen(function* () {
    if (claim.runner === '') {
      return yield* new RunnerInputError({
        input: 'runner',
        message: 'a runner claims with its id, which is not empty',
      })
    }
    const candidates = yield* (yield* Database).query(
      `select id, task from runs
        where state = 'queued' and provider = any($1)
        order by task, id`,
      [claim.providers],
    )
    for (const candidate of candidates) {
      const claimed = yield* withTask(String(candidate.task), (context) =>
        Effect.gen(function* () {
          const { tx, task, at, append } = context
          const run = yield* lockRun(tx, task.id, String(candidate.id))
          if (run?.state !== 'queued' || !(yield* wantsRun(context, run))) {
            return undefined
          }
          const attempt = (run.attempt ?? 0) + 1
          const { leaseMs, heartbeatMs } = defaults.lease
          yield* tx.query(
            `update runs set state = 'running', holder = $2, deadline = $3,
                    usage = $4
              where id = $1`,
            [
              run.id,
              claim.runner,
              DateTime.toDate(DateTime.add(at, { milliseconds: leaseMs })),
              JSON.stringify(noUsage),
            ],
          )
          yield* append({
            type: 'run.started',
            payload: { runner: claim.runner },
            actor: { kind: 'runner', id: claim.runner },
            run: run.id,
            attempt,
          })
          const spec = yield* buildSpec(context, run, attempt)
          yield* append({
            type: 'run.spec',
            payload: recordOf(spec),
            actor: engine,
            run: run.id,
            attempt,
          })
          return {
            run: run.id,
            attempt,
            leaseMs,
            heartbeatMs,
            task: task.id,
            project: task.project,
            stage: run.stage,
            kind: run.kind,
            spec,
          } satisfies Claimed
        }),
      )
      if (claimed !== undefined) return claimed
    }
    return undefined
  })
