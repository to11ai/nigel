import { Buffer } from 'node:buffer'
import type { Schema } from 'effect'
import { type Agent, AgentFile, splitFrontMatter } from './agent.ts'
import { decodeKeyByKey } from './decode.ts'
import { type Environment, EnvironmentFile } from './environment.ts'
import { environmentForms, fileNameForm, projectForms } from './forms.ts'
import { problemsOf } from './issues.ts'
import { laterFiles } from './later.ts'
import { definitionLimits, limitPassed, stagesPassed } from './limits.ts'
import { keysIn, type Position, positionsIn } from './position.ts'
import {
  appendProblems,
  once,
  type Problem,
  pointer,
  segmentsOf,
} from './problem.ts'
import { type Project, ProjectFile } from './project.ts'
import { ResultSchema, type ResultSchemas } from './result.ts'
import { type Signal, SignalFile } from './signal.ts'
import type { JsonSchemaObject } from './values.ts'
import { unstorable } from './words.ts'
import { type ParsedYaml, readYaml } from './yaml.ts'

// The files of a definition: the path of each file in the folder, and its text.
export type DefinitionFiles = Readonly<Record<string, string>>

// A caller can supply a map directly, without the folder reader.
export function withoutCases(files: DefinitionFiles): DefinitionFiles {
  if (!Object.keys(files).some((path) => path.startsWith('tests/')))
    return files
  return Object.fromEntries(
    Object.entries(files).filter(([path]) => !path.startsWith('tests/')),
  )
}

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
  // What the parser read, also when a problem is an error. The checks that
  // follow parsing read this and no file.
  readonly read: ReadDefinition
}

// What the parser read of a definition, and where. A fault costs the
// smallest part around it, and that part is missing from what was read:
// a key that its place does not have, the value of a key that does not fit,
// a required key that is missing, and the kind of a stage or of an artifact
// that has two keys that name a kind, or none, with the keys that only a
// kind has. A file that cannot be read gives an empty map.
export interface ReadDefinition {
  // Nothing when the definition has no `project.yaml`.
  readonly project: Partly<Project> | undefined
  // One entry for each file of the folder, also for a file that could not
  // be read: `agents/planner.md` is the agent `planner`.
  readonly agents: Readonly<Record<string, Partly<Agent>>>
  readonly environments: Readonly<Record<string, Partly<Environment>>>
  readonly signals: Readonly<Record<string, Partly<Signal>>>
  readonly skills: Readonly<Record<string, Readonly<Record<string, string>>>>
  // The schema of each file under `schemas/` by its name, as it was read:
  // `schemas/report.yaml` is the schema `report`. A file that could not be
  // read is nothing.
  readonly schemas: Readonly<
    Record<string, typeof JsonSchemaObject.Type | undefined>
  >
  // Where the author wrote the `result` of the stage at `stage`, a JSON
  // pointer in project.yaml: the key `result` itself for a schema written in
  // place, or the file under `schemas/` that it names, at `/`. Nothing when
  // the stage has no key `result`. A name that no file has stands at the key.
  readonly resultFrom: (stage: string) => ResultPlace | undefined
  // Only for diagnostics. The file schema still refuses every `reads`.
  readonly readsAt: (stage: string) => unknown
  // Whether the parser left the value at `path`, a JSON pointer, of `file`
  // unread, or a value above it, because of a fault. It is false for a
  // place that the file does not hold and for a file that is not there.
  readonly notRead: (file: string, path: string) => boolean
  // The position of a path in a file, as a problem has it: the key that the
  // path names, or the nearest key above it that the file holds.
  readonly positionOf: (file: string, path: string) => Position | undefined
  // The names that a file holds at a path, read or not: the keys of a map,
  // or the indexes of a list, in the order of the file. None for a path
  // that the file does not hold or that holds neither.
  readonly keysAt: (file: string, path: string) => ReadonlyArray<string>
}

// A place in a file of a definition.
export interface ResultPlace {
  readonly file: string
  // A JSON pointer.
  readonly path: string
}

// A value as far as it was read: a key of a map may be missing, and an item
// of a list that was not read is nothing in its place.
export type Partly<T> = T extends string | number | boolean | null | undefined
  ? T
  : T extends ReadonlyArray<infer Item>
    ? ReadonlyArray<Partly<Item> | undefined>
    : { readonly [Key in keyof T]?: Partly<T[Key]> }

export function parseDefinition(
  input: DefinitionFiles,
  source: 'input' | 'snapshot' = 'input',
): ParsedDefinition {
  const files = withoutCases(input)
  // A definition that passes a limit on its files is not read further.
  const limits = limitsPassed(files, source)
  if (limits.length > 0) {
    return {
      definition: undefined,
      problems: limits,
      read: {
        agents: {},
        environments: {},
        signals: {},
        skills: {},
        schemas: {},
        resultFrom: () => undefined,
        readsAt: () => undefined,
        project: undefined,
        notRead: (file) => Object.hasOwn(files, file),
        positionOf: positionsIn(files),
        keysAt: keysIn(files),
      },
    }
  }

  const problems: Array<Problem> = []

  // A file whose text holds a zero character or half of a character pair is
  // reported once, where the first one stands, and is not read. Why every
  // file, also one that nothing reads: the snapshot of a definition stores
  // each file. A file that is read from a disk holds no half of a character
  // pair, and a caller that hands the files in can give one.
  const unstorableFiles = new Set<string>()
  for (const [file, text] of Object.entries(files)) {
    const problem = unstorableFile(file, text)
    if (problem === undefined) continue
    unstorableFiles.add(file)
    problems.push(problem)
  }

  // The places that were not read, by file, as JSON pointers.
  const unread = new Map<string, Set<string>>()
  const notReadAt = (file: string, path: ReadonlyArray<string>) => {
    const places = unread.get(file) ?? new Set()
    places.add(pointer(path))
    unread.set(file, places)
  }
  // The YAML of each file, read once.
  const parsed = new Map<string, ParsedYaml>()

  // The schemas under `schemas/` by name, for the stages that name one.
  // Why Maps for what is found by a name: a name that an author writes, such
  // as `__proto__` or `toString`, finds nothing that the map does not hold.
  const schemas = new Map<string, typeof JsonSchemaObject.Type | undefined>()
  // The value of each YAML text as YAML read it, for where a result came
  // from.
  const values = new Map<string, unknown>()
  // The schema discards every `reads`, so keep YAML faults separate. A
  // discarded item leaves the selection unknown, not one producer shorter.
  const discardedSelections = new Set<string>()

  // Reads one YAML text with the schema of its file type, key by key.
  // Every YAML text of a definition is read here. `forms` finds the faults
  // that the schema cannot say alone. A text that cannot be read gives
  // nothing.
  const decode = <T>(
    schema: Schema.Decoder<T, ResultSchemas>,
    file: string,
    text: string,
    forms?: (file: string, value: unknown) => ReadonlyArray<Problem>,
    // A limit that the value passes as a whole. The file is then not read.
    limit?: (file: string, value: unknown) => Problem | undefined,
  ): Partly<T> | undefined => {
    if (unstorableFiles.has(file)) {
      fileNotRead(file, 'unrecordable_text')
      return undefined
    }
    const yaml = readYaml(file, text)
    parsed.set(file, yaml.parsed)
    values.set(file, yaml.value)
    const passed =
      yaml.value === undefined ? undefined : limit?.(file, yaml.value)
    if (passed !== undefined) {
      problems.push(passed)
      fileNotRead(file, passed.code)
      return undefined
    }
    appendProblems(problems, yaml.problems)
    for (const path of yaml.unread) {
      notReadAt(file, path)
      if (file === 'project.yaml' && path.includes('reads')) {
        discardedSelections.add(
          pointer(path.slice(0, path.lastIndexOf('reads') + 1)),
        )
      }
    }
    if (yaml.value === undefined) {
      fileNotRead(file, yaml.problems[0]?.code ?? 'yaml_syntax')
      return undefined
    }
    // A form of a value that is not read gives no problem.
    const skipped = new Set(yaml.unread.map(pointer))
    const own = (forms?.(file, yaml.value) ?? []).filter(
      ({ path }) => !atOrBelow(path, skipped),
    )
    appendProblems(problems, own)
    const decoded = decodeKeyByKey(schema, yaml.value, schemas, skipped)
    for (const path of decoded.unread) notReadAt(file, path)
    // A fault that `forms` found is reported in its words, and not again in
    // those of the schema.
    appendProblems(
      problems,
      decoded.issues
        .flatMap((issue) => problemsOf(file, issue))
        .filter(
          (problem) =>
            !own.some(
              ({ code, path }) =>
                code === problem.code && path === problem.path,
            ),
        ),
    )
    return decoded.value as Partly<T> | undefined
  }

  // A file that could not be read is not checked, and that is said.
  const fileNotRead = (file: string, error: string) => {
    notReadAt(file, [])
    problems.push(fileUnchecked(file, error))
  }

  // The schemas come first, because a stage can name one as its result.
  for (const [file, name, text] of filesIn(files, 'schemas/', '.yaml')) {
    problems.push(...fileNameForm(file, name))
    // A schema with a fault is reported with its own file. The result of a
    // stage that names it is not read, and the stage is not told that the
    // schema is missing.
    const schema = decode(ResultSchema, file, text)
    schemas.set(
      name,
      notRead(file, '/') ? undefined : (schema as typeof JsonSchemaObject.Type),
    )
  }

  problems.push(...unexpectedFiles(files))

  const projectText = files['project.yaml']
  if (projectText === undefined) {
    problems.push(projectMissing(Object.hasOwn(files, 'project.yml')))
  }
  const project =
    projectText === undefined
      ? undefined
      : (decode(
          ProjectFile,
          'project.yaml',
          projectText,
          projectForms,
          stagesPassed,
        ) ?? {})

  const agents = new Map<string, Partly<Agent>>()
  for (const [file, name, text] of filesIn(files, 'agents/', '.md')) {
    problems.push(...fileNameForm(file, name))
    if (unstorableFiles.has(file)) {
      fileNotRead(file, 'unrecordable_text')
      agents.set(name, {})
      continue
    }
    const parts = splitFrontMatter(text)
    if (parts === undefined) {
      problems.push(noFrontMatter(file))
      fileNotRead(file, 'front_matter')
      agents.set(name, {})
      continue
    }
    const agent = decode(AgentFile, file, parts.frontMatter)
    agents.set(name, { ...agent, instructions: parts.instructions })
  }

  const environments = new Map<string, Partly<Environment>>()
  for (const [file, name, text] of filesIn(files, 'environments/', '.yaml')) {
    problems.push(...fileNameForm(file, name))
    environments.set(
      name,
      decode(EnvironmentFile, file, text, environmentForms) ?? {},
    )
  }

  const signals = new Map<string, Partly<Signal>>()
  for (const [file, name, text] of filesIn(files, 'signals/', '.yaml')) {
    problems.push(...fileNameForm(file, name))
    signals.set(name, decode(SignalFile, file, text) ?? {})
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
  const positionOf = positionsIn(files, parsed)
  const found = once(problems).map((problem) => {
    if (problem.file === undefined || problem.line !== undefined) return problem
    const position = positionOf(problem.file, problem.path)
    return position === undefined ? problem : { ...problem, ...position }
  })

  function notRead(file: string, path: string): boolean {
    const places = unread.get(file)
    return places !== undefined && atOrBelow(path, places)
  }

  function writtenAt(path: ReadonlyArray<string>): unknown {
    let written: unknown = values.get('project.yaml')
    for (const key of path) {
      if (typeof written !== 'object' || written === null) return undefined
      if (!Object.hasOwn(written, key)) return undefined
      written = (written as { readonly [key: string]: unknown })[key]
    }
    return written
  }

  function resultFrom(stage: string): ResultPlace | undefined {
    const path = [...segmentsOf(stage), 'result']
    const written = writtenAt(path)
    if (written === undefined) return undefined
    return typeof written === 'string' && schemas.has(written)
      ? { file: `schemas/${written}.yaml`, path: '/' }
      : { file: 'project.yaml', path: pointer(path) }
  }

  // Why fromEntries: it makes each name a key of its own, also `__proto__`.
  const read: ReadDefinition = {
    project,
    agents: Object.fromEntries(agents),
    environments: Object.fromEntries(environments),
    signals: Object.fromEntries(signals),
    skills: Object.fromEntries(skills),
    schemas: Object.fromEntries(schemas),
    resultFrom,
    readsAt: (stage) =>
      discardedSelections.has(`${stage}/reads`)
        ? undefined
        : writtenAt([...segmentsOf(stage), 'reads']),
    notRead,
    positionOf,
    keysAt: keysIn(files, parsed),
  }
  // Without an error, every part of every file was read, and what was read
  // is the definition.
  if (project === undefined || found.some(({ level }) => level === 'error')) {
    return { definition: undefined, problems: found, read }
  }
  return {
    definition: {
      project: project as Project,
      agents: read.agents as Definition['agents'],
      environments: read.environments as Definition['environments'],
      signals: read.signals as Definition['signals'],
      skills: read.skills,
    },
    problems: found,
    read,
  }
}

// Whether a path, a JSON pointer, is one of the places or lies below one.
function atOrBelow(path: string, places: ReadonlySet<string>): boolean {
  if (places.has('/')) return true
  let at = ''
  for (const segment of path.slice(1).split('/')) {
    at = `${at}/${segment}`
    if (places.has(at)) return true
  }
  return false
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
function limitsPassed(
  files: DefinitionFiles,
  source: 'input' | 'snapshot',
): ReadonlyArray<Problem> {
  const problems: Array<Problem> = []
  const texts = Object.entries(files)
  if (texts.length > definitionLimits.files) problems.push(limitPassed('files'))
  let total = 0
  for (const [file, text] of texts) {
    // Why: tasks keep their snapshots, including those accepted before the path limit.
    if (
      source === 'input' &&
      Buffer.byteLength(file, 'utf8') > definitionLimits.pathBytes
    ) {
      problems.push(limitPassed('pathBytes', file))
    }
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

// What a file that could not be read keeps from being checked. `error` is
// the code of the problem that stands in the way.
function fileUnchecked(file: string, error: string): Problem {
  const what =
    file === 'project.yaml'
      ? 'the process was not checked, nor anything else in project.yaml'
      : 'nothing in this file was checked'
  return {
    level: 'unchecked',
    code: 'file_unchecked',
    file,
    path: '/',
    line: 1,
    column: 1,
    message: `${what}, because of the error ${error}; run again when it is gone`,
  }
}

// The problem of a file whose text holds what nigel cannot store, at the
// first zero character, or at the first half of a character pair in a text
// without one.
export function unstorableFile(
  file: string,
  text: string,
): Problem | undefined {
  const held = unstorable(text)
  if (held === undefined) return undefined
  // Why `Cs`: with the flag `u` it matches half of a character pair and no
  // whole pair.
  const at =
    held === 'a zero character'
      ? text.indexOf('\u0000')
      : text.search(/\p{Cs}/u)
  const before = text.slice(0, at)
  return {
    level: 'error',
    code: 'unrecordable_text',
    file,
    path: '/',
    line: before.split('\n').length,
    column: at - before.lastIndexOf('\n'),
    message: `the file holds ${held}, which nigel cannot store`,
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
