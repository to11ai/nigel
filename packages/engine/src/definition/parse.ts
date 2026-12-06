import { Result, Schema } from 'effect'
import { problemsOf } from './issues.ts'
import type { Problem } from './problem.ts'
import { type Project, ProjectFile } from './project.ts'
import { readYaml } from './yaml.ts'

// The files of a definition: the path of each file in the folder, and its text.
export type DefinitionFiles = Readonly<Record<string, string>>

export interface Definition {
  readonly project: Project
}

export interface ParsedDefinition {
  // No definition is returned when any problem is an error.
  readonly definition: Definition | undefined
  readonly problems: ReadonlyArray<Problem>
}

// Every fault of a file in one pass, and a key that its place does not have
// is a fault.
const options = { errors: 'all', onExcessProperty: 'error' } as const

const decodeProject = Schema.decodeUnknownResult(ProjectFile)

export function parseDefinition(files: DefinitionFiles): ParsedDefinition {
  const text = files['project.yaml'] ?? ''
  // A file whose text is not plain data is not decoded further.
  const value = readYaml('project.yaml', text)
  if (Result.isFailure(value)) {
    return { definition: undefined, problems: once(value.failure) }
  }
  const project = decodeProject(value.success, options)
  if (Result.isFailure(project)) {
    return {
      definition: undefined,
      problems: once(problemsOf('project.yaml', project.failure.issue)),
    }
  }
  return { definition: { project: project.success }, problems: [] }
}

// The same file, path and message is reported once.
function once(problems: ReadonlyArray<Problem>): ReadonlyArray<Problem> {
  const seen = new Set<string>()
  return problems.filter((problem) => {
    const key = JSON.stringify([problem.file, problem.path, problem.message])
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}
