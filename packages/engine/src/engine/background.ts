// Actions in the background (see Tasks and the thread in
// docs/design/tasks-and-process.md). An action inside the database claims
// its row by deleting it. An outside action keeps it until the act succeeds.

import { Cause, DateTime, Effect, Exit, RcMap, Schema, Semaphore } from 'effect'
import type { Admission } from '../runs/admission.ts'
import { Database } from '../store/database.ts'
import { defaults } from '../store/defaults.ts'
import { InputActor, Name, notThere, Text } from '../store/input.ts'
import { TransactionClock } from '../store/transaction-clock.ts'
import { type TaskContext, withTask } from '../store/with-task.ts'
import { Writer } from './create.ts'
import { needDecision } from './decision.ts'
import { engine } from './enter.ts'
import { TaskRefusedError } from './errors.ts'
import { expireGate } from './gates.ts'
import { ownerInput } from './input.ts'
import { addComment, refuseEnded } from './move.ts'
import { needsOf } from './needs.ts'
import { walk } from './walk.ts'

/** An action in the background, as its row names it. */
export const BackgroundAction = Schema.Struct({
  task: Name.task,
  kind: Schema.Literals(['unblock', 'expire']),
  /**
   * For `unblock`, the id of the needed task that ended; for `expire`, the
   * gate and its entry, as `<gate>:<entry>`.
   */
  key: Text,
  /** The failed attempts of the row when a worker took it. */
  attempts: Schema.optional(Schema.Number),
})
export type BackgroundAction = typeof BackgroundAction.Type

/** An owner arms the actions of a task that failed for good again. */
export const TaskArm = Schema.Struct({
  task: Name.task,
  /** Masked by the layer that calls, before it calls. */
  comment: Schema.optional(Text),
  writer: Writer,
  actor: InputActor,
})
export type TaskArm = typeof TaskArm.Type

/**
 * The pause after the failed attempt of that number, counted from 1, in
 * milliseconds: the first pause, doubled with each attempt, and the longest
 * pause at most.
 */
export const pauseAfter = (attempt: number): number =>
  Math.min(
    defaults.background.firstPauseMs * 2 ** (attempt - 1),
    defaults.background.longestPauseMs,
  )

/**
 * Runs one action in one change to its task, under the lock of that task
 * alone. It deletes the row and, when the row was there, due, not failed for
 * good and, when the action names them, with the attempts that the worker
 * saw, does the action. It gives whether it ran. A row that runs twice
 * appends nothing the second time. Why the check under the lock: another
 * worker can have taken the same row and counted a failure since. A key
 * with a zero character names no row, so it gives false and runs nothing,
 * and a task with one is not there. Why the way in answers for itself: the
 * worker calls it with a row that it read, and a key that names no row is
 * no fault of an input, as a row that is gone is none.
 */
export const runAction = ownerInput(
  BackgroundAction,
  (action: BackgroundAction) => action,
  (action) =>
    withTask(action.task, (context) =>
      Effect.gen(function* () {
        const deleted = yield* context.tx.query(
          `delete from background
            where task = $1 and kind = $2 and key = $3 and not failed
              and at <= $4 and ($5::integer is null or attempts = $5)
            returning task`,
          [
            action.task,
            action.kind,
            action.key,
            DateTime.toDate(context.at),
            action.attempts ?? null,
          ],
        )
        if (deleted.length === 0) return false
        if (action.kind === 'unblock') {
          yield* unblock(context)
        } else if (yield* expireGate(context, action.key)) {
          yield* walk(context)
        }
        return true
      }),
    ),
  (fault) =>
    fault.kind === 'names_nothing'
      ? Effect.fail(notThere(fault))
      : Effect.succeed(false),
)

const due = Effect.fnUntraced(function* (outside: boolean) {
  const database = yield* Database
  const clock = yield* TransactionClock
  const row = yield* database.transaction((tx) =>
    Effect.gen(function* () {
      const at = yield* clock.time(tx)
      const [row] = yield* tx.query(
        `select task, kind, key, attempts from background
          where not failed and at <= $1 and (kind = 'delete_file') = $2
          order by at, task collate "C", kind, key collate "C" limit 1`,
        [DateTime.toDate(at), outside],
      )
      return row
    }),
  )
  return row
})

/** Runs the oldest due unblock or expiry. */
export const workStep = Effect.gen(function* () {
  const row = yield* due(false)
  if (row === undefined) return false
  const action: BackgroundAction = {
    task: String(row.task),
    kind: row.kind as BackgroundAction['kind'],
    key: String(row.key),
    attempts: Number(row.attempts),
  }
  const exit = yield* Effect.exit(runAction(action))
  if (Exit.isFailure(exit)) {
    if (Cause.hasInterruptsOnly(exit.cause)) {
      return yield* Effect.failCause(exit.cause)
    }
    yield* countFailure(action, action.attempts ?? 0, faultOf(exit.cause))
  }
  return true
})

type DeleteFile = (task: string, digest: string) => Effect.Effect<void, unknown>

/** The runner and the worker share one instance in the process of 0.1.
 * Publish covers both the write of the bytes and the call that names them.
 * Why a permit apart from the database: neither operation may do file I/O
 * under the task lock, and a write between check and delete would be lost. */
export const fileActions = Effect.gen(function* () {
  const permits = yield* RcMap.make({
    lookup: (_task: string) => Semaphore.make(1),
  })
  const context = yield* Effect.context<
    Database | TransactionClock | Admission
  >()
  const database = yield* Database
  const discard = Effect.fnUntraced(
    function* (task: string, candidates: Set<string>, remove: DeleteFile) {
      if (!candidates.size) return
      const kept = yield* withTask(task, ({ tx }) =>
        tx.query(
          `select payload ->> 'digest' as digest from events
          where task = $1 and type = 'artifact.added' and not removed
            and payload ->> 'digest' = any($2::text[])
          union all select file_digest from background
          where task = $1 and kind = 'delete_file' and file_digest = any($2::text[])`,
          [task, [...candidates]],
        ),
      ).pipe(
        Effect.provideContext(context),
        // A lost commit reply can leave the new row invisible. Wait for
        // creation, then check in a fresh statement before discarding bytes.
        Effect.catchTag('NotFoundError', () =>
          database.transaction((tx) =>
            Effect.gen(function* () {
              yield* tx.query(
                'select pg_advisory_xact_lock(hashtextextended($1, 0))',
                [task],
              )
              const [created] = yield* tx.query(
                'select id from tasks where id = $1',
                [task],
              )
              return created ? undefined : []
            }),
          ),
        ),
      )
      if (!kept) return
      for (const row of kept) candidates.delete(String(row.digest))
      for (const digest of candidates)
        yield* remove(task, digest).pipe(
          Effect.catch(() =>
            Effect.logError('Could not remove unreferenced file', { task }),
          ),
        )
    },
    (effect, task) =>
      Effect.catch(effect, () =>
        Effect.logError('Could not check file references', { task }),
      ),
  )
  // The sandbox closes before the report. Keep the permit in the scope
  // that owns both, including retries after an uncertain commit.
  const publish = Effect.fnUntraced(function* (
    task: string,
    remove: DeleteFile,
  ) {
    const permit = yield* RcMap.get(permits, task)
    yield* Effect.acquireRelease(permit.take(1), () => permit.release(1), {
      interruptible: true,
    })
    const written = new Set<string>()
    yield* Effect.addFinalizer(() => discard(task, written, remove))
    return (digest: string) => {
      written.add(digest)
    }
  })
  const exclusive = <A, E, R>(task: string, act: Effect.Effect<A, E, R>) =>
    Effect.scoped(
      Effect.flatMap(RcMap.get(permits, task), (permit) =>
        permit.withPermit(act),
      ),
    )
  const deleteFileStep = Effect.fnUntraced(function* (remove: DeleteFile) {
    const row = yield* due(true)
    if (row === undefined) return false
    const task = String(row.task)
    return yield* exclusive(
      task,
      deleteFile(task, String(row.key), Number(row.attempts), remove),
    )
  })
  const recover = Effect.fnUntraced(function* (
    task: string,
    scan: Effect.Effect<Set<string>, unknown>,
    remove: DeleteFile,
  ) {
    const permit = yield* RcMap.get(permits, task)
    yield* permit.withPermitsIfAvailable(1)(
      Effect.flatMap(scan, (files) => discard(task, files, remove)),
    )
  }, Effect.scoped)
  return { publish, deleteFileStep, recover }
})

// A crash between the delete and its record leaves the row due again.
const deleteFile = Effect.fnUntraced(function* (
  task: string,
  key: string,
  attempts: number,
  remove: DeleteFile,
) {
  const digest = yield* withTask(task, ({ tx, at }) =>
    Effect.gen(function* () {
      const [current] = yield* tx.query(
        `select file_digest, exists (
         select 1 from events where task = $1 and type = 'artifact.added'
           and not removed and payload ->> 'digest' = file_digest
       ) as needed from background
        where task = $1 and kind = 'delete_file' and key = $2
          and attempts = $3 and not failed and at <= $4`,
        [task, key, attempts, DateTime.toDate(at)],
      )
      if (current === undefined) return undefined
      return current.needed ? null : String(current.file_digest)
    }),
  )
  if (digest === undefined) return false
  if (digest !== null) {
    const exit = yield* Effect.exit(Effect.suspend(() => remove(task, digest)))
    if (Exit.isFailure(exit)) {
      if (Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.interrupt
      yield* countFailure(
        { task, key, kind: 'delete_file' },
        attempts,
        faultOf(exit.cause),
      )
      return true
    }
  }
  yield* withTask(task, ({ tx }) =>
    tx.query(
      `delete from background where task = $1 and kind = 'delete_file' and key = $2`,
      [task, key],
    ),
  )
  return true
})

/**
 * Arms every action of the task that failed for good again, in one change:
 * the rows have no attempts and are due at once, and the change appends
 * `background.armed` and the comment. A task that needed a decision for
 * `engine_fault` is blocked again, since only a blocked task gets it. The
 * next step of a worker runs the rows. A task without such a row, and a
 * finished or cancelled task, are refused, and nothing is written.
 */
export const armActions = ownerInput(TaskArm, (input) =>
  withTask(input.task, (context) => armFailed(context, input)),
)

/** Arms the actions of the task as `armActions` does, in the change. */
export const armFailed = (context: TaskContext, input: TaskArm) =>
  Effect.gen(function* () {
    const { tx, task, append, save } = context
    yield* refuseEnded(context, 'armed')
    const armed = yield* tx.query(
      `update background set attempts = 0, failed = false, at = $2
          where task = $1 and failed
          returning kind`,
      [task.id, DateTime.toDate(context.at)],
    )
    if (armed.length === 0) {
      return yield* new TaskRefusedError({
        input: 'state',
        message: `the task ${task.id} has no action in the background that failed`,
      })
    }
    const { cursor } = yield* append({
      type: 'background.armed',
      payload: { actions: armed.length },
      actor: input.actor,
    })
    yield* addComment(context, input)
    const [row] = yield* tx.query('select reason from tasks where id = $1', [
      task.id,
    ])
    if (task.state === 'needs_decision' && row?.reason === 'engine_fault') {
      yield* save({ state: 'blocked', reason: null })
    }
    return cursor
  })

/**
 * The class of a fault: the tag of a typed error, or the name of the class
 * of a defect. Why never the message: it can hold content of the task.
 */
export const faultOf = (cause: Cause.Cause<unknown>): string => {
  const fault = Cause.squash(cause)
  if (
    typeof fault === 'object' &&
    fault !== null &&
    '_tag' in fault &&
    typeof fault._tag === 'string'
  ) {
    return fault._tag
  }
  return fault instanceof Error ? fault.constructor.name : 'Defect'
}

// Counts a failed attempt of the row under the lock of its task, when the row
// still has the attempts that the worker saw when it took it. Why: two
// workers can take the same row, and the attempt that failed for both counts
// once. Before the last attempt the row waits for its pause. After it, the
// row has failed for good: the change appends `background.failed`, and a
// blocked task needs a decision. Why only a blocked task: an unblock action
// does nothing to any other, so its failure stops none and ends no run. A
// task whose expiry failed keeps waiting at its open gate, which a person
// can still answer. Why not needs decision: that state waits for a person
// as well, and it would leave an open gate at a task that no longer waits.
const countFailure = (
  action: BackgroundAction | { task: string; key: string; kind: 'delete_file' },
  seen: number,
  fault: string,
) =>
  withTask(action.task, (context) =>
    Effect.gen(function* () {
      const { tx, task } = context
      const [row] = yield* tx.query(
        `select attempts from background
          where task = $1 and kind = $2 and key = $3 and not failed
            and attempts = $4`,
        [action.task, action.kind, action.key, seen],
      )
      if (row === undefined) return
      const attempts = seen + 1
      const last = attempts >= defaults.background.attempts
      yield* tx.query(
        `update background set attempts = $4, failed = $5, at = $6
          where task = $1 and kind = $2 and key = $3`,
        [
          action.task,
          action.kind,
          action.key,
          attempts,
          last,
          new Date(DateTime.toEpochMillis(context.at) + pauseAfter(attempts)),
        ],
      )
      if (!last) return
      yield* context.append({
        type: 'background.failed',
        payload: { kind: action.kind, attempts, fault },
        actor: engine,
      })
      if (task.state === 'blocked') {
        yield* needDecision(context, 'engine_fault', undefined)
      }
    }),
  )

// A task that is still blocked goes on once every task that it needs is
// finished: it appends `task.unblocked`, becomes open, and the walk enters
// its start. When a needed task was cancelled, it needs a decision. While a
// needed task is not finished, it stays blocked.
const unblock = Effect.fnUntraced(function* (context: TaskContext) {
  if (context.task.state !== 'blocked') return
  const needs = yield* needsOf(context.tx, context.task.id)
  if (needs.some(({ state }) => state === 'cancelled')) {
    return yield* needDecision(context, 'needed_task_cancelled', undefined)
  }
  if (needs.some(({ state }) => state !== 'finished')) return
  yield* context.append({ type: 'task.unblocked', payload: {}, actor: engine })
  yield* context.save({ state: 'open' })
  yield* walk(context)
})
