import { crossChecks } from './checks/index.ts'
import {
  type Definition,
  type DefinitionFiles,
  type ParsedDefinition,
  parseDefinition,
} from './parse.ts'
import { once, type Problem } from './problem.ts'
import {
  type Enforcement,
  resolveWorkingTools,
  type ToolEvidence,
  type ToolRequest,
  type WorkingTools,
} from './working-tools.ts'

export interface ValidatedDefinition {
  // Offline selections only. The current runner does not apply this menu.
  readonly workingTools?: ReadonlyMap<string, WorkingTools>
  readonly enforcement?: ReadonlyMap<string, Enforcement>
  readonly requests?: ReadonlyMap<string, ToolRequest>
  // True when no problem is an error. A warning and a part that was not
  // checked are no fault.
  readonly ok: boolean
  readonly problems: ReadonlyArray<Problem>
  // Nothing while any problem is an error.
  readonly definition: Definition | undefined
}

export interface Deployment {
  // The names of the secrets that the deployment has stored. Each place
  // that names another secret then gets a warning.
  readonly storedSecrets?: ReadonlyArray<string>
  /** Harness types qualified for native delegation in this deployment. */
  readonly subAgents?: ReadonlyArray<string> | undefined
  readonly workingTools?: ReadonlyMap<string, ToolEvidence>
}

// Validates the files of a definition as a whole: the parser reads every
// file to its end, and the cross-checks then check how the files fit
// together, in the same pass. The command line and `nigel apply` ask this
// one question. It does not throw.
export function validateDefinition(
  files: DefinitionFiles,
  deployment: Deployment = {},
): ValidatedDefinition {
  return validateParsedDefinition(parseDefinition(files), deployment)
}

export function validateParsedDefinition(
  parsed: ParsedDefinition,
  deployment: Deployment = {},
): ValidatedDefinition {
  const { definition, problems, read } = parsed
  const { storedSecrets } = deployment
  const subAgents = new Set(deployment.subAgents)
  const resolution =
    deployment.workingTools ||
    Object.values(read.agents).some(
      (agent) => agent.capabilities?.enforcement === 'required',
    )
      ? resolveWorkingTools(parsed, deployment.workingTools, subAgents)
      : undefined
  // A problem of a cross-check gets the position of its key, or of the
  // nearest key above it that the file holds.
  const crossProblems = crossChecks
    .flatMap((check) => check({ read, storedSecrets, subAgents }))
    .concat(resolution?.problems ?? [])
    .map((problem) => {
      if (problem.file === undefined || problem.line !== undefined) {
        return problem
      }
      const position = read.positionOf(problem.file, problem.path)
      return position === undefined ? problem : { ...problem, ...position }
    })
  const all = once([...problems, ...crossProblems])
  const ok = !all.some(({ level }) => level === 'error')
  return {
    ok,
    problems: all,
    definition: ok ? definition : undefined,
    ...(resolution && {
      workingTools: resolution.workingTools,
      enforcement: resolution.enforcement,
      requests: resolution.requests,
    }),
  }
}
