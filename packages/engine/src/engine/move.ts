// An owner moves, cancels or raises the time budget of a task (see The
// process in docs/design/tasks-and-process.md). A move and a cancel end the
// live runs of the task and close its open questions and gate in the same change.

import { Effect, Schema } from 'effect'
import { quoted } from '../definition/words.ts'
import { defaults } from '../store/defaults.ts'
import { InputActor, Name, Text } from '../store/input.ts'
import { loadDefinition } from '../store/snapshots.ts'
import { threadHead } from '../store/thread.ts'
import { type TaskContext, withTask } from '../store/with-task.ts'
import { trustOf, Writer } from './create.ts'
import { closeQuestions } from './end-questions.ts'
import { endLiveRuns } from './enter.ts'
import { TaskRefusedError } from './errors.ts'
import { closeGate, standingGate } from './gates.ts'
import { graphOf, movedVerdicts } from './graph.ts'
import { ownerInput } from './input.ts'
import { needsOf, wakeNeeding } from './needs.ts'
import { messageOf, type PromptText, retoldComment } from './prompt.ts'
import { decideAll, readState } from './state.ts'
import { walk } from './walk.ts'

/** A cancel of a task. */
export const TaskCancel = Schema.Struct({
  task: Name.task,
  /** Masked by the layer that calls, before it calls. */
  comment: Schema.optional(Text),
  writer: Writer,
  actor: InputActor,
})
export type TaskCancel = typeof TaskCancel.Type

/** A move of a task to a stage of its process, by the name of the stage. */
export const TaskMove = Schema.Struct({
  ...TaskCancel.fields,
  stage: Text,
})
export type TaskMove = typeof TaskMove.Type

/** A raise of the limit of the active time of one task. */
export const TaskRaise = Schema.Struct({
  ...TaskCancel.fields,
  /** The whole new limit in milliseconds, above the time that is used. */
  durationMs: Schema.Number,
})
export type TaskRaise = typeof TaskRaise.Type

// Closing questions or walking the process can append events after the initiating cursor.
export const changeEvidence = Effect.fnUntraced(function* (
  context: TaskContext,
  cursor: string,
) {
  const head = yield* threadHead(context.tx, context.task.id)
  if (!head) return yield* Effect.die('Missing process head after a change')
  return { cursor, head }
})

/** A finished or cancelled task takes no change of an owner. */
export const refuseEnded = (context: TaskContext, what: string) =>
  context.task.state === 'finished' || context.task.state === 'cancelled'
    ? Effect.fail(
        new TaskRefusedError({
          input: 'state',
          message: `the task ${context.task.id} is ${context.task.state}, and only a task that is not can be ${what}`,
        }),
      )
    : Effect.void

/**
 * Where a comment goes: `run` when an agent run of the task is running or
 * waiting, which gets it as a steering message, and `thread` otherwise,
 * where the next prompt holds it.
 */
export type CommentPath = 'run' | 'thread'

/**
 * The message of the refusal of a comment that is empty, of white space
 * only or above its limit of bytes in UTF-8, or nothing for one that fits.
 */
export const commentFault = (text: string) =>
  textFault('comment', text, defaults.comment.textBytes)

/**
 * Why a text of a person, a comment or a redirect, is refused: it is empty,
 * of white space only, or above `limit` bytes in UTF-8. Nothing when it fits.
 */
export const textFault = (what: string, text: string, limit: number) =>
  text.trim() === ''
    ? `a ${what} needs a text that is not empty`
    : Buffer.byteLength(text, 'utf8') > limit
      ? `a ${what} has at most ${limit} bytes in UTF-8`
      : undefined

/**
 * Appends the comment of a change by an owner, when there is one. A
 * comment that `commentFault` refuses is refused with the input `comment`,
 * and the change then writes nothing.
 */
export const addComment = Effect.fnUntraced(function* (
  context: TaskContext,
  input: Pick<TaskMove, 'comment' | 'writer' | 'actor'>,
) {
  if (input.comment === undefined) return
  const fault = commentFault(input.comment)
  if (fault !== undefined) {
    return yield* new TaskRefusedError({ input: 'comment', message: fault })
  }
  yield* postComment(context, { ...input, text: input.comment })
})

/**
 * Appends `comment.added` at the level of its writer and returns where the
 * comment went. Each running or waiting agent run gets a steering message
 * of the kind `comment` that names the event.
 */
export const postComment = Effect.fnUntraced(function* (
  context: TaskContext,
  input: Pick<TaskMove, 'writer' | 'actor'> & { readonly text: string },
) {
  const { tx, task } = context
  const trust = trustOf[input.writer]
  const added = yield* context.append({
    type: 'comment.added',
    payload: { text: input.text },
    actor: input.actor,
    trust,
  })
  const runs = yield* tx.query(
    `select id from runs
      where task = $1 and kind = 'agent' and state in ('running', 'waiting')
      order by id`,
    [task.id],
  )
  const retold = retoldComment(
    input.actor.name ?? input.actor.id,
    input.text,
    trust,
  )
  for (const { id } of runs) {
    yield* addSteering(context, String(id), retold, {
      kind: 'comment',
      cursor: added.cursor,
    })
  }
  const path: CommentPath = runs.length > 0 ? 'run' : 'thread'
  return { cursor: added.cursor, destination: path }
})

interface Answers {
  readonly events: ReadonlyArray<number>
  /** Includes questions retold from structure alone. */
  readonly questions: ReadonlyArray<number>
}

/**
 * Writes the next steering message of a run, with the whole text that the
 * agent reads, and names every event whose text it holds, so that a removal
 * of any of them empties it.
 */
export const addSteering = Effect.fnUntraced(function* (
  context: TaskContext,
  run: string,
  texts: ReadonlyArray<PromptText>,
  message:
    | { kind: 'comment'; cursor: string }
    | { kind: 'redirect'; cursor: string; answers?: Answers }
    | { kind: 'answers'; answers: Answers },
) {
  const answers = message.kind === 'comment' ? undefined : message.answers
  yield* context.tx.query(
    `insert into steering (task, run, number, kind, text, events, redirect_ends_wait, questions)
     values ($1, $2,
             (select coalesce(max(number), 0) + 1 from steering
               where run = $2),
             $3, $4, $5::bigint[] || array(select position from events
                    where task = $1 and cursor = $6), $7, $8)`,
    [
      context.task.id,
      run,
      message.kind,
      yield* messageOf(texts),
      answers?.events ?? [],
      message.kind === 'answers' ? null : message.cursor,
      message.kind === 'redirect' && answers !== undefined,
      answers?.questions ?? [],
    ],
  )
})

/**
 * Puts a task at a stage of its process, also one of another start, in one
 * change: it ends the live runs, closes the open gate at which the task
 * waits, appends `task.moved` and the comment, and sets the task open. The
 * course of the task now begins at the stage: every stage that it follows
 * from counts as passed without an event, and every other stage is open
 * again. The walk then enters the stage, and each loop
 * around it at round 1. A stage that the process does not have, a task
 * that is finished or cancelled, and a move past an open gate without a
 * comment or with one of white space only are refused, and nothing is
 * written.
 */
export const moveTask = ownerInput(TaskMove, (input) =>
  withTask(input.task, (context) =>
    Effect.gen(function* () {
      const { tx, task, append, save } = context
      yield* refuseEnded(context, 'moved')
      if (task.state === 'blocked') {
        return yield* new TaskRefusedError({
          input: 'state',
          message: `the task ${task.id} is blocked by the tasks that it needs; wait for them or cancel it`,
        })
      }
      const graph = graphOf(
        yield* loadDefinition(tx, task.project, task.definitionVersion),
      )
      const target = graph.stage(input.stage)
      if (target === undefined) {
        return yield* new TaskRefusedError({
          input: 'stage',
          message: `${quoted(input.stage)} is no stage of the process of the task ${task.id}`,
        })
      }
      const state = yield* readState(tx, task.id)
      const { stage, emptied } = state
      // Why a comment: a move past an open gate must show, so the thread
      // holds the person, the reason and the gate that it closed.
      const open = yield* standingGate(context, state)
      if (open !== undefined && (input.comment ?? '').trim() === '') {
        return yield* new TaskRefusedError({
          input: 'comment',
          message: `the task ${task.id} waits at the gate ${quoted(open.gate)}, and a move past an open gate needs a comment that says why`,
        })
      }
      // The task goes on without the needs that are not finished.
      const unfinished = (yield* needsOf(tx, task.id))
        .filter(({ state }) => state !== 'finished')
        .map(({ id }) => String(id))
      const questions = yield* closeQuestions(context, input.actor)
      yield* endLiveRuns(context, 'moved')
      const closed = yield* closeGate(context, open, 'moved', input.actor)
      const { cursor } = yield* append({
        type: 'task.moved',
        payload: {
          ...(stage === undefined ? {} : { from: stage }),
          to: target.name,
          ...(unfinished.length === 0 ? {} : { needs: unfinished }),
          ...closed,
          ...questions,
        },
        actor: input.actor,
      })
      yield* addComment(context, input)
      // The task stands at no stage until the walk enters the target. The
      // move is the decision of the owner about every removed title, body
      // and result: an expression reads a result as missing from now on,
      // and a prompt says in their place that they were removed.
      yield* save({
        state: 'open',
        reason: null,
        stage: null,
        course: target.name,
        verdicts: movedVerdicts(graph, target),
        emptied: decideAll(emptied),
      })
      yield* walk(context, { moved: target })
      return yield* changeEvidence(context, cursor)
    }),
  ),
)

/**
 * Cancels a task in one change: it ends the live runs, closes the open gate
 * at which the task waits, which needs no comment, appends the comment,
 * sets the task cancelled and appends `task.cancelled` as the last event. A
 * finished or cancelled task is refused, and nothing is written.
 */
export const cancelTask = ownerInput(TaskCancel, (input) =>
  withTask(input.task, (context) =>
    Effect.gen(function* () {
      yield* refuseEnded(context, 'cancelled')
      const open = yield* standingGate(
        context,
        yield* readState(context.tx, context.task.id),
      )
      const questions = yield* closeQuestions(context, input.actor)
      yield* endLiveRuns(context, 'cancelled')
      const closed = yield* closeGate(context, open, 'cancelled', input.actor)
      yield* addComment(context, input)
      yield* context.save({ state: 'cancelled', reason: null })
      const { cursor, hash } = yield* context.append({
        type: 'task.cancelled',
        payload: { ...closed, ...questions },
        actor: input.actor,
      })
      yield* wakeNeeding(context)
      return { cursor, head: { task: context.task.id, cursor, hash } }
    }),
  ),
)

/**
 * Sets the limit of the active time of one task, in one change: the new
 * limit is the whole limit, and it must be a whole number of milliseconds
 * above the time that is used. It appends `budget.raised` with the old and
 * the new limit, and the comment. A task that needed a decision for
 * `budget_time` is open again, and the walk queues the run that waited, or
 * a new run of the entry whose run stopped at the limit of the task. A
 * task that needs a decision for another reason keeps it. A finished or
 * cancelled task and any other value are refused, and nothing is written.
 */
export const raiseBudget = ownerInput(TaskRaise, (input) =>
  withTask(input.task, (context) =>
    Effect.gen(function* () {
      const { tx, task, append, save } = context
      yield* refuseEnded(context, 'raised')
      const state = yield* readState(tx, task.id)
      if (
        !Number.isSafeInteger(input.durationMs) ||
        input.durationMs <= state.activeMs
      ) {
        return yield* new TaskRefusedError({
          input: 'duration',
          message: `the limit of the task ${task.id} is a whole number of milliseconds above the ${state.activeMs} that it used, and ${input.durationMs} is not`,
        })
      }
      const snapshot = yield* loadDefinition(
        tx,
        task.project,
        task.definitionVersion,
      )
      const old =
        state.timeLimitMs ?? snapshot.definition.project.budget.duration
      const { cursor } = yield* append({
        type: 'budget.raised',
        payload: {
          ...(old === undefined ? {} : { old_ms: old }),
          new_ms: input.durationMs,
        },
        actor: input.actor,
      })
      yield* addComment(context, input)
      yield* save({ timeLimitMs: input.durationMs })
      const [row] = yield* tx.query('select reason from tasks where id = $1', [
        task.id,
      ])
      if (state.state === 'needs_decision' && row?.reason === 'budget_time') {
        yield* save({ state: 'open', reason: null })
        yield* walk(context)
      }
      return {
        ...(yield* changeEvidence(context, cursor)),
        budget: {
          oldMs: old ?? null,
          newMs: input.durationMs,
          activeMs: state.activeMs,
        },
      }
    }),
  ),
)
