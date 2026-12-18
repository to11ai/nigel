// An owner retries a failed run or hands in its result by hand (see A retry
// is a decision about the task, and A result by hand is a run without an
// attempt, in docs/design/runs-and-sandboxes.md#runs-runners-and-workspaces).
// Both keep the entry at which the task stands.

import { Effect, Schema } from 'effect'
import { quoted } from '../definition/words.ts'
import {
  actionErrors,
  actionResult,
  declaredStage,
  schemaErrors,
} from '../runs/end.ts'
import { formErrors, type ResultError } from '../runs/result-form.ts'
import { noFields } from '../runs/tool-call.ts'
import type { Statements } from '../store/database.ts'
import type { PayloadOf } from '../store/event-types.ts'
import { newId } from '../store/ids.ts'
import { InputActor, Name, StoredJson, Text } from '../store/input.ts'
import { isObject } from '../store/structure.ts'
import { type TaskContext, withTask } from '../store/with-task.ts'
import { armFailed } from './background.ts'
import { Writer } from './create.ts'
import { TaskRefusedError } from './errors.ts'
import { ownerInput } from './input.ts'
import { addComment, changeEvidence } from './move.ts'
import { byStage, type ProcessState, readState } from './state.ts'
import { walk } from './walk.ts'

/** A retry of the stage at which a task needs a decision. */
export const TaskRetry = Schema.Struct({
  task: Name.task,
  failure: Text,
  /** Masked by the layer that calls, before it calls. */
  comment: Schema.optional(Text),
  writer: Writer,
  actor: InputActor,
})
export type TaskRetry = typeof TaskRetry.Type

// Why the decision event: comments advance the head, and a replacement
// failure can have exactly the same reason as the one it replaces.
export const retryFailure = Effect.fnUntraced(function* (
  tx: Statements,
  task: string,
  reason: string | undefined,
) {
  if (reason !== 'engine_fault' && !reason?.startsWith('run_failed:')) return
  const [event] = yield* tx.query(
    `select cursor from events where task = $1 and type = 'task.needs_decision'
       order by position desc limit 1`,
    [task],
  )
  if (!event) return yield* Effect.die('Missing decision event')
  return String(event.cursor)
})

/** A result that an owner found outside, for the stage of the task. */
export const TaskResult = Schema.Struct({
  task: Name.task,
  stage: Text,
  /** A JSON value, as the stage takes it. */
  result: StoredJson,
  /** Where the result comes from. Masked by the layer that calls. */
  comment: Text,
  actor: InputActor,
})
export type TaskResult = typeof TaskResult.Type

/**
 * Retries a task that needs a decision, in one change. After a failed run it
 * marks the run as retried, appends `task.retried`, which names the run, and
 * the comment, and sets the task open: the walk then queues a new run of the
 * entry, with its key, once the budget allows it and every earlier run is
 * over. After `engine_fault` it arms the failed background actions and
 * queues no run. Every other state and reason is refused, and nothing is
 * written.
 */
export const retryTask = ownerInput(TaskRetry, (input) =>
  withTask(input.task, (context) =>
    Effect.gen(function* () {
      const { tx, task, append, save } = context
      const reason = yield* decisionReason(context)
      const failure = yield* retryFailure(tx, task.id, reason)
      if (!failure || failure !== input.failure)
        return yield* refuseState(
          context,
          reason,
          'a retry of the inspected failure',
        )
      if (reason === 'engine_fault') {
        const cursor = yield* armFailed(context, input)
        return yield* changeEvidence(context, cursor)
      }
      const run = yield* failedRun(context, yield* readState(tx, task.id))
      yield* tx.query('update runs set retried = true where id = $1', [run.id])
      const { cursor } = yield* append({
        type: 'task.retried',
        payload: { run: run.id },
        actor: input.actor,
      })
      yield* addComment(context, input)
      yield* save({ state: 'open', reason: null })
      yield* walk(context)
      const [queued] = yield* tx.query(
        "select id from runs where task = $1 and state = 'queued'",
        [task.id],
      )
      return {
        ...(yield* changeEvidence(context, cursor)),
        ...(queued && { run: String(queued.id) }),
      }
    }),
  ),
)

/**
 * Hands in the result of the stage at which a task needs a decision after a
 * failed run, in one change. The result is checked as the result of a run
 * of the stage: for an agent stage against its result schema, for an action
 * as an object with `ok` and `exit_code`, and the rest against its schema
 * when `ok` is true. A valid result becomes a new run of the entry that
 * never had an attempt and succeeded with the reason `by_hand`:
 * `run.queued`, then `result.submitted` and `run.ended` with the owner as
 * the actor and the level `person`, then the comment. The task is open, and
 * the walk judges the stage. Another state, an empty comment, another stage
 * and a result that does not fit are refused, and nothing is written.
 */
export const handInResult = ownerInput(TaskResult, (input) =>
  withTask(input.task, (context) =>
    Effect.gen(function* () {
      const { tx, task, at, append, save } = context
      const reason = yield* decisionReason(context)
      if (!reason?.startsWith('run_failed:')) {
        return yield* refuseState(context, reason, 'a result by hand')
      }
      if (input.comment.trim() === '') {
        return yield* new TaskRefusedError({
          input: 'comment',
          message: `a result by hand needs a comment that says where it comes from`,
        })
      }
      const state = yield* readState(tx, task.id)
      if (input.stage !== state.stage) {
        return yield* new TaskRefusedError({
          input: 'stage',
          message: `the task ${task.id} stands at the stage ${quoted(String(state.stage))}, and a result by hand is for that stage, not for ${quoted(input.stage)}`,
        })
      }
      const failed = yield* failedRun(context, state)
      const checked = yield* checkResult(context, failed.kind, input)
      if ('errors' in checked) {
        return yield* new TaskRefusedError({
          input: 'result',
          message: `the result does not fit the stage ${quoted(input.stage)}`,
          errors: checked.errors,
        })
      }
      const result = checked.result as PayloadOf<'result.submitted'>['result']
      const run = yield* newId('run', at)
      yield* tx.query(
        `insert into runs (id, task, stage, entry, kind, key, state, reason,
                           result, over)
         values ($1, $2, $3, $4, $5, $6, 'succeeded', 'by_hand', $7, true)`,
        [
          run,
          task.id,
          failed.stage,
          failed.entry,
          failed.kind,
          failed.key,
          JSON.stringify(result),
        ],
      )
      const { actor } = input
      yield* append({
        type: 'run.queued',
        payload: {
          stage: failed.stage,
          entry: failed.entry,
          kind: failed.kind,
        },
        actor,
        run,
      })
      yield* append({
        type: 'result.submitted',
        payload: { stage: failed.stage, result, by_hand: true },
        actor,
        trust: 'person',
        run,
      })
      const { cursor } = yield* append({
        type: 'run.ended',
        payload: {
          state: 'succeeded',
          result,
          reason: 'by_hand',
          active_ms: 0,
        },
        actor,
        trust: 'person',
        run,
      })
      yield* addComment(context, { ...input, writer: 'person' })
      yield* save({ state: 'open', reason: null })
      yield* walk(context)
      return { ...(yield* changeEvidence(context, cursor)), run }
    }),
  ),
)

// The reason for which the task needs a decision, or nothing for a task in
// another state.
const decisionReason = Effect.fnUntraced(function* (context: TaskContext) {
  const [row] = yield* context.tx.query(
    'select state, reason from tasks where id = $1',
    [context.task.id],
  )
  return row?.state === 'needs_decision' && typeof row.reason === 'string'
    ? row.reason
    : undefined
})

// Refuses a change that works only after a failed run.
const refuseState = (
  context: TaskContext,
  reason: string | undefined,
  what: string,
) =>
  Effect.fail(
    new TaskRefusedError({
      input: 'state',
      message: `the task ${context.task.id} ${
        reason === undefined
          ? `is ${context.task.state}`
          : `needs a decision for ${reason}`
      }, and ${what} works only after a failed run; move or cancel it instead`,
    }),
  )

// The newest run of the entry at which the task stands. A task that needs a
// decision after a failed run stands at the entry of that run.
const failedRun = Effect.fnUntraced(function* (
  context: TaskContext,
  state: ProcessState,
) {
  const stage = state.stage ?? ''
  const [row] = yield* context.tx.query(
    `select id, stage, entry, kind, key, state from runs
      where task = $1 and stage = $2 and entry = $3
      order by id desc limit 1`,
    [context.task.id, stage, byStage(state.visits, stage) ?? 0],
  )
  if (row?.state !== 'failed') {
    return yield* Effect.die(
      new Error(
        `the task ${context.task.id} needs a decision after a failed run, and the newest run of its entry did not fail`,
      ),
    )
  }
  return {
    id: String(row.id),
    stage: String(row.stage),
    entry: Number(row.entry),
    kind: row.kind as 'agent' | 'action',
    key: String(row.key),
  }
})

// Checks a result by hand as the result of a run of the stage, and gives
// the result that the run keeps or the errors of the check.
const checkResult = Effect.fnUntraced(function* (
  context: TaskContext,
  kind: 'agent' | 'action',
  input: TaskResult,
) {
  const { stage, result } = input
  if (kind === 'agent') {
    const form = yield* formErrors(result, 'you push')
    const errors =
      form.length > 0
        ? form
        : yield* schemaErrors(
            stage,
            (yield* declaredStage(context, stage))?.result ?? noFields,
            result,
          )
    return errors.length > 0 ? { errors } : { result }
  }
  const shape = actionShape(result)
  if (shape.length > 0) return { errors: shape }
  const { ok, exit_code, ...file } = result as Record<string, unknown>
  const handed = { ok: ok as boolean, exit_code: exit_code as number, file }
  const errors = yield* actionErrors(context, stage, handed)
  return errors.length > 0 ? { errors } : { result: actionResult(handed) }
})

// What does not fit in the shape of the result of an action: an object with
// `ok` as true or false and `exit_code` as a whole number.
function actionShape(result: unknown): ReadonlyArray<ResultError> {
  if (!isObject(result)) {
    return [
      {
        path: '/',
        message:
          'the result of an action is an object with ok as true or false and exit_code as a whole number',
      },
    ]
  }
  return [
    ...(typeof result.ok === 'boolean'
      ? []
      : [{ path: '/ok', message: 'ok is true or false' }]),
    ...(Number.isSafeInteger(result.exit_code)
      ? []
      : [{ path: '/exit_code', message: 'exit_code is a whole number' }]),
  ]
}
