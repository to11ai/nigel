// A task enters a stage: the entry gets its number and its key, and a stage
// that runs gets a run queued (see Where a task stands in the spec of #5 and
// The process in docs/design/tasks-and-process.md).

import { Effect } from 'effect'
import type { GraphStage } from '../definition/checks/graph.ts'
import type { Actor } from '../store/event.ts'
import { newKey } from '../store/hash.ts'
import { newId } from '../store/ids.ts'
import type { TaskContext } from '../store/with-task.ts'
import { byStage } from './state.ts'

/** The actor of every event that the engine appends by itself. */
export const engine: Actor = { kind: 'engine', id: 'engine' }

/** The kind of the run of a stage, or nothing for a stage without a run. */
export function runKindOf(stage: GraphStage): 'agent' | 'action' | undefined {
  const kind = stage.stage.kind
  return kind === 'agent' ? 'agent' : kind === 'run' ? 'action' : undefined
}

/**
 * Enters a stage: adds 1 to the count of its entries, makes the key of the
 * entry and appends `stage.entered`. The task then stands at the stage. It
 * gives the new counts of the entries. `queueRun` queues the run of a stage
 * that runs.
 */
export const enterStage = Effect.fnUntraced(function* (
  context: TaskContext,
  visits: Readonly<Record<string, number>>,
  stage: GraphStage,
) {
  const { tx, task, append, save } = context
  const entry = (byStage(visits, stage.name) ?? 0) + 1
  const key = yield* newKey
  yield* tx.query(
    'insert into entries (task, stage, number, key) values ($1, $2, $3, $4)',
    [task.id, stage.name, entry, key],
  )
  yield* append({
    type: 'stage.entered',
    payload: { stage: stage.name, entry },
    actor: engine,
  })
  const counted = { ...visits, [stage.name]: entry }
  yield* save({ stage: stage.name, visits: counted })
  return counted
})

/** Whether a run of the task is not yet known to be over. */
export const earlierRunOpen = (context: TaskContext) =>
  Effect.map(
    context.tx.query(
      'select 1 from runs where task = $1 and not over limit 1',
      [context.task.id],
    ),
    (rows) => rows.length > 0,
  )

/**
 * Queues the run of an entry of an agent stage or an action stage, with the
 * key of the entry. While an earlier run of the task is not yet known to be
 * over, it queues nothing and gives false: two runs never work on one task.
 */
export const queueRun = Effect.fnUntraced(function* (
  context: TaskContext,
  stage: GraphStage,
  kind: 'agent' | 'action',
  entry: number,
) {
  const { tx, task, at, append } = context
  if (yield* earlierRunOpen(context)) return false
  const [row] = yield* tx.query(
    'select key from entries where task = $1 and stage = $2 and number = $3',
    [task.id, stage.name, entry],
  )
  const run = yield* newId('run', at)
  yield* tx.query(
    `insert into runs (id, task, stage, entry, kind, key, state)
     values ($1, $2, $3, $4, $5, $6, 'queued')`,
    [run, task.id, stage.name, entry, kind, row?.key],
  )
  yield* append({
    type: 'run.queued',
    payload: { stage: stage.name, entry, kind },
    actor: engine,
    run,
  })
  return true
})

/**
 * Ends every live run of the task, with the reason of the change: a queued
 * run is cancelled and over, and a claimed run is cancelled and is not yet
 * known to be over (#7 learns that). Its attempt ends with the event, so
 * every later write of that attempt is refused. A move, a cancel and a
 * change to needs decision call it, in their transaction.
 */
export const endLiveRuns = Effect.fnUntraced(function* (
  context: TaskContext,
  reason: 'moved' | 'cancelled' | 'needs_decision',
) {
  const { tx, task, append } = context
  const runs = yield* tx.query(
    `select id, state, attempt from runs
      where task = $1 and state in ('queued', 'running', 'waiting', 'paused')
      order by id`,
    [task.id],
  )
  for (const run of runs) {
    const claimed = run.state !== 'queued'
    yield* tx.query(
      `update runs set state = 'cancelled', reason = $2, over = $3
        where id = $1`,
      [run.id, reason, !claimed],
    )
    yield* append({
      type: 'run.ended',
      payload: { state: 'cancelled', reason, active_ms: 0 },
      actor: engine,
      run: String(run.id),
      ...(run.attempt === null ? {} : { attempt: Number(run.attempt) }),
    })
  }
})
