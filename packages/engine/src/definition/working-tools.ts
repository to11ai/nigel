import { type Agent, delegationFor, requestedCapabilities } from './agent.ts'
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
      if (
        service.operations.includes(operation) ||
        service.operations.includes('shell')
      )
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

export function resolveWorkingTools(
  parsed: ParsedDefinition,
  evidence: ReadonlyMap<string, ToolEvidence> | undefined,
  subAgents: ReadonlySet<string>,
) {
  const workingTools = new Map<string, WorkingTools>()
  const enforcement = new Map<string, Enforcement>()
  const problems: Problem[] = []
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
    const required = agent.capabilities?.enforcement === 'required'
    if (!evidence && !required) continue
    const provider = parsed.read.environments[agent.environment]?.sandbox
    if (provider === undefined) continue
    const policyPath =
      agent.capabilities === undefined ? '/harness' : '/capabilities'
    const proof = evidence?.get(name)
    const subject = `the agent ${quoted(name)} with harness ${quoted(agent.harness.type)}`
    if (
      !proof ||
      proof.harness !== agent.harness.type ||
      proof.model !== agent.harness.model ||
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
    const request = requestedCapabilities(agent.capabilities) ?? proof.baseline
    const operations: Operation[] = []
    if (request.files !== 'none')
      operations.push('file read', 'file listing', 'file search')
    if (request.files === 'write') operations.push('file write')
    if (request.shell) operations.push('shell')
    if (request.web === 'search' || request.web === 'both')
      operations.push('web search')
    if (request.web === 'fetch' || request.web === 'both')
      operations.push('web fetch')
    const available = new Set(
      proof.demonstrated
        .filter((group) => group.every((op) => operations.includes(op)))
        .flat(),
    )
    const missing = operations.filter((op) => !available.has(op))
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
    const report = checkEnforcement(proof, operations, available.has('shell'))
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
    const delegation = delegationFor(
      agent.capabilities,
      subAgents.has(agent.harness.type),
    )
    if (missing.length > 0 || delegation === undefined) continue
    workingTools.set(name, { operations, delegation })
  }
  return { workingTools, enforcement, problems }
}
