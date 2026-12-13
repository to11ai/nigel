// The spec of a run as far as its definition gives it, and the form in
// which `run.spec` records it. Why it stands with the definition: the check
// of a definition measures what a stage gives its run with the code that the
// claim records it with, so no second builder exists (see What a run was
// given in docs/design/tasks-and-process.md#the-event-contract).

import { sha256 } from '../store/hash.ts'
import type { Agent } from './agent.ts'
import type { Environment } from './environment.ts'
import type { AgentStage, RunStage } from './stage.ts'
import type { AttemptPolicy, ToolEvidence } from './working-tools.ts'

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

/** A skill, with the text of each of its files by its path in the skill. */
export interface Skill {
  readonly name: string
  readonly files: Readonly<Record<string, string>>
}

/** The harness of an agent run. */
export interface HarnessSpec {
  readonly type: string
  readonly model?: string
  /** The name of the secret that holds the credential of the model. */
  readonly auth?: string
  /** The versions that the runner named for the type at the claim. */
  readonly versions?: ReadonlyArray<string>
}

export interface LaunchQualification {
  readonly policy: AttemptPolicy
  readonly inventory:
    | { readonly qualification: string; readonly slots: readonly number[] }
    | { readonly qualification: null; readonly slots: readonly [] }
  /** Only for the launch check. The event keeps the routes without names. */
  readonly qualifiedServices: ToolEvidence['services']
}

/** What an agent run is given besides its environment and its variables. */
export interface AgentGiven extends Partial<LaunchQualification> {
  readonly agent: string
  readonly delegation: boolean
  /** The prompt that the engine built for the run. */
  readonly prompt: string
  /** The body of the agent file. */
  readonly instructions: string
  readonly harness: HarnessSpec
  /** The result schema of the stage. */
  readonly result: unknown
  readonly permissions: Agent['permissions']
  /** The skills of the agent, then those of the stage, each once. */
  readonly skills: ReadonlyArray<Skill>
  /** The secrets of the agent file besides the one of `auth`. */
  readonly secrets: ReadonlyArray<string>
}

/**
 * The time limit of a run: its own limit, or what is left of the limit of
 * its task when that is less, and which of the two it is.
 */
export interface TimeLimit {
  readonly timeLimitMs: number
  readonly timeLimitOf: 'run' | 'task'
}

/** One file of the task at the claim, with its size in bytes. */
export interface TaskFile {
  readonly path: string
  readonly digest: string
  readonly size: number
}

export interface CatalogueEntry {
  readonly cursor: string
  readonly path: string
  readonly size: number
  readonly stage: string
  readonly trust: Variable['trust']
  readonly available: boolean
}

/**
 * What a runner gets to start a run. The lists of names are sorted.
 * `catalogue` gives all visible files and `files` only those to copy, both in thread order.
 * `declaredFiles` gives the paths to report on success, in declaration order.
 */
export type RunSpec =
  | ({
      readonly kind: 'agent'
      readonly catalogue: ReadonlyArray<CatalogueEntry>
      readonly files: ReadonlyArray<TaskFile>
      readonly environment: EnvironmentSpec
      readonly variables: ReadonlyArray<Variable>
      readonly declaredFiles?: ReadonlyArray<string>
    } & AgentGiven &
      TimeLimit)
  | ({
      readonly kind: 'action'
      readonly catalogue: ReadonlyArray<CatalogueEntry>
      readonly files: ReadonlyArray<TaskFile>
      readonly command: string
      readonly repeatable: boolean
      /** The exit code that says the command could not run. */
      readonly couldNotRun?: number
      /** The result schema of the stage, when it declares one. */
      readonly result?: unknown
      readonly secrets: ReadonlyArray<string>
      readonly environment: EnvironmentSpec
      readonly variables: ReadonlyArray<Variable>
      readonly declaredFiles?: ReadonlyArray<string>
    } & TimeLimit)

/**
 * What a stage declares for its run, with the time limit that the claim
 * worked out. An agent stage brings what its agent and its skills give the
 * run.
 */
export type RunStageKeys = (
  | (Pick<AgentStage, 'kind' | 'env'> & { readonly given: AgentGiven })
  | Pick<
      RunStage,
      | 'kind'
      | 'run'
      | 'repeatable'
      | 'could_not_run'
      | 'result'
      | 'secrets'
      | 'env'
    >
) &
  TimeLimit & { readonly artifacts?: AgentStage['artifacts'] }

/** What an agent file declares for a run. */
export type AgentKeys = Pick<
  Agent,
  | 'harness'
  | 'instructions'
  | 'permissions'
  | 'skills'
  | 'secrets'
  | 'capabilities'
>

/** The names of the skills of an agent, then those of its stage, each once. */
export const skillNames = (
  agent: ReadonlyArray<string>,
  stage: ReadonlyArray<string>,
): ReadonlyArray<string> => [...new Set([...agent, ...stage])]

/**
 * What an agent run is given by its agent, by its stage and by the runner
 * that names the versions of its harness. `skills` holds the skills that
 * `skillNames` names, in its order.
 */
export function agentGiven(
  name: string,
  agent: AgentKeys,
  stage: Pick<AgentStage, 'prompt' | 'result'>,
  skills: ReadonlyArray<Skill>,
  versions: ReadonlyArray<string> | undefined,
  delegation: boolean,
  qualification?: LaunchQualification,
): AgentGiven {
  const { type, model, auth } = agent.harness
  return {
    agent: name,
    delegation,
    ...(!qualification &&
      agent.capabilities && {
        inventory: { qualification: null, slots: [] } as const,
      }),
    ...qualification,
    prompt: stage.prompt,
    instructions: agent.instructions,
    harness: {
      type,
      ...(model === undefined ? {} : { model }),
      ...(auth === undefined ? {} : { auth }),
      ...(versions === undefined || versions.length === 0
        ? {}
        : { versions: [...versions] }),
    },
    result: stage.result,
    permissions: agent.permissions,
    skills,
    secrets: [...agent.secrets].sort(byName),
  }
}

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
  inputs: Pick<RunSpec, 'files' | 'catalogue'> = { files: [], catalogue: [] },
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
  const declaredFiles = (stage.artifacts ?? []).flatMap((artifact) =>
    artifact.kind === 'file' ? [artifact.file] : [],
  )
  const common = {
    ...inputs,
    ...(declaredFiles.length === 0 ? {} : { declaredFiles }),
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
    timeLimitMs: stage.timeLimitMs,
    timeLimitOf: stage.timeLimitOf,
  }
  if (stage.kind === 'agent') {
    return { kind: 'agent', ...stage.given, ...common }
  }
  return {
    kind: 'action',
    command: stage.run,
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
 * A skill as `run.spec` records it: each file by its path, with the SHA-256
 * of its text. The text stays in the definition snapshot.
 */
export const skillRecordOf = (skill: Skill) => ({
  name: skill.name,
  files: Object.fromEntries(
    Object.entries(skill.files).map(([path, text]) => [path, sha256(text)]),
  ),
})

/** How `run.spec` holds the prompt and the list of task files. */
export interface PromptRecord {
  /** The reference of the prompt, stored as salted content. */
  readonly reference: { readonly digest: string; readonly size: number }
  readonly files?: { readonly digest: string; readonly size: number }
  /** The events of the prompt and the files, in thread order. */
  readonly events: ReadonlyArray<string>
}

/**
 * The payload of `run.spec` for a spec: the names and the trust levels of
 * the variables are structure, and their values by name are content. The
 * prompt of an agent run is recorded by its reference and the events whose
 * text it holds, the instructions and the skills by digest alone, and the
 * result schema, permission rules and declared paths not at all: the
 * definition snapshot of the task holds them.
 */
export function recordOf(spec: RunSpec, prompt: PromptRecord) {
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
  const timeLimit = {
    time_limit_ms: spec.timeLimitMs,
    time_limit_of: spec.timeLimitOf,
  }
  const files = prompt.files === undefined ? {} : { files: prompt.files }
  if (spec.kind === 'agent') {
    return {
      kind: 'agent' as const,
      agent: spec.agent,
      delegation: spec.delegation,
      ...(spec.policy && { policy: spec.policy }),
      harness: spec.harness,
      prompt: prompt.reference,
      ...files,
      events: prompt.events,
      instructions: sha256(spec.instructions),
      skills: spec.skills.map(skillRecordOf),
      secrets: spec.secrets,
      environment,
      ...timeLimit,
      variables,
      values,
    }
  }
  return {
    kind: 'action' as const,
    ...files,
    ...(prompt.files === undefined ? {} : { events: prompt.events }),
    command: spec.command,
    repeatable: spec.repeatable,
    ...(spec.couldNotRun === undefined
      ? {}
      : { could_not_run: spec.couldNotRun }),
    secrets: spec.secrets,
    environment,
    ...timeLimit,
    variables,
    values,
  }
}
