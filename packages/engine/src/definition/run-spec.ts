// The spec of a run as far as its definition gives it, and the form in
// which `run.spec` records it. Why it stands with the definition: the check
// of a definition measures what a stage gives its run with the code that the
// claim records it with, so no second builder exists (see What a run was
// given in docs/design/tasks-and-process.md#the-event-contract).

import type { Environment } from './environment.ts'
import type { AgentStage, RunStage } from './stage.ts'

/** A variable of a run with the trust level of its value. */
export interface Variable {
  readonly name: string
  readonly value: string
  /** One of the trust levels of an event. */
  readonly trust: 'person' | 'agent' | 'external'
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
      readonly secrets: ReadonlyArray<string>
      readonly environment: EnvironmentSpec
      readonly variables: ReadonlyArray<Variable>
    }

/** What a stage declares for its run. */
export type RunStageKeys =
  | Pick<AgentStage, 'kind' | 'env'>
  | Pick<
      RunStage,
      | 'kind'
      | 'run'
      | 'timeout'
      | 'repeatable'
      | 'could_not_run'
      | 'result'
      | 'secrets'
      | 'env'
    >

/** What an environment file declares for a run. */
export type EnvironmentKeys = Pick<
  Environment,
  'sandbox' | 'image' | 'secrets' | 'setup' | 'start' | 'env' | 'warm'
>

/** What the six variables that nigel sets are made of. */
export interface RunIdentity {
  readonly project: string
  readonly task: string
  readonly stage: string
  readonly run: string
  readonly attempt: string
  /** The idempotency key of the entry of the run. */
  readonly key: string
}

/** The six variables that nigel sets for every run. */
export const nigelVariables = (of: RunIdentity) => ({
  NIGEL_PROJECT: of.project,
  NIGEL_TASK_ID: of.task,
  NIGEL_STAGE: of.stage,
  NIGEL_RUN_ID: of.run,
  NIGEL_ATTEMPT: of.attempt,
  NIGEL_IDEMPOTENCY_KEY: of.key,
})

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/**
 * The spec of a run of a stage in its environment. The variables come in
 * this order: the `env` of the environment, the `env` of the stage, the
 * values of `with` that the claim worked out (`given`), then the variables
 * that nigel sets. A later one takes the place of an earlier one with the
 * same name. Without `identity` the spec holds no variable of nigel: the
 * check of a definition measures the part of an environment so.
 */
export function specOf(
  stage: RunStageKeys,
  environmentName: string,
  environment: EnvironmentKeys,
  identity?: RunIdentity,
  given: ReadonlyArray<Variable> = [],
): RunSpec {
  // Why `person` for a value of `env` and for a variable of nigel: the one is
  // the text of a definition that a member applied, and nigel sets the other.
  const asText = (values: Readonly<Record<string, string>>) =>
    Object.entries(values).map(([name, value]) => ({
      name,
      value,
      trust: 'person' as const,
    }))
  const byNameOf = new Map<string, Variable>()
  for (const variable of [
    ...asText(environment.env),
    ...asText(stage.env),
    ...given,
    ...asText(identity === undefined ? {} : nigelVariables(identity)),
  ]) {
    byNameOf.set(variable.name, variable)
  }
  const variables = [...byNameOf.values()].sort((a, b) =>
    byName(a.name, b.name),
  )
  const common = {
    environment: {
      name: environmentName,
      provider: environment.sandbox,
      ...(environment.image === undefined ? {} : { image: environment.image }),
      secrets: [...environment.secrets].sort(byName),
      setup: environment.setup,
      start: environment.start,
      ...(environment.warm === undefined ? {} : { warmMs: environment.warm }),
    },
    variables,
  }
  if (stage.kind === 'agent') return { kind: 'agent', ...common }
  return {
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
}

/**
 * The payload of `run.spec` for a spec: the names and the trust levels of
 * the variables are structure, and their values by name are content.
 */
export function recordOf(spec: RunSpec) {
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
    return { kind: 'agent' as const, environment, variables, values }
  }
  return {
    kind: 'action' as const,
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
