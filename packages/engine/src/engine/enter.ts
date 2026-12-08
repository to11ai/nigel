// A task enters a stage: the entry gets its number and its key, and a stage
// that runs gets a run queued (see Where a task stands in the spec of #5 and
// The process in docs/design/tasks-and-process.md).

import { Effect } from 'effect'
import type { GraphStage } from '../definition/checks/graph.ts'
import type { Actor } from '../store/event.ts'
import { newKey } from '../store/hash.ts'
import { newId } from '../store/ids.ts'
import type { TaskContext } from '../store/with-task.ts'

/** The actor of every event that the engine appends by itself. */
export const engine: Actor = { kind: 'engine', id: 'engine' }

/** The kind of the run of a stage, or nothing for a stage without a run. */
export function runKindOf(stage: GraphStage): 'agent' | 'action' | undefined {
  const kind = stage.stage.kind
  return kind === 'agent' ? 'agent' : kind === 'run' ? 'action' : undefined
}

/**
 * Enters a stage: adds 1 to the count of its entries, makes the key of the
 * entry, appends `stage.entered`, and for an agent stage or an action stage
 * queues a run that carries the key. The task then stands at the stage. It
 * gives the new counts of the entries.
 */
export const enterStage = Effect.fnUntraced(function* (
  context: TaskContext,
  visits: Readonly<Record<string, number>>,
  stage: GraphStage,
) {
  const { tx, task, at, append, save } = context
  // Why `hasOwn`: a stage can be named like a member of every object, such
  // as `constructor`.
  const entry =
    (Object.hasOwn(visits, stage.name) ? (visits[stage.name] ?? 0) : 0) + 1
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
  const kind = runKindOf(stage)
  if (kind !== undefined) {
    const run = yield* newId('run', at)
    yield* tx.query(
      `insert into runs (id, task, stage, entry, kind, key, state)
       values ($1, $2, $3, $4, $5, $6, 'queued')`,
      [run, task.id, stage.name, entry, kind, key],
    )
    yield* append({
      type: 'run.queued',
      payload: { stage: stage.name, entry, kind },
      actor: engine,
      run,
    })
  }
  return counted
})
