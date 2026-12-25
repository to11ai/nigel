// The fence of an attempt: every runner call that names an attempt goes
// through it, in one change to the task of the run, except a confirmation and
// a repeated tool call with a kept reply (see
// docs/internals/run-lifecycle.md#who-may-write).

import { Effect } from 'effect'
import { byStage, readState } from '../engine/state.ts'
import { Database, type Statements } from '../store/database.ts'
import { NotFoundError } from '../store/not-found.ts'
import { type TaskContext, withTask } from '../store/with-task.ts'
import { AttemptRefusedError } from './errors.ts'

/** A run as the fence and the claim read it under the lock of its task. */
export interface LockedRun {
  readonly id: string
  readonly state: string
  readonly stage: string
  readonly entry: number
  readonly kind: 'agent' | 'action'
  /** The newest attempt, or nothing before the first one started. */
  readonly attempt: number | undefined
  /** The runner that holds the newest attempt, or nothing. */
  readonly holder: string | undefined
  readonly result: unknown
  readonly resultSources: ReadonlyArray<string> | null
  /** The time before which no claim takes it, or nothing. */
  readonly nextTry: Date | undefined
}

/**
 * Locks the row of a run of the task, after the task. A run that is not
 * there, or of another task, gives nothing.
 */
export const lockRun = Effect.fnUntraced(function* (
  tx: Statements,
  task: string,
  run: string,
) {
  const [row] = yield* tx.query(
    `select state, stage, entry, kind, attempt, holder, result, result_sources, next_try from runs
      where id = $1 and task = $2 for update`,
    [run, task],
  )
  if (row === undefined) return undefined
  return {
    id: run,
    state: String(row.state),
    stage: String(row.stage),
    entry: Number(row.entry),
    kind: row.kind as LockedRun['kind'],
    attempt: row.attempt === null ? undefined : Number(row.attempt),
    holder: row.holder === null ? undefined : String(row.holder),
    result: row.result as unknown,
    resultSources: row.result_sources as LockedRun['resultSources'],
    nextTry: row.next_try === null ? undefined : (row.next_try as Date),
  } satisfies LockedRun
})

// The states of a task in which it wants the run of its stage.
const wanting = new Set(['open', 'waiting'])

/**
 * Whether the task wants the run: the task is open or waits, and stands at
 * the stage and the entry of the run. A task that waits at a gate stands at
 * the gate, which has no run.
 */
export const wantsRun = Effect.fnUntraced(function* (
  context: TaskContext,
  run: LockedRun,
) {
  const state = yield* readState(context.tx, context.task.id)
  return (
    wanting.has(state.state) &&
    state.stage === run.stage &&
    byStage(state.visits, run.stage) === run.entry
  )
})

/**
 * Whether the run has a steering message of the kind `redirect` that the
 * runner has not confirmed. While it has, the run takes no result. Why not
 * one that a removal emptied: no heartbeat hands it any more, so no runner
 * would confirm it.
 */
export const redirectPending = Effect.fnUntraced(function* (
  context: TaskContext,
  run: string,
) {
  const [pending] = yield* context.tx.query(
    `select 1 from steering
      where run = $1 and kind = 'redirect' and delivered_at is null
        and text <> ''
      limit 1`,
    [run],
  )
  return pending !== undefined
})

/** The states of a run whose attempt has not ended. */
export const liveAttempt: ReadonlySet<string> = new Set(['running', 'waiting'])

/**
 * The fence of one attempt, in a change to the task of the run: it locks the
 * run and gives it when the attempt is the current one of the run, has not
 * ended, and the task still wants the run. Otherwise it writes nothing and
 * fails with `AttemptRefusedError`, which says why. No check reads the
 * deadline. A run of another task, and an attempt that never started, are a
 * `NotFoundError`.
 */
export const checkAttempt = Effect.fnUntraced(function* (
  context: TaskContext,
  run: string,
  attempt: number,
) {
  const locked = yield* lockRun(context.tx, context.task.id, run)
  if (
    locked === undefined ||
    locked.attempt === undefined ||
    attempt > locked.attempt
  ) {
    return yield* new NotFoundError({
      what: 'attempt',
      id: `${run}/${attempt}`,
      message: `the run ${run} has no attempt ${attempt}`,
    })
  }
  if (attempt < locked.attempt) {
    return yield* new AttemptRefusedError({
      why: 'superseded',
      message: `the attempt ${locked.attempt} holds the run ${run}`,
    })
  }
  if (!liveAttempt.has(locked.state)) {
    return yield* new AttemptRefusedError({
      why: 'ended',
      message: `the attempt ${attempt} of the run ${run} has ended`,
    })
  }
  if (!(yield* wantsRun(context, locked))) {
    return yield* new AttemptRefusedError({
      why: 'unwanted',
      message: `the task ${context.task.id} no longer wants the run ${run}`,
    })
  }
  return locked
})

/** The task of a run, read without a lock. A run that is not there fails. */
export const taskOfRun = Effect.fnUntraced(function* (run: string) {
  const [found] = yield* (yield* Database).query(
    'select task from runs where id = $1',
    [run],
  )
  if (found === undefined) {
    return yield* new NotFoundError({
      what: 'run',
      id: run,
      message: `no run has the id ${run}`,
    })
  }
  return String(found.task)
})

/**
 * Runs `body` in one change to the task of the run, behind the fence of the
 * attempt (see `checkAttempt`). A run that is not there is a
 * `NotFoundError`.
 */
export const withAttempt = <A, E>(
  run: string,
  attempt: number,
  body: (context: TaskContext, run: LockedRun) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const task = yield* taskOfRun(run)
    return yield* withTask(task, (context) =>
      Effect.flatMap(checkAttempt(context, run, attempt), (locked) =>
        body(context, locked),
      ),
    )
  })
