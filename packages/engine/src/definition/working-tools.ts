import { type Agent, delegationFor, requestedCapabilities } from './agent.ts'
import type { ParsedDefinition } from './parse.ts'
import type { Problem } from './problem.ts'
import { quoted } from './words.ts'

type Operation =
  | 'file read'
  | 'file listing'
  | 'file search'
  | 'file write'
  | 'shell'
  | 'web search'
  | 'web fetch'

export interface ToolEvidence {
  readonly harness: string
  readonly model?: string
  readonly environment: string
  readonly baseline: Omit<
    Required<NonNullable<Agent['capabilities']>>,
    'delegation'
  >
  // Each selectable tool contributes all the authority in one group.
  readonly demonstrated: ReadonlyArray<ReadonlyArray<Operation>>
}

export interface WorkingTools {
  readonly operations: ReadonlyArray<Operation>
  readonly delegation: boolean
}

export function resolveWorkingTools(
  parsed: ParsedDefinition,
  evidence: ReadonlyMap<string, ToolEvidence>,
  subAgents: ReadonlySet<string>,
) {
  const workingTools = new Map<string, WorkingTools>()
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
    const proof = evidence.get(name)
    const subject = `the agent ${quoted(name)} with harness ${quoted(agent.harness.type)}`
    if (
      !proof ||
      proof.harness !== agent.harness.type ||
      proof.model !== agent.harness.model ||
      proof.environment !== agent.environment
    ) {
      problems.push({
        level: 'error',
        code: 'tool_evidence_missing',
        file,
        path: '/harness',
        message: `${subject} has no matching working tool evidence`,
        hint: 'Supply qualification for this harness, model and environment.',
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
        path: agent.capabilities === undefined ? '/harness' : '/capabilities',
        message: `${subject} lacks demonstrated tools for ${missing.join(', ')} without wider access`,
        hint: 'Choose a harness qualified for these operations or narrow the agent’s capabilities.',
      })
      continue
    }
    // The delegation cross-check reports an unmet requirement at its key.
    const delegation = delegationFor(
      agent.capabilities,
      subAgents.has(agent.harness.type),
    )
    if (delegation === undefined) continue
    workingTools.set(name, { operations, delegation })
  }
  return { workingTools, problems }
}
