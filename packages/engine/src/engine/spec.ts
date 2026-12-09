// The spec of a run: everything that a runner needs to start it, built when
// the run is claimed (see What a run was given in
// docs/design/tasks-and-process.md#the-event-contract).

import { Effect } from 'effect'
import { specOf } from '../definition/run-spec.ts'
import type { AgentStage, RunStage } from '../definition/stage.ts'
import { loadDefinition } from '../store/snapshots.ts'
import type { TaskContext } from '../store/with-task.ts'
import { graphOf } from './graph.ts'

/** The run whose spec is built, as the claim locked it. */
export interface SpecRun {
  readonly id: string
  readonly stage: string
  readonly kind: 'agent' | 'action'
}

/**
 * Builds the spec of an attempt of a run under the lock of its task, from the
 * definition snapshot of the task and the rows of the database alone. It
 * adds the six variables of nigel to what the definition gives the run.
 */
export const buildSpec = Effect.fnUntraced(function* (
  context: TaskContext,
  run: SpecRun,
  attempt: number,
) {
  const { tx, task } = context
  const snapshot = yield* loadDefinition(
    tx,
    task.project,
    task.definitionVersion,
  ).pipe(Effect.orDie)
  // Why the cast: a snapshot was parsed without an error, so each stage was
  // read whole, and a run is queued only for an agent stage or an action.
  const stage = graphOf(snapshot).stage(run.stage)?.stage as
    | AgentStage
    | RunStage
    | undefined
  if (stage === undefined) {
    return yield* Effect.die(
      new Error(`the stage ${run.stage} of the run ${run.id} is not defined`),
    )
  }
  const { definition } = snapshot
  const environmentName =
    stage.kind === 'agent'
      ? definition.agents[stage.agent]?.environment
      : stage.environment
  const environment =
    environmentName === undefined
      ? undefined
      : definition.environments[environmentName]
  if (environmentName === undefined || environment === undefined) {
    return yield* Effect.die(
      new Error(`the environment of the stage ${run.stage} is not defined`),
    )
  }
  const [row] = yield* tx.query('select key from runs where id = $1', [run.id])
  if (typeof row?.key !== 'string') {
    return yield* Effect.die(
      new Error(`the run ${run.id} has no idempotency key`),
    )
  }
  return specOf(stage, environmentName, environment, {
    project: task.project,
    task: task.id,
    stage: run.stage,
    run: run.id,
    attempt: String(attempt),
    key: row.key,
  })
})
