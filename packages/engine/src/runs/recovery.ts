import { DateTime, Effect, Schema } from 'effect'
import { engine } from '../engine/enter.ts'
import { TaskRefusedError } from '../engine/errors.ts'
import { ownerInput } from '../engine/input.ts'
import { textFault } from '../engine/move.ts'
import { defaults } from '../store/defaults.ts'
import { ExecutionEvidence, type PayloadOf } from '../store/event-types.ts'
import { InputActor, Name, Text } from '../store/input.ts'
import { type TaskContext, withTask } from '../store/with-task.ts'
import { lockRun, taskOfRun } from './fence.ts'
import { runnerInput } from './input.ts'

const execution = { run: Name.run, attempt: Schema.Int }

const pending = Effect.fnUntraced(function* (
  context: TaskContext,
  run: string,
  attempt: number,
) {
  const { tx, task } = context
  const locked = yield* lockRun(tx, task.id, run)
  if (locked?.attempt !== attempt) return
  const [row] = yield* tx.query(
    `select cleanup_pending from unresolved_executions
      where run = $1 and attempt = $2 and termination_pending`,
    [run, attempt],
  )
  if (!row) return
  const [last] = yield* tx.query(
    `select cursor, at, payload from events
      where task = $1 and run = $2 and attempt = $3 and type = 'execution.inspected'
      order by position desc limit 1`,
    [task.id, run, attempt],
  )
  return {
    cleanup: Boolean(row.cleanup_pending),
    last: last && {
      cursor: String(last.cursor),
      at: (last.at as Date).getTime(),
      payload: last.payload as PayloadOf<'execution.inspected'>,
    },
  }
})

const release = (
  context: TaskContext,
  run: string,
  attempt: number,
  cleanup: boolean,
) =>
  context.tx.query(
    cleanup
      ? `update unresolved_executions set termination_pending = false where run = $1 and attempt = $2`
      : `delete from unresolved_executions where run = $1 and attempt = $2`,
    [run, attempt],
  )

/** The controller supplies provider evidence, never a report of the old attempt. */
export const inspectExecution = runnerInput(
  Schema.Struct({ ...execution, evidence: ExecutionEvidence }),
  ({ run, attempt, evidence }) =>
    Effect.gen(function* () {
      const task = yield* taskOfRun(run)
      return yield* withTask(task, (context) =>
        Effect.gen(function* () {
          const current = yield* pending(context, run, attempt)
          if (!current) return { stale: true } as const
          const { last } = current
          if (evidence === 'verified_stop') {
            yield* release(context, run, attempt, current.cleanup)
            yield* context.append({
              type: 'execution.inspected',
              run,
              attempt,
              actor: engine,
              payload: {
                scope: 'machine',
                evidence,
                risk: 'none',
                outcome: 'verified',
              },
            })
            return { verified: true } as const
          }
          // A failed probe cannot supersede an occupied group.
          const observation =
            evidence === 'unknown' && last?.payload.evidence === 'occupied'
              ? 'occupied'
              : evidence
          if (
            last?.payload.outcome === 'needs_person' &&
            last.payload.evidence === observation
          )
            return { cursor: last.cursor }
          const delay = defaults.local.killDelayMs
          if (last?.payload.outcome === 'retry') {
            const retryAfterMs =
              last.at + delay - DateTime.toEpochMillis(context.at)
            if (retryAfterMs > 0) return { retryAfterMs }
          }
          const event = yield* context.append({
            type: 'execution.inspected',
            run,
            attempt,
            actor: engine,
            payload: {
              scope: 'machine',
              evidence: observation,
              risk:
                observation === 'groups_absent'
                  ? 'detached_work'
                  : 'may_still_act',
              outcome: last ? 'needs_person' : 'retry',
            },
          })
          return last ? { cursor: event.cursor } : { retryAfterMs: delay }
        }),
      )
    }),
)

/** Accept only the risk shown to this person, even when the task has ended. */
export const acceptExecutionRisk = ownerInput(
  Schema.Struct({ ...execution, cursor: Text, actor: InputActor, note: Text }),
  ({ run, attempt, cursor, actor, note }) =>
    Effect.gen(function* () {
      if (actor.kind !== 'user')
        return yield* new TaskRefusedError({
          input: 'actor',
          message: 'Only a person can accept execution risk.',
        })
      const fault = textFault('note', note, defaults.gate.noteBytes)
      if (fault)
        return yield* new TaskRefusedError({ input: 'note', message: fault })
      const task = yield* taskOfRun(run)
      return yield* withTask(task, (context) =>
        Effect.gen(function* () {
          const current = yield* pending(context, run, attempt)
          const last = current?.last
          if (
            !current ||
            last?.cursor !== cursor ||
            last.payload.outcome !== 'needs_person' ||
            last.payload.evidence === 'occupied' ||
            last.payload.risk === 'none'
          )
            return false
          yield* release(context, run, attempt, current.cleanup)
          yield* context.append({
            type: 'execution.risk_accepted',
            run,
            attempt,
            actor,
            trust: 'person',
            payload: {
              scope: 'machine',
              inspection: cursor,
              risk: last.payload.risk,
              note,
            },
          })
          return true
        }),
      )
    }),
)
