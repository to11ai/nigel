// A runner reports the end of a running attempt (see The end of an attempt
// in docs/design/runs-and-sandboxes.md#runs-runners-and-workspaces).

import { DateTime, Effect, Schema } from 'effect'
import { checkValue, compileSchema } from '../definition/declared-schema.ts'
import { zeroHolder, zeroRefused } from '../definition/words.ts'
import {
  endAtTaskLimit,
  type RunOutcome,
  recordEnd,
  taskTimeUsedUp,
} from '../engine/end-run.ts'
import { graphOf } from '../engine/graph.ts'
import { readState } from '../engine/state.ts'
import {
  canonical,
  unsafeNumberAt,
  zeroCharacterAt,
} from '../store/canonical.ts'
import { defaults } from '../store/defaults.ts'
import type { Actor } from '../store/event.ts'
import { fileFaults, type PayloadOf, type Usage } from '../store/event-types.ts'
import { Name, Text } from '../store/input.ts'
import { loadDefinition } from '../store/snapshots.ts'
import { isObject } from '../store/structure.ts'
import type { TaskContext } from '../store/with-task.ts'
import { RunnerInputError } from './errors.ts'
import { type LockedRun, redirectPending, withAttempt } from './fence.ts'
import { recordGiveBack } from './give-back.ts'
import { ReadFile, runnerInput, validFile } from './input.ts'
import { endedInPause } from './pause.ts'
import { isFailureReason } from './reasons.ts'

// Why the file and the reason are no types of a text: the way in judges
// both. A file is checked under the lock of its task, and one that does not
// fit appends `result.rejected`, which a decode before the
// lock cannot write. A reason is one of the list of reasons, and any other
// text is refused with the input `reason`.
const ActionResult = Schema.Struct({
  ok: Schema.Boolean,
  exit_code: Schema.Number,
  file: Schema.optionalKey(Schema.Unknown),
})

/**
 * What an action run hands in when it succeeded: `ok` and `exit_code`, which
 * the runner sets, and what the command wrote to its result file.
 */
export type ActionResult = typeof ActionResult.Type

const ReportedFile = Schema.Union([
  Schema.Struct({
    path: Text,
    fault: Schema.Literals(fileFaults),
  }),
  Schema.Struct({ path: Text, ...ReadFile.fields }),
])
type ReportedFile = typeof ReportedFile.Type
export type ReportedFiles = ReadonlyMap<string, ReportedFile>

const ReportedOutcome = Schema.Union([
  Schema.Struct({
    state: Schema.Literal('succeeded'),
    /** The result of an action; an agent run hands in none here. */
    result: Schema.optional(ActionResult),
    /** What the runner found at each path that the stage declares. */
    files: Schema.optionalKey(Schema.Array(ReportedFile)),
  }),
  Schema.Struct({ state: Schema.Literal('failed'), reason: Schema.String }),
])

/** How the runner says that an attempt ended. */
export type ReportedOutcome = typeof ReportedOutcome.Type

const AttemptEnd = Schema.Struct({
  run: Name.run,
  attempt: Schema.Number,
  /** The active time of the attempt in milliseconds. */
  activeMs: Schema.Number,
  outcome: ReportedOutcome,
})

export type AttemptEnd = typeof AttemptEnd.Type

/**
 * Ends a running attempt through the fence. The reply says whether the run
 * was queued again. When the runner reports success for an agent run, the
 * run ends with its kept result. A kept result also wins over a failure
 * report. Without one, the success report counts as a
 * give-back if it crossed a redirect, and otherwise fails the run with
 * `no_result`. A result of an action that fails a check appends
 * `result.rejected`. A successful command then fails the run with
 * `result_invalid`; a failed command keeps its verdict alone. A run that
 * could not run is tried again within limits. A reason that is not in the
 * list, and an input that does not fit, are a `RunnerInputError`, and
 * nothing is written.
 */
export const endAttempt = runnerInput(
  AttemptEnd,
  (end) =>
    Effect.gen(function* () {
      if (!Number.isSafeInteger(end.activeMs) || end.activeMs < 0) {
        return yield* new RunnerInputError({
          input: 'active_ms',
          message:
            'the active time is a whole number of milliseconds, 0 or more',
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
      const files = new Map<string, ReportedFile>()
      if (reported.state === 'succeeded') {
        for (const file of reported.files ?? []) {
          if (files.has(file.path) || ('digest' in file && !validFile(file))) {
            return yield* new RunnerInputError({
              input: 'outcome',
              message:
                'report each path once, with a fault or a lowercase SHA-256 digest and a whole number of bytes',
            })
          }
          files.set(file.path, file)
        }
      }
      return yield* withAttempt(end.run, end.attempt, (context, run) =>
        Effect.gen(function* () {
          const actor: Actor = { kind: 'runner', id: String(run.holder) }
          // Why check under the lock: submit_result may have committed even
          // when the runner lost its reply. A redirect clears that result.
          const effective =
            reported.state === 'failed' &&
            run.kind === 'agent' &&
            run.result !== null
              ? { state: 'succeeded' as const }
              : reported
          if (effective.state === 'failed') {
            const reply = yield* tryAgain(
              context,
              run,
              end,
              effective.reason,
              actor,
            )
            if (reply !== undefined) return reply
          }
          const outcome = yield* outcomeOf(context, run, effective, actor)
          if (outcome === 'give_back') {
            return yield* recordGiveBack(context, run, end)
          }
          yield* recordEnd(context, {
            run: run.id,
            attempt: end.attempt,
            outcome,
            files,
            activeMs: end.activeMs,
            actor,
          })
          return { queued: false }
        }),
      )
    }),
  {
    // Why before decoding: a union drops the members of the other form.
    bound: ({ outcome }) =>
      outcome.state === 'succeeded' &&
      outcome.files?.some(
        (file) => 'fault' in file && ('digest' in file || 'size' in file),
      )
        ? Effect.fail(
            new RunnerInputError({
              input: 'outcome',
              message:
                'report either the fault or the digest and size of a file, never both',
            }),
          )
        : Effect.void,
  },
)

// The reasons of an attempt that could not run and changed nothing.
const couldNotRun = new Set(['could_not_run', 'reported_could_not_run'])

// Queues a run whose attempt could not run again, with no holder and a time
// for its next try, and appends `run.retried`; the task adds the active
// time. The pause doubles with each such end of the run, up to the longest.
// It gives no reply and writes nothing for another reason or once the time
// since the first such end has reached the limit: the run then ends with
// its reason. Only the ends after the last pause of the run count.
const tryAgain = Effect.fnUntraced(function* (
  context: TaskContext,
  run: LockedRun,
  end: AttemptEnd,
  reason: string,
  actor: Actor,
) {
  if (!couldNotRun.has(reason)) return
  const { tx, task, at, save, append } = context
  const [before] = yield* tx.query(
    `select count(*)::int as tries, min(at) as since from events
      where task = $1 and run = $2 and type = 'run.retried'
        and position > (
          select coalesce(max(e.position), 0) from events e
           where e.task = $1 and e.run = $2 and ${endedInPause})`,
    [task.id, run.id],
  )
  const tries = Number(before?.tries ?? 0)
  const { firstPauseMs, longestPauseMs, giveUpAfterMs } = defaults.couldNotRun
  const now = DateTime.toEpochMillis(at)
  // Why a test for a date: `since` is null before the first such end.
  const since = before?.since
  if (since instanceof Date && now - since.getTime() >= giveUpAfterMs) {
    return
  }
  // A run whose task has no time left after this attempt is not queued
  // again: it fails with `budget_time`, and its own report ended the
  // attempt, so `run.ended` counts the active time.
  if (yield* taskTimeUsedUp(context, end.activeMs)) {
    yield* endAtTaskLimit(context, {
      run: run.id,
      attempt: end.attempt,
      activeMs: end.activeMs,
    })
    return { queued: false }
  }
  const pauseMs = Math.min(firstPauseMs * 2 ** tries, longestPauseMs)
  const nextTry = DateTime.add(at, { milliseconds: pauseMs })
  const [queued] = yield* tx.query(
    `update runs set state = 'queued', holder = null, deadline = null,
            next_try = $2, active_ms = active_ms + $3
      where id = $1
      returning usage`,
    [run.id, DateTime.toDate(nextTry), end.activeMs],
  )
  const { activeMs } = yield* readState(tx, task.id)
  yield* save({ activeMs: activeMs + end.activeMs })
  yield* append({
    type: 'run.retried',
    payload: {
      reason: reason as PayloadOf<'run.retried'>['reason'],
      next_try: DateTime.formatIso(nextTry),
      active_ms: end.activeMs,
      usage: queued?.usage as Usage,
    },
    actor,
    run: run.id,
    attempt: end.attempt,
  })
  return { queued: true }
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
    if (run.result !== null) {
      return { state: 'succeeded', result: run.result } satisfies RunOutcome
    }
    // Why: the runner may have ended its session before it learned of the
    // redirect. The next attempt reads the instruction in its prompt.
    if (yield* redirectPending(context, run.id)) return 'give_back' as const
    return { state: 'failed', reason: 'no_result' } satisfies RunOutcome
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
  const errors = yield* actionErrors(context, run.stage, handed)
  if (errors.length > 0) {
    yield* context.append({
      type: 'result.rejected',
      payload: { errors },
      actor,
      run: run.id,
      ...(run.attempt === undefined ? {} : { attempt: run.attempt }),
    })
    if (!handed.ok) {
      return {
        state: 'succeeded',
        result: { ok: false, exit_code: handed.exit_code },
      } satisfies RunOutcome
    }
    return { state: 'failed', reason: 'result_invalid' } satisfies RunOutcome
  }
  return {
    state: 'succeeded',
    result: actionResult(handed),
  } satisfies RunOutcome
})

/**
 * The result of an action: what the command wrote, with `ok` and
 * `exit_code`. A file that holds no object adds nothing.
 */
export const actionResult = (handed: ActionResult) => ({
  ...(isObject(handed.file) ? handed.file : {}),
  ok: handed.ok,
  exit_code: handed.exit_code,
})

// What the canonical form of the result as a member adds around the result.
const wrapper = '{"result":}'

/** A part of a result that does not fit: its JSON pointer and a message. */
export interface ResultError {
  readonly path: string
  readonly message: string
}

/**
 * What does not fit in the form of a result, in the order of the checks:
 * the canonical form takes it, it is at most the bytes of one result, it
 * holds no zero character, and it holds only numbers that every language
 * reads alike. It gives the first fault alone. The path of a name with a
 * zero character is the path of its map, and the path of another fault
 * holds U+FFFD in the place of such a character, so every path can be
 * stored.
 * `pushes` says who pushes a file that holds a long text, such
 * as `the command pushes`.
 */
export const formErrors = Effect.fnUntraced(function* (
  result: unknown,
  pushes: string,
) {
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
        message: `the result is larger than ${limit / 1024} KB; put a long text into a file that ${pushes}`,
      },
    ]
  }
  const zero = zeroCharacterAt(result)
  if (zero !== undefined) {
    return [
      {
        path: zero.at || '/',
        message: `${zeroHolder(zero)} ${zeroRefused}`,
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
  return []
})

/**
 * The declared stage of the definition of the task, as its snapshot holds
 * it, or nothing for a stage that the definition does not have.
 */
export const declaredStage = Effect.fnUntraced(function* (
  context: TaskContext,
  stage: string,
) {
  const { task } = context
  const snapshot = yield* loadDefinition(
    context.tx,
    task.project,
    task.definitionVersion,
  ).pipe(Effect.orDie)
  const declared: Readonly<Record<string, unknown>> | undefined =
    graphOf(snapshot).stage(stage)?.stage
  return declared
})

/**
 * Checks a value against a result schema of a stage with the one function
 * that checks a value against a declared schema: nothing when it fits, and
 * otherwise the first part that does not fit.
 */
export const schemaErrors = Effect.fnUntraced(function* (
  stage: string,
  declared: unknown,
  value: unknown,
) {
  const { schema } = compileSchema(declared)
  if (schema === undefined) {
    return yield* Effect.die(
      new Error(`the result schema of the stage ${stage} does not compile`),
    )
  }
  const mismatch = checkValue(schema, value)
  return mismatch === undefined ? [] : [mismatch]
})

/**
 * What does not fit in the result of an action of the stage: its form
 * always, and its schema without `ok` and `exit_code` when `ok` is true. The
 * file of a failed command skips only the schema check.
 */
export const actionErrors = Effect.fnUntraced(function* (
  context: TaskContext,
  stage: string,
  handed: ActionResult,
) {
  const form = yield* formErrors(actionResult(handed), 'the command pushes')
  if (form.length > 0) return form
  if (!handed.ok) return []
  if (handed.file !== undefined && !isObject(handed.file)) {
    return [{ path: '/', message: 'the result file holds no JSON object' }]
  }
  const declared = yield* declaredStage(context, stage)
  if (declared?.result === undefined) return []
  return yield* schemaErrors(stage, declared.result, handed.file ?? {})
})
