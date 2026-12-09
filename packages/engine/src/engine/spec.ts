// The spec of a run: everything that a runner needs to start it, built when
// the run is claimed, and the `run.spec` event that records it (see What a
// run was given in docs/design/tasks-and-process.md#the-event-contract).

import { Effect } from 'effect'
import type { Environment } from '../definition/environment.ts'
import type { AgentStage, RunStage } from '../definition/stage.ts'
import type { Trust } from '../store/event.ts'
import type { PayloadOf } from '../store/event-types.ts'
import { loadDefinition } from '../store/snapshots.ts'
import type { TaskContext } from '../store/with-task.ts'
import { graphOf } from './graph.ts'

/** A variable of a run with the trust level of its value. */
export interface Variable {
  readonly name: string
  readonly value: string
  readonly trust: Trust
}

/** The environment of a run. A secret is named and never given a value. */
export interface EnvironmentSpec {
  readonly name: string
  readonly provider: string
  /** The image as the environment names it. */
  readonly image?: string
  /** The secrets of the `setup` commands. */
  readonly secrets: ReadonlyArray<string>
  readonly setup: ReadonlyArray<string>
  readonly start: ReadonlyArray<string>
  /** The warm period, when the environment sets one. */
  readonly warmMs?: number
}

/** What a runner gets to start a run. The lists of names are sorted. */
export type RunSpec =
  | {
      readonly kind: 'agent'
      readonly environment: EnvironmentSpec
      readonly variables: ReadonlyArray<Variable>
    }
  | {
      readonly kind: 'action'
      readonly command: string
      readonly timeoutMs: number
      readonly repeatable: boolean
      /** The exit code that says the command could not run. */
      readonly couldNotRun?: number
      /** The result schema of the stage, when it declares one. */
      readonly result?: unknown
      /** The secrets of the command. */
      readonly secrets: ReadonlyArray<string>
      readonly environment: EnvironmentSpec
      readonly variables: ReadonlyArray<Variable>
    }

/** The run whose spec is built, as the claim locked it. */
export interface SpecRun {
  readonly id: string
  readonly stage: string
  readonly kind: 'agent' | 'action'
}

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/**
 * Builds the spec of an attempt of a run under the lock of its task, from the
 * definition snapshot of the task and the rows of the database alone. The
 * declared variables come in this order: the `env` of the environment, then
 * the `env` of the stage, then the variables of nigel. A later one takes the
 * place of an earlier one with the same name.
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
  const nigel = {
    NIGEL_PROJECT: task.project,
    NIGEL_TASK_ID: task.id,
    NIGEL_STAGE: run.stage,
    NIGEL_RUN_ID: run.id,
    NIGEL_ATTEMPT: String(attempt),
    NIGEL_IDEMPOTENCY_KEY: row.key,
  }
  const values: Readonly<Record<string, string>> = {
    ...environment.env,
    ...stage.env,
    ...nigel,
  }
  // Why `person` for each: a value of `env` is the text of a definition that
  // a member applied, and nigel sets its own variables.
  const variables = Object.entries(values)
    .sort(([a], [b]) => byName(a, b))
    .map(([name, value]) => ({ name, value, trust: 'person' as const }))
  const common = {
    environment: environmentSpec(environmentName, environment),
    variables,
  }
  if (stage.kind === 'agent') {
    const spec: RunSpec = { kind: 'agent', ...common }
    return spec
  }
  const spec: RunSpec = {
    kind: 'action',
    command: stage.run,
    timeoutMs: stage.timeout,
    repeatable: stage.repeatable,
    ...(stage.could_not_run === undefined
      ? {}
      : { couldNotRun: stage.could_not_run }),
    ...(stage.result === undefined ? {} : { result: stage.result }),
    secrets: [...stage.secrets].sort(byName),
    ...common,
  }
  return spec
})

const environmentSpec = (
  name: string,
  environment: Environment,
): EnvironmentSpec => ({
  name,
  provider: environment.sandbox,
  ...(environment.image === undefined ? {} : { image: environment.image }),
  secrets: [...environment.secrets].sort(byName),
  setup: environment.setup,
  start: environment.start,
  ...(environment.warm === undefined ? {} : { warmMs: environment.warm }),
})

/**
 * The payload of `run.spec` for a spec: the names and the trust levels of
 * the variables are structure, and their values by name are content.
 */
export function recordOf(spec: RunSpec): PayloadOf<'run.spec'> {
  const { environment: env } = spec
  const environment = {
    name: env.name,
    provider: env.provider,
    ...(env.image === undefined ? {} : { image: env.image }),
    secrets: env.secrets,
    setup: env.setup,
    start: env.start,
    ...(env.warmMs === undefined ? {} : { warm_ms: env.warmMs }),
  }
  const variables = spec.variables.map(({ name, trust }) => ({ name, trust }))
  const values = Object.fromEntries(
    spec.variables.map(({ name, value }) => [name, value]),
  )
  if (spec.kind === 'agent') {
    return { kind: 'agent', environment, variables, values }
  }
  return {
    kind: 'action',
    command: spec.command,
    timeout_ms: spec.timeoutMs,
    repeatable: spec.repeatable,
    ...(spec.couldNotRun === undefined
      ? {}
      : { could_not_run: spec.couldNotRun }),
    secrets: spec.secrets,
    environment,
    variables,
    values,
  }
}
