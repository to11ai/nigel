// Questions that no run waits for any more.

import { Effect } from 'effect'
import type { Actor } from '../store/event.ts'
import type { TaskContext } from '../store/with-task.ts'
import { engine } from './enter.ts'

// Why sort: an update returns its rows in no fixed order. The thread
// names questions in the order in which the agent asked them.
export const endQuestions = Effect.fnUntraced(function* (
  context: TaskContext,
  state: 'closed' | 'skipped',
  actor: Actor,
  run?: string,
) {
  const rows = yield* context.tx.query(
    `update questions set state = $2, closed_by = $3
      where task = $1 and state = 'open' and ($4::text is null or run = $4)
      returning number, asked`,
    [context.task.id, state, JSON.stringify(actor), run ?? null],
  )
  return rows
    .map((row) => ({
      number: Number(row.number),
      asked: row.asked as ReadonlyArray<string> | null,
    }))
    .sort((a, b) => a.number - b.number)
})

/** The move or cancel itself names the questions it closed. */
export const closeQuestions = Effect.fnUntraced(function* (
  context: TaskContext,
  actor: Actor,
) {
  const questions = yield* endQuestions(context, 'closed', actor)
  return questions.length === 0
    ? {}
    : { questions: questions.map((q) => q.number) }
})

/**
 * Skips the open questions of a run without sending a steering message.
 * A change to needs decision ends every live run and names no single run.
 */
export const skipRunQuestions = Effect.fnUntraced(function* (
  context: TaskContext,
  run: string | undefined,
  reason: 'result' | 'run_ended',
) {
  const questions = yield* endQuestions(context, 'skipped', engine, run)
  if (questions.length === 0) return
  for (const { number } of questions) {
    yield* context.append({
      type: 'question.skipped',
      payload: { number, reason },
      actor: engine,
    })
  }
  if (run !== undefined) yield* finishWait(context, run)
})

/**
 * Leaves nothing of this wait for a later message, even when no message
 * went out. The task opens when no question and no gate holds it.
 */
export const finishWait = Effect.fnUntraced(function* (
  context: TaskContext,
  run: string,
) {
  const { tx, task } = context
  yield* tx.query(
    `update questions set told = true
      where task = $1 and run = $2 and not told`,
    [task.id, run],
  )
  if (task.state !== 'waiting') return
  // Why check the run: an older move left its questions open, but no
  // answer to them should hold up a later run.
  const [open] = yield* tx.query(
    `select 1 from questions q join runs r on r.task = q.task and r.id = q.run
      where q.task = $1 and q.state = 'open' and r.state in ('waiting', 'paused')
     union all select 1 from gates where task = $1 and state = 'open'
     limit 1`,
    [task.id],
  )
  if (open === undefined) yield* context.save({ state: 'open' })
})
