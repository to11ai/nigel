// A runner reports the end of a running attempt (see The end of an attempt
// in docs/design/runs-and-sandboxes.md#runs-runners-and-workspaces).

import { Effect } from 'effect'
import { checkValue, compileSchema } from '../definition/declared-schema.ts'
import { type RunOutcome, recordEnd } from '../engine/end-run.ts'
import { graphOf } from '../engine/graph.ts'
import { canonical, unsafeNumberAt } from '../store/canonical.ts'
import { defaults } from '../store/defaults.ts'
import type { Actor } from '../store/event.ts'
import { loadDefinition } from '../store/snapshots.ts'
import { isObject } from '../store/structure.ts'
import type { TaskContext } from '../store/with-task.ts'
import { RunnerInputError } from './errors.ts'
import { type LockedRun, withAttempt } from './fence.ts'
import { isFailureReason } from './reasons.ts'

/**
 * What an action run hands in when it succeeded: `ok` and `exit_code`, which
 * the runner sets, and what the command wrote to its result file.
 */
export interface ActionResult {
  readonly ok: boolean
  readonly exit_code: number
  readonly file?: unknown
}

/** How the runner says that an attempt ended. */
export type ReportedOutcome =
  | {
      readonly state: 'succeeded'
      /** The result of an action; an agent run hands in none here. */
      readonly result?: ActionResult
    }
  | { readonly state: 'failed'; readonly reason: string }

export interface AttemptEnd {
  readonly run: string
  readonly attempt: number
  /** The active time of the attempt in milliseconds. */
  readonly activeMs: number
  readonly outcome: ReportedOutcome
}

/**
 * Ends a running attempt through the fence, and the run with it. An agent
 * run that succeeded ends with the result that it kept, or fails with
 * `no_result`. An action that succeeded is checked, and a result that fails
 * a check appends `result.rejected` and fails the run with `result_invalid`.
 * A reason that is not in the list, and an input that does not fit, are a
 * `RunnerInputError`, and nothing is written.
 */
export const endAttempt = (end: AttemptEnd) =>
  Effect.gen(function* () {
    if (!Number.isSafeInteger(end.activeMs) || end.activeMs < 0) {
      return yield* new RunnerInputError({
        input: 'active_ms',
        message: 'the active time is a whole number of milliseconds, 0 or more',
      })
    }
    if (
      end.outcome.state === 'failed' &&
      !isFailureReason(end.outcome.reason)
    ) {
      return yield* new RunnerInputError({
        input: 'reason',
        message: `${end.outcome.reason} is no reason of a failed run`,
      })
    }
    const reported = end.outcome
    return yield* withAttempt(end.run, end.attempt, (context, run) =>
      Effect.gen(function* () {
        const actor: Actor = { kind: 'runner', id: String(run.holder) }
        const outcome = yield* outcomeOf(context, run, reported, actor)
        yield* recordEnd(context, {
          run: run.id,
          attempt: end.attempt,
          outcome,
          activeMs: end.activeMs,
          actor,
        })
      }),
    )
  })

// How the run ends, from what the runner reported.
const outcomeOf = Effect.fnUntraced(function* (
  context: TaskContext,
  run: LockedRun,
  reported: ReportedOutcome,
  actor: Actor,
) {
  if (reported.state === 'failed') return reported satisfies RunOutcome
  const handed = reported.result
  if (run.kind === 'agent') {
    if (handed !== undefined) {
      return yield* new RunnerInputError({
        input: 'result',
        message: 'an agent run hands in its result with submit_result',
      })
    }
    return (
      run.result === null || run.result === undefined
        ? { state: 'failed', reason: 'no_result' }
        : { state: 'succeeded', result: run.result }
    ) satisfies RunOutcome
  }
  if (
    handed === undefined ||
    typeof handed.ok !== 'boolean' ||
    !Number.isSafeInteger(handed.exit_code)
  ) {
    return yield* new RunnerInputError({
      input: 'result',
      message:
        'an action that succeeded hands in ok as true or false and exit_code as a whole number',
    })
  }
  const errors = yield* actionErrors(context, run, handed)
  if (errors.length > 0) {
    yield* context.append({
      type: 'result.rejected',
      payload: { errors },
      actor,
      run: run.id,
      ...(run.attempt === undefined ? {} : { attempt: run.attempt }),
    })
    return { state: 'failed', reason: 'result_invalid' } satisfies RunOutcome
  }
  return {
    state: 'succeeded',
    result: actionResult(handed),
  } satisfies RunOutcome
})

// The result of an action: what the command wrote, with `ok` and
// `exit_code`. A file that holds no object adds nothing.
const actionResult = (handed: ActionResult) => ({
  ...(isObject(handed.file) ? handed.file : {}),
  ok: handed.ok,
  exit_code: handed.exit_code,
})

// What the canonical form of the result as a member adds around the result.
const wrapper = '{"result":}'

interface ResultError {
  readonly path: string
  readonly message: string
}

// What does not fit in the result of an action: its size and its numbers
// always, and its schema without `ok` and `exit_code` when `ok` is true. The
// file of a failed command is not checked.
const actionErrors = Effect.fnUntraced(function* (
  context: TaskContext,
  run: LockedRun,
  handed: ActionResult,
) {
  const result = actionResult(handed)
  // Why the result as a member: `run.ended` holds it one level down, and
  // the canonical form of that payload must take it.
  const form = yield* Effect.result(canonical({ result }))
  if (form._tag === 'Failure') {
    return [
      {
        path: form.failure.at.slice('/result'.length) || '/',
        message: form.failure.message,
      },
    ] satisfies ReadonlyArray<ResultError>
  }
  const limit = defaults.run.resultBytes
  const size = Buffer.byteLength(form.success, 'utf8') - wrapper.length
  if (size > limit) {
    return [
      {
        path: '/',
        message: `the result is larger than ${limit / 1024} KB; put a long text into a file that the command pushes`,
      },
    ]
  }
  const unsafe = unsafeNumberAt(result)
  if (unsafe !== undefined) {
    return [
      {
        path: unsafe || '/',
        message:
          'the number is not the same in every language; write it as text',
      },
    ]
  }
  if (!handed.ok) return []
  if (handed.file !== undefined && !isObject(handed.file)) {
    return [{ path: '/', message: 'the result file holds no JSON object' }]
  }
  const { task } = context
  const snapshot = yield* loadDefinition(
    context.tx,
    task.project,
    task.definitionVersion,
  ).pipe(Effect.orDie)
  const declared: Readonly<Record<string, unknown>> | undefined = graphOf(
    snapshot,
  ).stage(run.stage)?.stage
  if (declared?.result === undefined) return []
  const { schema } = compileSchema(declared.result)
  if (schema === undefined) {
    return yield* Effect.die(
      new Error(`the result schema of the stage ${run.stage} does not compile`),
    )
  }
  const mismatch = checkValue(schema, handed.file ?? {})
  return mismatch === undefined ? [] : [mismatch]
})
