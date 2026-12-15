import { Context, DateTime, Effect, Schema } from 'effect'
import { engine } from '../engine/enter.ts'
import { TaskRefusedError } from '../engine/errors.ts'
import { ownerInput } from '../engine/input.ts'
import { textFault } from '../engine/move.ts'
import { Database } from '../store/database.ts'
import { defaults } from '../store/defaults.ts'
import { ExecutionEvidence, type PayloadOf } from '../store/event-types.ts'
import { InputActor, Name, Text } from '../store/input.ts'
import {
  allowingRemoval,
  isRemovalMark,
  removalsByCursor,
  withStructure,
} from '../store/structure.ts'
import { eventColumns, eventOf } from '../store/thread.ts'
import { type TaskContext, withTask } from '../store/with-task.ts'
import { liveAttempt, lockRun, taskOfRun } from './fence.ts'
import { runnerInput } from './input.ts'

const execution = { run: Name.run, attempt: Schema.Int }

interface Execution {
  run: string
  attempt: number
  scope: 'machine'
  policy: NonNullable<PayloadOf<'run.started'>['recovery']>['policy'] | null
  terminationPending: boolean
  cleanupPending: boolean
  inspection:
    | (Omit<PayloadOf<'execution.inspected'>, 'scope'> & { cursor: string })
    | null
  accepted: { cursor: string; by: string; inspection: string } | null
}

/** Read holds and the evidence that released them in the same snapshot. */
export const executionRecovery = ownerInput(
  Schema.Struct({ task: Name.task }),
  ({ task }) =>
    Effect.gen(function* () {
      const rows = yield* (yield* Database).query(
        `select e.*, u.termination_pending, u.cleanup_pending, r.state as held_state
         from events e
         left join unresolved_executions u using (run, attempt)
         left join runs r on r.id = e.run and r.attempt = e.attempt and r.holder is not null
        where e.task = $1 and e.type in ('run.started', 'execution.inspected',
          'execution.risk_accepted', 'payload.removed') order by e.position`,
        [task],
      )
      const executions = new Map<string, Execution>()
      for (const [index, event] of withStructure(rows.map(eventOf)).entries()) {
        const { run, attempt, cursor, payload } = event
        if (!run || !attempt) continue
        const key = `${run}:${attempt}`
        if (event.type === 'run.started') {
          const started = payload as PayloadOf<'run.started'>
          // An ended attempt keeps its holder until confirmation or lease loss.
          const row = rows[index]
          const unconfirmed =
            typeof row?.held_state === 'string' &&
            !liveAttempt.has(row.held_state)
          executions.set(key, {
            run,
            attempt,
            scope: 'machine',
            policy: started.recovery?.policy ?? null,
            terminationPending:
              unconfirmed || Boolean(row?.termination_pending),
            cleanupPending: unconfirmed || Boolean(row?.cleanup_pending),
            inspection: null,
            accepted: null,
          })
          continue
        }
        const current = executions.get(key)
        if (!current) continue
        if (event.type === 'execution.inspected') {
          const { evidence, risk, outcome } =
            payload as PayloadOf<'execution.inspected'>
          current.inspection = { cursor, evidence, risk, outcome }
        } else if (event.type === 'execution.risk_accepted') {
          const { inspection } = payload as PayloadOf<'execution.risk_accepted'>
          current.accepted = { cursor, by: event.actor.id, inspection }
        }
      }
      return {
        task,
        executions: [...executions.values()].filter(
          (e) => e.terminationPending || e.cleanupPending || e.inspection,
        ),
      }
    }),
)

/** The control plane provides this only for an authorized human decision. */
export class RecoveryOwner extends Context.Service<
  RecoveryOwner,
  typeof InputActor.Type
>()('@nigel/engine/runs/RecoveryOwner') {}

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
    `select ${eventColumns}, first_value(at) over (order by position) as first_at from events
      where task = $1 and run = $2 and attempt = $3 and type = 'execution.inspected'
      order by position desc limit 1`,
    [task.id, run, attempt],
  )
  let payload = last?.payload
  if (last && isRemovalMark(payload)) {
    const removals = yield* tx.query(
      `select ${eventColumns} from events
        where task = $1 and type = 'payload.removed' and position > $2
        order by position`,
      [task.id, last.position],
    )
    const removal = allowingRemoval(
      eventOf(last),
      removalsByCursor(removals.map(eventOf)),
    )
    if (!removal) return
    payload = removal.kept
  }
  return {
    cleanup: Boolean(row.cleanup_pending),
    last: last && {
      cursor: String(last.cursor),
      firstAt: (last.first_at as Date).getTime(),
      payload: payload as PayloadOf<'execution.inspected'>,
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

const remaining = (firstAt: number, at: DateTime.Utc) =>
  firstAt + defaults.local.killDelayMs - DateTime.toEpochMillis(at)

/** A process timer can wake before the database reaches the retry time. */
export const inspectionDelay = runnerInput(
  Schema.Struct(execution),
  ({ run, attempt }) =>
    Effect.gen(function* () {
      const task = yield* taskOfRun(run)
      return yield* withTask(task, (context) =>
        Effect.gen(function* () {
          const last = (yield* pending(context, run, attempt))?.last
          return last?.payload.outcome === 'retry'
            ? remaining(last.firstAt, context.at)
            : 0
        }),
      )
    }),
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
          const retryAfterMs = !last
            ? defaults.local.killDelayMs
            : last.payload.outcome === 'retry'
              ? remaining(last.firstAt, context.at)
              : 0
          // Keep a newly occupied group without restarting the grace period.
          if (
            last &&
            retryAfterMs > 0 &&
            (observation !== 'occupied' || last.payload.evidence === 'occupied')
          )
            return { retryAfterMs }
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
              outcome: retryAfterMs > 0 ? 'retry' : 'needs_person',
            },
          })
          return retryAfterMs > 0 ? { retryAfterMs } : { cursor: event.cursor }
        }),
      )
    }),
)

/** Accept only the risk shown to this person, even when the task has ended. */
export const acceptExecutionRisk = ownerInput(
  Schema.Struct({ ...execution, cursor: Text, note: Text }),
  ({ run, attempt, cursor, note }) =>
    Effect.gen(function* () {
      const owner = yield* Effect.serviceOption(RecoveryOwner)
      if (
        owner._tag === 'None' ||
        owner.value.kind !== 'user' ||
        !Schema.is(InputActor)(owner.value) ||
        !owner.value.id.trim()
      )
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
          const event = yield* context.append({
            type: 'execution.risk_accepted',
            run,
            attempt,
            actor: owner.value,
            trust: 'person',
            payload: {
              scope: 'machine',
              inspection: cursor,
              risk: last.payload.risk,
              note,
            },
          })
          return {
            cursor: event.cursor,
            head: { task, cursor: event.cursor, hash: event.hash },
          }
        }),
      )
    }),
)
