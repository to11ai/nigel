// The spec of a run: everything that a runner needs to start it, built when
// the run is claimed (see What a run was given in
// docs/design/tasks-and-process.md#the-event-contract).

import { Effect, Result } from 'effect'
import { delegationFor } from '../definition/agent.ts'
import type { GraphStage, ProcessGraph } from '../definition/checks/graph.ts'
import { hiddenResults } from '../definition/checks/producers.ts'
import { parseExpression, readsOf } from '../definition/expression.ts'
import { pathFault } from '../definition/file-path.ts'
import { compilePattern } from '../definition/pattern.ts'
import type { Project } from '../definition/project.ts'
import {
  agentGiven,
  type LaunchQualification,
  type RunSpec,
  type RunStageKeys,
  recordOf,
  type Skill,
  skillNames,
  specOf,
  type TimeLimit,
  type Variable,
} from '../definition/run-spec.ts'
import type { AgentStage, RunStage } from '../definition/stage.ts'
import {
  policyFor,
  type QualifiedTools,
  qualificationKey,
} from '../definition/working-tools.ts'
import type { ContentReference } from '../store/content.ts'
import { defaults } from '../store/defaults.ts'
import { loadDefinition } from '../store/snapshots.ts'
import type { TaskContext } from '../store/with-task.ts'
import { evaluateVariable, variablesOf } from './conditions.ts'
import { SpecRefusedError } from './errors.ts'
import { graphOf } from './graph.ts'
import {
  filesOf,
  type PromptLimits,
  promptLimits,
  promptOf,
  promptParts,
} from './prompt.ts'
import {
  type ProcessState,
  readState,
  timeLeft,
  undecidedResults,
} from './state.ts'
import { type TextTrust, textTrust } from './trust.ts'

/** The run whose spec is built, as the claim locked it. */
export interface SpecRun {
  readonly id: string
  readonly stage: string
  readonly kind: 'agent' | 'action'
}

/** A spec and the cursors of the events of its files and prompt. */
export interface BuiltSpec {
  readonly spec: RunSpec
  readonly producers: ReadonlySet<string> | undefined
  readonly omittedFiles?: ReadonlyArray<string>
  /** In the order of the thread. */
  readonly events: ReadonlyArray<string>
  readonly threadLines: ReadonlyArray<number>
}

// Quote literal text before translating the two wildcards. A non-final **
// owns its slash so it can match no directories, even at the root.
export function matchesPath(selector: string) {
  if (!selector.includes('*')) return (path: string) => path === selector
  const parts = selector.split('/')
  const source = parts
    .map((part, index) => {
      const last = index === parts.length - 1
      if (part === '**') return last ? '(?:[^/]+/)*[^/]+' : '(?:[^/]+/)*'
      const component = part
        .replace(/[.+^$(){}|[\]\\?]/gu, '\\$&')
        .replaceAll('*', '[^/]*')
      return last ? component : `${component}/`
    })
    .join('')
  return Result.getOrThrow(compilePattern(`^${source}$`)).test
}

// Why check the verdict too: a skip keeps the visit count. The cursors
// survive removal so an active attempt can still describe surviving files.
export const approvedInputs = Effect.fnUntraced(function* (
  { tx, task }: TaskContext,
  selectors: AgentStage['files'],
) {
  const gates = selectors?.flatMap((item) =>
    typeof item === 'object' && 'approved_by' in item ? [item.approved_by] : [],
  )
  const approvals = new Map<string, readonly string[]>()
  if (gates?.length) {
    const rows = yield* tx.query(
      `select gate, file_cursors from gates g join tasks t on t.id = g.task
      where g.task = $1 and gate = any($2) and g.state = 'approved'
        and t.verdicts ->> g.gate = 'passed'
        and g.entry = (t.visits ->> g.gate)::integer`,
      [task.id, gates],
    )
    for (const row of rows)
      approvals.set(String(row.gate), row.file_cursors as string[])
  }
  return { approvals, approved: new Set([...approvals.values()].flat()) }
})

export const selectInputs = Effect.fnUntraced(function* (
  stage: string,
  selectors: AgentStage['files'],
  files: ReadonlyArray<{ path: string; cursor: string; current?: boolean }>,
  approvals?: ReadonlyMap<string, readonly string[]>,
) {
  const current = files.filter((file) => file.current !== false)
  if (selectors === undefined) return new Set(current.map((file) => file.path))
  const cursors = new Set<string>()
  const visible = new Set(files.map((file) => file.cursor))
  for (const item of selectors) {
    if (typeof item === 'object' && 'approved_by' in item) {
      const bound = approvals?.get(item.approved_by)
      if (!bound?.length || bound.some((cursor) => !visible.has(cursor)))
        return yield* new SpecRefusedError({
          reason: 'file_fault',
          stage,
          missing: `approved_by: ${item.approved_by}`,
        })
      for (const cursor of bound) cursors.add(cursor)
      continue
    }
    const selector = typeof item === 'string' ? item : item.path
    const test = matchesPath(selector)
    const matches = current.filter((file) => test(file.path))
    if (matches.length === 0 && (typeof item === 'string' || !item.optional))
      return yield* new SpecRefusedError({
        reason: 'file_fault',
        stage,
        missing: selector,
      })
    for (const file of matches) cursors.add(file.cursor)
  }
  const selected = new Set<string>()
  for (const { path, cursor } of files) {
    if (!cursors.has(cursor)) continue
    if (approvals?.size && selected.has(path))
      return yield* new SpecRefusedError({ reason: 'file_fault', stage })
    selected.add(path)
  }
  return selected
})

/**
 * Builds the spec of an attempt of a run under the lock of its task, from the
 * definition snapshot of the task and the rows of the database alone. It
 * works out the values of `with` of the stage and adds the six variables of
 * nigel to what the definition gives the run. It fails with
 * `SpecRefusedError` when the prompt would hold removed content, when the
 * prompt is longer than one content after its cut, or when a value of
 * `with` cannot be worked out. Why the prompt first: one move decides
 * both, and the reason then names the removal. An agent
 * run gets the prompt that the engine builds, the versions that the runner
 * named for the type of its harness in `harnesses`, and the instructions and
 * the skills whole from the snapshot. It returns nothing when the runner
 * cannot provide the capabilities that the agent requires.
 */
export const buildSpec = Effect.fnUntraced(function* (
  context: TaskContext,
  run: SpecRun,
  attempt: number,
  {
    runner,
    harnesses,
    subAgents,
    workingTools,
  }: {
    readonly runner: string
    readonly harnesses: Readonly<Record<string, ReadonlyArray<string>>>
    readonly subAgents: ReadonlySet<string>
    readonly workingTools:
      | ReadonlyMap<string, readonly QualifiedTools[]>
      | undefined
  },
  limits: PromptLimits = promptLimits,
  reads?: ReadonlyArray<string>,
  pinned?: ReadonlySet<string>,
) {
  const { tx, task } = context
  const snapshot = yield* loadDefinition(
    tx,
    task.project,
    task.definitionVersion,
  ).pipe(Effect.orDie)
  const graph = graphOf(snapshot)
  const at = graph.stage(run.stage)
  // Why the cast: a snapshot was parsed without an error, so each stage was
  // read whole, and a run is queued only for an agent stage or an action.
  const stage = at?.stage as AgentStage | RunStage | undefined
  if (at === undefined || stage === undefined) {
    return yield* Effect.die(
      new Error(`the stage ${run.stage} of the run ${run.id} is not defined`),
    )
  }
  const { definition } = snapshot
  const state = yield* readState(tx, task.id)
  const texts = yield* textTrust(tx, task.id)
  const { approvals, approved } = yield* approvedInputs(context, stage.files)
  const current = yield* filesOf(tx, task.id, pinned, approved)
  // Why check at claim: an event already in the thread may have bypassed
  // the tool that checks paths. Neither the prompt nor the runner can use it.
  for (const { file, event } of current) {
    if (file === undefined) continue
    const fault = pathFault(file.path)
    if (fault !== undefined) {
      return yield* Effect.die(
        new Error(`invalid file path at ${event.cursor}: ${fault.message}`),
      )
    }
  }
  // Recovery can narrow the task's snapshot, never widen it.
  let producers: Set<string> | undefined
  if (stage.kind === 'agent') {
    const declared = stage.reads && new Set(stage.reads)
    producers = declared
    if (reads) {
      const allowed = new Set(
        declared ? reads.filter((name) => declared.has(name)) : reads,
      )
      producers = allowed
      // Validation checked the snapshot. A recovery policy can now deny
      // a producer that a variable required, even for a presence test.
      const all = graph.stages.every(
        ({ stage, name }) => stage.kind === 'loop' || allowed.has(name),
      )
      if (
        !all &&
        Object.values(stage.with).some((value) =>
          hiddenResults(
            readsOf(Result.getOrThrow(parseExpression(value))),
            allowed,
          ),
        )
      ) {
        return yield* new SpecRefusedError({
          reason: 'recovery_blocked',
          stage: run.stage,
        })
      }
    }
  }
  // Stage selections name only stages. Recovery can also restrict task inputs.
  const allowInputs = reads === undefined || reads.includes('@input')
  const visible =
    producers === undefined
      ? current
      : current.filter(({ stage }) =>
          stage === '@input' ? allowInputs : producers.has(stage),
        )
  const inputs = selectInputs(
    run.stage,
    stage.files,
    visible.flatMap(({ file, event, current }) =>
      file ? [{ path: file.path, cursor: event.cursor, current }] : [],
    ),
    approvals,
  )
  const approvedPaths = new Set(
    visible.flatMap(({ file, event }) =>
      file && approved.has(event.cursor) ? [file.path] : [],
    ),
  )
  const entries = visible.filter(
    ({ file, event }) =>
      !file || !approvedPaths.has(file.path) || approved.has(event.cursor),
  )
  const files = entries.flatMap(({ file, event, stage, trust }) =>
    file === undefined ? [] : [{ file, event, stage, trust }],
  )
  let selected: ReadonlySet<string>
  let keys: RunStageKeys
  let events: ReadonlyArray<string>
  let omittedFiles: ReadonlyArray<string> = []
  let threadLines: ReadonlyArray<number> = []
  let environmentName: string
  if (stage.kind === 'run') {
    selected = yield* inputs
    events = files.map(({ event }) => event.cursor)
    keys = {
      ...stage,
      ...(yield* timeLimitFor(context, definition.project, stage.timeout)),
    }
    environmentName = stage.environment
  } else {
    const agent = definition.agents[stage.agent]
    if (agent === undefined) {
      return yield* Effect.die(
        new Error(`the agent of the stage ${run.stage} is not defined`),
      )
    }
    const versions = Object.hasOwn(harnesses, agent.harness.type)
      ? harnesses[agent.harness.type]
      : undefined
    let qualification: LaunchQualification | undefined
    if (workingTools) {
      const proofs = workingTools.get(
        qualificationKey({
          project: task.project,
          version: task.definitionVersion,
          agent: stage.agent,
          runner,
        }),
      )
      // Conflicting qualifications cannot be settled by the order of the list.
      if (proofs?.length !== 1) return undefined
      const [proof] = proofs
      if (
        !proof ||
        proof.harness !== agent.harness.type ||
        proof.model !== agent.harness.model ||
        proof.environment !== agent.environment ||
        proof.provider !==
          definition.environments[agent.environment]?.sandbox ||
        !versions?.length ||
        versions.length !== proof.versions.length ||
        versions.some((version, index) => version !== proof.versions[index])
      )
        return undefined
      const selection = policyFor(agent, proof)
      if (!selection) return undefined
      qualification = {
        ...selection,
        qualifiedServices: structuredClone(proof.services),
      }
    } else if (
      // Even `shell: false` needs selection support, but an old empty map does not.
      agent.capabilities !== undefined &&
      Object.keys(agent.capabilities).some((key) => key !== 'delegation')
    )
      return undefined
    const delegation = delegationFor(
      agent.capabilities,
      subAgents.has(agent.harness.type),
    )
    if (delegation === undefined) return undefined
    selected = yield* inputs
    const skills: Array<Skill> = []
    for (const name of skillNames(agent.skills, stage.skills)) {
      const files = definition.skills[name]
      if (files === undefined) {
        return yield* Effect.die(
          new Error(
            `the skill ${name} of the stage ${run.stage} is not defined`,
          ),
        )
      }
      skills.push({ name, files })
    }
    const prompt = yield* promptOf(
      yield* promptParts(
        tx,
        task,
        graph,
        state,
        texts,
        {
          name: run.stage,
          prompt: stage.prompt,
          result: stage.result,
        },
        run.id,
        entries,
        selected,
        limits,
        producers,
      ),
      limits,
    )
    // Why here: the cut never shortens the text of a person, so a prompt
    // can stay above what the store takes, and a run whose prompt cannot be
    // stored would never be claimed.
    if (Buffer.byteLength(prompt.text, 'utf8') > limits.bytes) {
      return yield* new SpecRefusedError({
        reason: 'prompt_too_large',
        stage: run.stage,
      })
    }
    events = prompt.events
    omittedFiles = prompt.omittedFiles
    threadLines = prompt.threadLines
    keys = {
      kind: 'agent',
      env: stage.env,
      artifacts: stage.artifacts,
      given: agentGiven(
        stage.agent,
        agent,
        { prompt: prompt.text, result: stage.result },
        skills,
        versions,
        delegation,
        qualification,
      ),
      ...(yield* timeLimitFor(
        context,
        definition.project,
        agent.budget.duration ?? defaults.run.agentTimeMs,
      )),
    }
    environmentName = agent.environment
  }
  const environment = definition.environments[environmentName]
  if (environment === undefined) {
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
  const given = yield* worked(graph, at, stage.with, state, texts, task.labels)
  const spec = specOf(
    keys,
    environmentName,
    environment,
    {
      project: task.project,
      task: task.id,
      stage: run.stage,
      run: run.id,
      attempt: String(attempt),
      key: row.key,
    },
    given,
    {
      files: files.flatMap(({ file }) =>
        selected.has(file.path) ? [file] : [],
      ),
      catalogue: files.map(({ file, stage, trust, event }) => ({
        path: file.path,
        size: file.size,
        stage,
        trust,
        cursor: event.cursor,
        available: selected.has(file.path),
      })),
    },
  )
  return {
    spec,
    events,
    threadLines,
    omittedFiles,
    producers,
  } satisfies BuiltSpec
})

/**
 * The payload of `run.spec` for a spec. The prompt of an agent run is stored
 * as salted content. Why salted: the thread holds the rest of its text, so
 * without a salt a text of it could be found by hashing guesses against
 * its digest. A value of a variable that takes more
 * than `defaults.spec.valueBytes` in the event, without its quotes, is stored
 * as salted content, and the payload holds its reference in the place of the
 * value. Why salted: the value can be a text that a removal deletes, and the
 * digest stays. Why the bytes in the event: the check of a definition counts
 * a value of `with` at that size, so the event stays within its limit. It
 * fails with `SpecRefusedError`, which names `stage`, when the payload of an
 * agent run is larger than one event holds and fits without the events of
 * its prompt. Why the prompt is named: the check of a definition bounds
 * what a definition gives the payload, and no number bounds the events of
 * the notes and the comments that a prompt holds. Why not without them: the
 * rest is no part of the prompt, such as the versions of a harness that a
 * runner names, and a task needs no decision for it. Nothing is written
 * before an event refers to a stored text.
 */
export const recordSpec = Effect.fnUntraced(function* (
  context: TaskContext,
  { spec, events }: BuiltSpec,
  stage: string,
  limits: PromptLimits = promptLimits,
) {
  const reference =
    spec.kind === 'agent'
      ? yield* context.store(spec.prompt, { salted: true })
      : { digest: '', size: 0 }
  const record = recordOf(spec, {
    reference,
    events,
    ...(spec.catalogue.length === 0
      ? {}
      : {
          files: yield* context.store(
            JSON.stringify({ catalogue: spec.catalogue, files: spec.files }),
            {
              salted: true,
            },
          ),
        }),
  })
  const held: Array<[string, string | ContentReference]> = []
  for (const [name, value] of Object.entries(record.values)) {
    held.push([
      name,
      Buffer.byteLength(JSON.stringify(value), 'utf8') - 2 >
      defaults.spec.valueBytes
        ? yield* context.store(value, { salted: true })
        : value,
    ])
  }
  // Why `fromEntries`: a variable can be named `__proto__`, which an
  // assignment would not make a member.
  const payload = { ...record, values: Object.fromEntries(held) }
  // Why `JSON.stringify`: the canonical form writes each string and each
  // number as it does, and the order of the members changes no length.
  const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8')
  // The bytes that the events take beyond an empty list.
  const ofEvents = Buffer.byteLength(JSON.stringify(events), 'utf8') - 2
  if (
    spec.kind === 'agent' &&
    bytes > limits.specBytes &&
    bytes - ofEvents <= limits.specBytes
  ) {
    return yield* new SpecRefusedError({ reason: 'prompt_too_large', stage })
  }
  return payload
})

// The time limit of a run whose own limit is `ownMs`: what the task has
// left when that is not more, and otherwise its own. Why the limit of the
// task when the two are equal: the stop then uses up the task, and a retry
// would find no time left. The walk checks the limit of the task before it
// queues a run, so the claim does not check it again.
const timeLimitFor = Effect.fnUntraced(function* (
  context: TaskContext,
  project: Pick<Project, 'budget'>,
  ownMs: number,
) {
  const left = timeLeft(yield* readState(context.tx, context.task.id), project)
  return (
    left !== undefined && left <= ownMs
      ? { timeLimitMs: Math.max(left, 0), timeLimitOf: 'task' }
      : { timeLimitMs: ownMs, timeLimitOf: 'run' }
  ) satisfies TimeLimit
})

// The values of `with` of a stage, worked out as texts with `task` in the
// order of their names, each with the trust level of what it read. The first
// that cannot be worked out refuses the spec.
const worked = Effect.fnUntraced(function* (
  graph: ProcessGraph,
  stage: GraphStage,
  declared: Readonly<Record<string, string>>,
  state: ProcessState,
  texts: TextTrust,
  labels: ReadonlyArray<string>,
) {
  const names = Object.keys(declared).sort()
  if (names.length === 0) return []
  const variables = variablesOf(graph, labels, state)
  const removed = undecidedResults(state)
  const given: Array<Variable> = []
  for (const name of names) {
    const expression = declared[name] ?? ''
    const done = yield* evaluateVariable(
      graph,
      stage,
      name,
      expression,
      variables,
      removed,
      texts,
    )
    if (Result.isFailure(done)) {
      return yield* new SpecRefusedError({
        reason: 'expression_error',
        stage: stage.name,
        evaluated: done.failure,
      })
    }
    given.push(done.success)
  }
  return given
})
