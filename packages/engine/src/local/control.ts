import { Cause, Deferred, Effect, Exit, Schedule } from 'effect'
import { workStep } from '../engine/background.ts'
import { Transcripts } from '../runner/transcripts.ts'
import { outstandingExecutions } from '../runs/executions.ts'
import { checkLeases } from '../runs/leases.ts'
import { defaults } from '../store/defaults.ts'
import { applyRetention } from '../store/retention.ts'
import {
  deletedTranscripts,
  type TranscriptAttempt,
  transcriptDeleted,
  unwantedTranscripts,
} from '../store/transcripts.ts'

const key = ({ run, attempt }: TranscriptAttempt) => `${run}.${attempt}`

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
  const objects = yield* Transcripts
  let reconcile = true
  yield* supervise(
    'Transcript cleanup',
    Effect.gen(function* () {
      const unwanted = yield* unwantedTranscripts()
      if (!reconcile && !unwanted.length) return
      // Read after the rows: releasing a holder can leave termination pending.
      const protectedAttempts = new Set(
        (yield* outstandingExecutions)
          .filter((e) => e.held || e.terminationPending)
          .map(key),
      )
      const [, failures] = yield* Effect.partition(unwanted, (row) => {
        if (row.runner !== null || protectedAttempts.has(key(row)))
          return Effect.void
        return Effect.andThen(
          objects.delete(row),
          transcriptDeleted(row.run, row.attempt),
        )
      })
      if (reconcile) {
        const late = yield* deletedTranscripts(yield* objects.list())
        const [, missed] = yield* Effect.partition(late, (row) =>
          protectedAttempts.has(key(row)) ? Effect.void : objects.delete(row),
        )
        if (missed.length) return yield* Effect.fail(missed)
        reconcile = false
      }
      if (failures.length) return yield* Effect.fail(failures)
    }),
  )
})
