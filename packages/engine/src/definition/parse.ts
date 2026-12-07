import { Buffer } from 'node:buffer'
import { Effect, Result, Schema } from 'effect'
import { type Agent, AgentFile, splitFrontMatter } from './agent.ts'
import { type Environment, EnvironmentFile } from './environment.ts'
import { environmentForms, fileNameForm, projectForms } from './forms.ts'
import { problemsOf } from './issues.ts'
import { laterFiles } from './later.ts'
import { definitionLimits, limitPassed } from './limits.ts'
import { positionsIn } from './position.ts'
import type { Problem } from './problem.ts'
import { type Project, ProjectFile } from './project.ts'
import { ResultSchema, ResultSchemas } from './result.ts'
import { type Signal, SignalFile } from './signal.ts'
import type { JsonSchemaObject } from './values.ts'
import { readYaml } from './yaml.ts'

// The files of a definition: the path of each file in the folder, and its text.
export type DefinitionFiles = Readonly<Record<string, string>>

export interface Definition {
  readonly project: Project
  // Each file by its name: `agents/planner.md` is the agent `planner`.
  readonly agents: Readonly<Record<string, Agent>>
  readonly environments: Readonly<Record<string, Environment>>
  readonly signals: Readonly<Record<string, Signal>>
  // The files of each skill by their path inside the skill.
  readonly skills: Readonly<Record<string, Readonly<Record<string, string>>>>
}

export interface ParsedDefinition {
  // No definition is returned when any problem is an error.
  readonly definition: Definition | undefined
  readonly problems: ReadonlyArray<Problem>
}

// Every fault of a file in one pass, and a key that its place does not have
// is a fault. A fault keeps the value that did not fit, so that its message
// can name what was written and a list under `on` is told apart from other
// values (later.ts).
const options = {
  errors: 'all',
  onExcessProperty: 'error',
  reportInput: true,
} as const

export function parseDefinition(files: DefinitionFiles): ParsedDefinition {
  // A definition that passes a limit on its files is not read further.
  const limits = limitsPassed(files)
  if (limits.length > 0) return { definition: undefined, problems: limits }

  const problems: Array<Problem> = []

  // The schemas under `schemas/` by name, for the stages that name one.
  // Why Maps for what is found by a name: a name that an author writes, such
  // as `__proto__` or `toString`, finds nothing that the map does not hold.
  const schemas = new Map<string, typeof JsonSchemaObject.Type>()

  // Reads one YAML text and decodes it with the schema of its file type.
  // Every YAML text of a definition is read here. `forms` finds the faults
  // that the schema cannot say alone.
  const decode = <T>(
    schema: Schema.Decoder<T, ResultSchemas>,
    file: string,
    text: string,
    forms?: (file: string, value: unknown) => ReadonlyArray<Problem>,
  ): T | undefined => {
    // A file whose text is not plain data is not decoded further.
    const value = readYaml(file, text)
    if (Result.isFailure(value)) {
      problems.push(...value.failure)
      return undefined
    }
    const own = forms?.(file, value.success) ?? []
    problems.push(...own)
    const decoded = Schema.decodeUnknownEffect(schema)(
      value.success,
      options,
    ).pipe(
      Effect.provide(ResultSchemas.layer(schemas)),
      Effect.result,
      Effect.runSync,
    )
    if (Result.isSuccess(decoded)) return decoded.success
    // A fault that `forms` found is reported in its words, and not again in
    // those of the schema.
    problems.push(
      ...problemsOf(file, decoded.failure.issue).filter(
        (problem) =>
          !own.some(
            ({ code, path }) => code === problem.code && path === problem.path,
          ),
      ),
    )
    return undefined
  }

  // The schemas come first, because a stage can name one as its result.
  for (const [file, name, text] of filesIn(files, 'schemas/', '.yaml')) {
    problems.push(...fileNameForm(file, name))
    // A schema with a fault is reported with its own file. The stages that
    // name it are not told that it is missing.
    schemas.set(name, decode(ResultSchema, file, text) ?? {})
  }

  problems.push(...unexpectedFiles(files))

  const projectText = files['project.yaml']
  if (projectText === undefined) {
    problems.push(projectMissing(Object.hasOwn(files, 'project.yml')))
  }
  const project =
    projectText === undefined
      ? undefined
      : decode(ProjectFile, 'project.yaml', projectText, projectForms)

  const agents = new Map<string, Agent>()
  for (const [file, name, text] of filesIn(files, 'agents/', '.md')) {
    problems.push(...fileNameForm(file, name))
    const parts = splitFrontMatter(text)
    if (parts === undefined) {
      problems.push(noFrontMatter(file))
      continue
    }
    const agent = decode(AgentFile, file, parts.frontMatter)
    if (agent !== undefined) {
      agents.set(name, { ...agent, instructions: parts.instructions })
    }
  }

  const environments = new Map<string, Environment>()
  for (const [file, name, text] of filesIn(files, 'environments/', '.yaml')) {
    problems.push(...fileNameForm(file, name))
    const environment = decode(EnvironmentFile, file, text, environmentForms)
    if (environment !== undefined) environments.set(name, environment)
  }

  const signals = new Map<string, Signal>()
  for (const [file, name, text] of filesIn(files, 'signals/', '.yaml')) {
    problems.push(...fileNameForm(file, name))
    const signal = decode(SignalFile, file, text)
    if (signal !== undefined) signals.set(name, signal)
  }

  const skills = new Map<string, Readonly<Record<string, string>>>()
  for (const [path, text] of Object.entries(files)) {
    const [, skill, inside] = /^skills\/([^/]+)\/(.+)$/u.exec(path) ?? []
    if (skill === undefined || inside === undefined) continue
    // A skill is named by its folder, so its name is reported once.
    if (!skills.has(skill)) {
      problems.push(...fileNameForm(`skills/${skill}`, skill))
    }
    skills.set(skill, { ...skills.get(skill), [inside]: text })
  }

  problems.push(...laterFiles(Object.keys(files)))

  // Every problem about a file gets its position here, whichever check found
  // it. A problem that knows its position better than its path keeps it.
  const positionOf = positionsIn(files)
  const found = once(problems).map((problem) => {
    if (problem.file === undefined || problem.line !== undefined) return problem
    const position = positionOf(problem.file, problem.path)
    return position === undefined ? problem : { ...problem, ...position }
  })
  if (project === undefined || found.some(({ level }) => level === 'error')) {
    return { definition: undefined, problems: found }
  }
  return {
    // Why fromEntries: it makes each name a key of its own, also `__proto__`.
    definition: {
      project,
      agents: Object.fromEntries(agents),
      environments: Object.fromEntries(environments),
      signals: Object.fromEntries(signals),
      skills: Object.fromEntries(skills),
    },
    problems: found,
  }
}

// The files directly in a folder that have its ending, each with its name:
// the file name without the ending.
function filesIn(
  files: DefinitionFiles,
  folder: string,
  ending: string,
): ReadonlyArray<readonly [file: string, name: string, text: string]> {
  return Object.entries(files).flatMap(([file, text]) => {
    if (!file.startsWith(folder) || !file.endsWith(ending)) return []
    const name = file.slice(folder.length, -ending.length)
    return name === '' || name.includes('/') ? [] : [[file, name, text]]
  })
}

// Every limit on the files that the map passes. Sizes count the bytes of the
// text in UTF-8, as the file on disk holds it.
function limitsPassed(files: DefinitionFiles): ReadonlyArray<Problem> {
  const problems: Array<Problem> = []
  const texts = Object.entries(files)
  if (texts.length > definitionLimits.files) problems.push(limitPassed('files'))
  let total = 0
  for (const [file, text] of texts) {
    const bytes = Buffer.byteLength(text, 'utf8')
    total += bytes
    if (bytes > definitionLimits.fileBytes) {
      problems.push(limitPassed('fileBytes', file))
    }
  }
  if (total > definitionLimits.totalBytes) {
    problems.push(limitPassed('totalBytes'))
  }
  return problems
}

// The folders that take files of one ending, directly in the folder.
const endings = {
  'agents/': '.md',
  'environments/': '.yaml',
  'signals/': '.yaml',
  'schemas/': '.yaml',
} as const

// A file in one of those folders that is not of its form. Why: without this,
// `agents/planner.yaml` would be passed over without a word.
function unexpectedFiles(files: DefinitionFiles): ReadonlyArray<Problem> {
  return Object.keys(files).flatMap((file) =>
    Object.entries(endings).flatMap(([folder, ending]): Array<Problem> => {
      if (!file.startsWith(folder)) return []
      const inside = file.slice(folder.length)
      if (!inside.includes('/') && inside.endsWith(ending)) return []
      const base = inside.slice(inside.lastIndexOf('/') + 1)
      const dot = base.lastIndexOf('.')
      const name = dot > 0 ? base.slice(0, dot) : base
      return [
        {
          level: 'error',
          code: 'unexpected_file',
          file,
          path: '/',
          message: `${folder} takes only files that end in ${ending}, and no folders`,
          hint: `Rename it to ${folder}${name}${ending}.`,
        },
      ]
    }),
  )
}

function projectMissing(withYml: boolean): Problem {
  const problem: Problem = {
    level: 'error',
    code: 'project_missing',
    file: 'project.yaml',
    path: '/',
    message: 'a definition needs a file project.yaml at the top of its folder',
  }
  if (!withYml) return problem
  return {
    ...problem,
    message: `${problem.message}; project.yml is there, and nigel reads only the ending .yaml`,
    hint: 'Rename project.yml to project.yaml.',
  }
}

function noFrontMatter(file: string): Problem {
  return {
    level: 'error',
    code: 'front_matter',
    file,
    path: '/',
    message:
      'an agent file starts with front matter: its configuration between two lines "---", then its instructions',
  }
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
