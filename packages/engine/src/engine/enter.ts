// A task enters a stage: the entry gets its number and its key, and a stage
// that runs gets a run queued (see The process in
// docs/design/tasks-and-process.md).

import { Effect } from 'effect'
import type { GraphStage } from '../definition/checks/graph.ts'
import type { Definition } from '../definition/parse.ts'
import type { Actor } from '../store/event.ts'
import type { Usage } from '../store/event-types.ts'
import { newKey } from '../store/hash.ts'
import { newId } from '../store/ids.ts'
import type { TaskContext } from '../store/with-task.ts'
import { byStage, readState } from './state.ts'

/** The actor of every event that the engine appends by itself. */
export const engine: Actor = { kind: 'engine', id: 'engine' }

/** The kind of the run of a stage, or nothing for a stage without a run. */
export function runKindOf(stage: GraphStage): 'agent' | 'action' | undefined {
  const kind = stage.stage.kind
  return kind === 'agent' ? 'agent' : kind === 'run' ? 'action' : undefined
}

/**
 * The sandbox provider of the environment of a run: an agent stage names it
 * in its agent file, and an action stage names it itself. Nothing when the
 * definition does not say.
 */
export function providerOf(
  definition: Definition,
  stage: GraphStage,
): string | undefined {
  const declared: Readonly<Record<string, unknown>> = stage.stage
  const agent =
    typeof declared.agent === 'string' &&
    Object.hasOwn(definition.agents, declared.agent)
      ? definition.agents[declared.agent]
      : undefined
  const environment = agent?.environment ?? declared.environment
  return typeof environment === 'string' &&
    Object.hasOwn(definition.environments, environment)
    ? definition.environments[environment]?.sandbox
    : undefined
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
 * key of the entry and the provider of its environment. While an earlier run of the task is not yet known to be
 * over, it queues nothing and gives false: two runs never work on one task.
 */
export const queueRun = Effect.fnUntraced(function* (
  context: TaskContext,
  stage: GraphStage,
  kind: 'agent' | 'action',
  entry: number,
  provider: string | undefined,
) {
  const { tx, task, at, append } = context
  if (yield* earlierRunOpen(context)) return false
  const [row] = yield* tx.query(
    'select key from entries where task = $1 and stage = $2 and number = $3',
    [task.id, stage.name, entry],
  )
  const run = yield* newId('run', at)
  yield* tx.query(
    `insert into runs (id, task, stage, entry, kind, key, state, provider)
     values ($1, $2, $3, $4, $5, $6, 'queued', $7)`,
    [run, task.id, stage.name, entry, kind, row?.key, provider ?? null],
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
 * known to be over: its runner confirms that, or its lease runs out. Its
 * attempt ends with the event, which carries the usage of the attempt and
 * the active time that its last heartbeat reported, and the task adds that
 * time at once. Every later write of that attempt is refused. A run that was
 * queued again or paused has no open attempt and is over at once: the
 * event that ended its last one carried its usage and its time. A move, a cancel and a change to needs
 * decision call it, in their transaction.
 */
export const endLiveRuns = Effect.fnUntraced(function* (
  context: TaskContext,
  reason: 'moved' | 'cancelled' | 'needs_decision',
) {
  const { tx, task, append, save } = context
  const runs = yield* tx.query(
    `select id, state, attempt, usage, reported_ms from runs
      where task = $1 and state in ('queued', 'running', 'waiting', 'paused')
      order by id`,
    [task.id],
  )
  for (const run of runs) {
    const claimed = run.state !== 'queued' && run.state !== 'paused'
    if (claimed) context.endExecution()
    const spent = claimed ? Number(run.reported_ms) : 0
    yield* tx.query(
      `update runs set state = 'cancelled', reason = $2, over = $3, result = null,
              active_ms = active_ms + $4
        where id = $1`,
      [run.id, reason, !claimed, spent],
    )
    const { activeMs } = yield* readState(tx, task.id)
    yield* save({ activeMs: activeMs + spent })
    yield* append({
      type: 'run.ended',
      payload: {
        state: 'cancelled',
        reason,
        active_ms: spent,
        ...(claimed && run.usage !== null ? { usage: run.usage as Usage } : {}),
      },
      actor: engine,
      run: String(run.id),
      ...(run.attempt === null ? {} : { attempt: Number(run.attempt) }),
    })
  }
})
