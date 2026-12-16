import { Cause, Deferred, Effect, Exit, Schedule } from 'effect'
import { workStep } from '../engine/background.ts'
import { checkLeases } from '../runs/leases.ts'
import { defaults } from '../store/defaults.ts'
import { applyRetention } from '../store/retention.ts'

export const startControl = Effect.fnUntraced(function* (
  initialized: Deferred.Deferred<void>,
  stderr: (line: string) => void,
) {
  // Why separate schedules: a backlog of due actions must not delay a lease check.
  function supervise<A, E, R>(name: string, work: Effect.Effect<A, E, R>) {
    let failed = false
    const check = Effect.gen(function* () {
      const result = yield* Effect.exit(work)
      if (Exit.isFailure(result)) {
        if (Cause.hasInterrupts(result.cause))
          return yield* Effect.failCause(result.cause)
        if (!failed) stderr(`${name} failed. Retrying.`)
        failed = true
      } else if (failed) {
        stderr(`${name} recovered.`)
        failed = false
      }
    })
    return Effect.forkScoped(
      Deferred.await(initialized).pipe(
        Effect.andThen(
          Effect.repeat(check, Schedule.fixed(defaults.lease.checkMs)),
        ),
      ),
    )
  }

  let started = true
  yield* supervise(
    'Lease check',
    Effect.gen(function* () {
      yield* checkLeases({ started })
      started = false
    }),
  )
  yield* supervise(
    'Gate expiry and unblocking',
    Effect.repeat(workStep, { while: Boolean }),
  )
  yield* supervise('Retention', applyRetention())
})
