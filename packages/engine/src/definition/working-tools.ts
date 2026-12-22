import { Schema } from 'effect'
import {
  type Agent,
  AgentFile,
  delegationFor,
  requestedCapabilities,
} from './agent.ts'
import type { ParsedDefinition } from './parse.ts'
import type { Problem } from './problem.ts'
import { quoted } from './words.ts'

const allOperations = [
  'file read',
  'file listing',
  'file search',
  'file write',
  'shell',
  'web search',
  'web fetch',
] as const
type Operation = (typeof allOperations)[number]

const operations = Schema.Array(Schema.Literals(allOperations)).check(
  Schema.isMaxLength(allOperations.length),
)
const request = Schema.requiredKey(AgentFile.fields.capabilities)
const controls = request.fields
export const AttemptPolicy = Schema.Struct({
  request: Schema.Union([Schema.Literal('baseline'), request]),
  defaults: Schema.Struct({
    files: Schema.requiredKey(controls.files),
    shell: Schema.requiredKey(controls.shell),
    web: Schema.requiredKey(controls.web),
    enforcement: Schema.requiredKey(controls.enforcement),
    delegation: Schema.requiredKey(controls.delegation),
  }),
  qualification: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/u)),
  placement: Schema.Literals(['inside', 'split']),
  operations,
  enforced: operations,
  serviceRoutes: operations,
})
export type AttemptPolicy = typeof AttemptPolicy.Type

export interface QualifiedTools extends ToolEvidence {
  readonly project: string
  readonly version: number
  readonly agent: string
  readonly runner: string
  readonly versions: readonly string[]
  readonly qualification: string
}

export function qualificationKey({
  project,
  version,
  agent,
  runner,
}: Pick<QualifiedTools, 'project' | 'version' | 'agent' | 'runner'>) {
  return JSON.stringify([project, version, agent, runner])
}

export interface ToolEvidence {
  readonly harness: string
  readonly model?: string
  readonly environment: string
  readonly provider: string
  readonly placement: 'inside' | 'split'
  // Proven across all paths inside this sandbox, including a selected shell.
  readonly prevented: ReadonlyArray<Operation>
  // Independent paths outside the sandbox's controls. Names are public labels.
  readonly services: ReadonlyArray<{
    readonly name: string
    readonly operations: ReadonlyArray<Operation>
  }>
  readonly baseline: Omit<
    Required<NonNullable<Agent['capabilities']>>,
    'delegation' | 'enforcement'
  >
  // Each selectable tool contributes all the authority in one group.
  readonly demonstrated: ReadonlyArray<ReadonlyArray<Operation>>
}

export interface ToolRequest {
  readonly defaults: AttemptPolicy['defaults']
  readonly operations: readonly Operation[]
  readonly missing: readonly Operation[]
}

export interface WorkingTools {
  readonly operations: ReadonlyArray<Operation>
  readonly delegation: boolean
}

export interface Enforcement {
  readonly provider: string
  readonly placement: ToolEvidence['placement']
  readonly environment: string
  readonly enforced: ReadonlyArray<Operation>
  readonly gaps: ReadonlyArray<{
    readonly operation: Operation
    readonly routes: readonly string[]
  }>
}

function serviceAllows(operations: readonly Operation[], operation: Operation) {
  return operations.includes(operation) || operations.includes('shell')
}

function checkEnforcement(
  proof: ToolEvidence,
  operations: readonly Operation[],
  shellAvailable: boolean,
): Enforcement {
  const { provider, placement, environment } = proof
  const enforced: Operation[] = []
  const gaps = []
  for (const operation of allOperations) {
    if (operations.includes(operation)) continue
    const blocked = provider !== 'local' && proof.prevented.includes(operation)
    const routes = []
    if (!blocked && shellAvailable) routes.push('shell')
    for (const service of proof.services) {
      if (serviceAllows(service.operations, operation))
        routes.push(`service ${quoted(service.name)}`)
    }
    if (blocked && routes.length === 0) {
      enforced.push(operation)
    } else {
      gaps.push({ operation, routes })
    }
  }
  return { provider, placement, environment, enforced, gaps }
}

export function requestedOperations(defaults: AttemptPolicy['defaults']) {
  const operations: Operation[] = []
  if (defaults.files !== 'none')
    operations.push('file read', 'file listing', 'file search')
  if (defaults.files === 'write') operations.push('file write')
  if (defaults.shell) operations.push('shell')
  if (defaults.web === 'search' || defaults.web === 'both')
    operations.push('web search')
  if (defaults.web === 'fetch' || defaults.web === 'both')
    operations.push('web fetch')
  return operations
}

function selectTools(choices: Agent['capabilities'], proof: ToolEvidence) {
  const { files, shell, web } = proof.baseline
  const defaults =
    requestedCapabilities(choices) ??
    ({ files, shell, web, delegation: 'auto', enforcement: 'report' } as const)
  const operations = requestedOperations(defaults)
  const slots: number[] = []
  const available = new Set<Operation>()
  for (const [slot, group] of proof.demonstrated.entries()) {
    if (!group.length || !group.every((op) => operations.includes(op))) continue
    slots.push(slot)
    for (const operation of group) available.add(operation)
  }
  const missing = operations.filter((op) => !available.has(op))
  const report = checkEnforcement(proof, operations, available.has('shell'))
  return { defaults, operations, missing, report, slots }
}

export function policyFor(
  agent: Pick<Agent, 'capabilities'>,
  proof: ToolEvidence & Pick<QualifiedTools, 'qualification'>,
) {
  const { defaults, operations, missing, report, slots } = selectTools(
    agent.capabilities,
    proof,
  )
  if (
    missing.length ||
    (defaults.enforcement === 'required' && report.gaps.length)
  )
    return undefined
  const policy = {
    request: agent.capabilities ?? ('baseline' as const),
    defaults,
    operations,
    qualification: proof.qualification,
    placement: proof.placement,
    enforced: report.enforced,
    serviceRoutes: allOperations.filter((op) =>
      proof.services.some((service) => serviceAllows(service.operations, op)),
    ),
  }
  if (!Schema.is(AttemptPolicy)(policy)) return undefined
  return { policy, inventory: { qualification: proof.qualification, slots } }
}

export function* readablePolicies(parsed: ParsedDefinition) {
  // A broken policy must not look like an omitted one.
  const invalid = new Set(
    parsed.problems
      .filter(
        ({ level, path }) =>
          level === 'error' &&
          (path === '/' ||
            /^\/(capabilities|harness|environment)(\/|$)/u.test(path)),
      )
      .map((p) => p.file),
  )
  for (const [name, agent] of Object.entries(parsed.read.agents)) {
    const file = `agents/${name}.md`
    if (
      invalid.has(file) ||
      agent.harness?.type === undefined ||
      agent.environment === undefined
    )
      continue
    yield {
      name,
      file,
      capabilities: agent.capabilities,
      harness: agent.harness.type,
      model: agent.harness.model,
      environment: agent.environment,
    }
  }
}

export function resolveWorkingTools(
  parsed: ParsedDefinition,
  evidence: ReadonlyMap<string, ToolEvidence> | undefined,
  subAgents: ReadonlySet<string>,
) {
  const workingTools = new Map<string, WorkingTools>()
  const enforcement = new Map<string, Enforcement>()
  const requests = new Map<string, ToolRequest>()
  const problems: Problem[] = []
  for (const agent of readablePolicies(parsed)) {
    const { name, file, harness } = agent
    const required = agent.capabilities?.enforcement === 'required'
    if (!evidence && !required) continue
    const provider = parsed.read.environments[agent.environment]?.sandbox
    if (provider === undefined) continue
    const policyPath =
      agent.capabilities === undefined ? '/harness' : '/capabilities'
    const proof = evidence?.get(name)
    const subject = `the agent ${quoted(name)} with harness ${quoted(harness)}`
    if (
      !proof ||
      proof.harness !== harness ||
      proof.model !== agent.model ||
      proof.environment !== agent.environment ||
      proof.provider !== provider
    ) {
      problems.push({
        level: 'error',
        code: 'tool_evidence_missing',
        file,
        path: required ? '/capabilities/enforcement' : '/harness',
        message: `${subject} has no matching working tool evidence`,
        hint: 'Supply qualification for this harness, model, environment and sandbox provider.',
      })
      continue
    }
    const { defaults, operations, missing, report } = selectTools(
      agent.capabilities,
      proof,
    )
    requests.set(name, { defaults, operations, missing })
    if (missing.length > 0) {
      problems.push({
        level: 'error',
        code: 'operation_unavailable',
        file,
        path: policyPath,
        message: `${subject} lacks demonstrated tools for ${missing.join(', ')} without wider access`,
        hint: 'Choose a harness qualified for these operations or narrow the agent’s capabilities.',
      })
    }
    enforcement.set(name, report)
    if (report.gaps.length > 0) {
      const gaps = report.gaps.map(({ operation, routes }) =>
        routes.length ? `${operation} via ${routes.join(', ')}` : operation,
      )
      problems.push({
        level: required ? 'error' : 'warning',
        code: 'enforcement_gap',
        file,
        path: required ? '/capabilities/enforcement' : policyPath,
        message: `${subject} on ${quoted(proof.provider)} (${proof.placement}) has no demonstrated protection against ${gaps.join('; ')}`,
        hint: 'Choose an environment proven to block these operations on every route.',
      })
      if (required) continue
    }
    // The delegation cross-check reports an unmet requirement at its key.
    const delegation = delegationFor(agent.capabilities, subAgents.has(harness))
    if (missing.length > 0 || delegation === undefined) continue
    workingTools.set(name, { operations, delegation })
  }
  return { workingTools, enforcement, requests, problems }
}
