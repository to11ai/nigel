import { JsonPointer } from 'effect'
import type { Problem } from './problem.ts'

// The rules of form that the schema of a file does not say alone. They read
// the value of a file as YAML gave it, so they find their faults also when
// another part of the file does not fit.

type Map = { readonly [key: string]: unknown }

const stageNamePattern = /^[A-Za-z][A-Za-z0-9_]*$/u

// The problems of form in the value of `project.yaml`.
export function projectForms(file: string, value: unknown): Array<Problem> {
  const name = isMap(value) ? value.name : undefined
  const process = mapAt(value, 'process')
  return [
    ...(typeof name === 'string' && !fileNamePattern.test(name)
      ? [
          {
            level: 'error' as const,
            code: 'name_form',
            file,
            path: '/name',
            message: `the name of a project ${fileNameRule}`,
          },
        ]
      : []),
    ...stagesForms(file, mapAt(process, 'stages'), ['process', 'stages']),
  ]
}

function stagesForms(
  file: string,
  stages: Map | undefined,
  path: ReadonlyArray<string>,
): Array<Problem> {
  return Object.entries(stages ?? {}).flatMap(([name, stage]) => {
    const at = [...path, name]
    const loop = mapAt(stage, 'loop')
    return [
      ...stageName(file, name, at),
      // A stage of another kind is told that it takes no variables.
      ...(takesVariables(stage)
        ? [
            ...envValues(file, mapAt(stage, 'env'), [...at, 'env']),
            ...variablesTwice(file, stage, at),
          ]
        : []),
      ...stagesForms(file, mapAt(loop, 'stages'), [...at, 'loop', 'stages']),
    ]
  })
}

// A stage with `agent` or `run` takes `with` and `env` (stage.ts).
function takesVariables(stage: unknown): boolean {
  return (
    isMap(stage) &&
    (Object.hasOwn(stage, 'agent') || Object.hasOwn(stage, 'run'))
  )
}

function stageName(
  file: string,
  name: string,
  path: ReadonlyArray<string>,
): Array<Problem> {
  if (stageNamePattern.test(name)) return []
  return [
    {
      level: 'error',
      code: 'name_form',
      file,
      path: pointer(path),
      message:
        'the name of a stage is made of letters, digits and "_" and starts with a letter, because an expression reads its result as task.results.<stage>',
    },
  ]
}

// The problems of form in the value of an environment file.
export function environmentForms(file: string, value: unknown): Array<Problem> {
  return envValues(file, mapAt(value, 'env'), ['env'])
}

// A value of `env` is text. YAML reads `8080` and `true` without quotes as a
// number and as true or false, so the author is told to quote them.
function envValues(
  file: string,
  env: Map | undefined,
  path: ReadonlyArray<string>,
): Array<Problem> {
  return Object.entries(env ?? {}).flatMap(([name, value]) => {
    if (typeof value !== 'number' && typeof value !== 'boolean') return []
    const read = typeof value === 'number' ? 'a number' : 'true or false'
    return [
      {
        level: 'error' as const,
        code: 'schema',
        file,
        path: pointer([...path, name]),
        message: `a value of env is text, and YAML reads this one as ${read}`,
        hint: `Write it in quotes, such as ${name}: "${String(value)}".`,
      },
    ]
  })
}

// `with` and `env` both become variables of the run, so a name stands in one
// of them.
function variablesTwice(
  file: string,
  stage: unknown,
  path: ReadonlyArray<string>,
): Array<Problem> {
  const env = mapAt(stage, 'env') ?? {}
  return Object.keys(mapAt(stage, 'with') ?? {})
    .filter((name) => Object.hasOwn(env, name))
    .map((name) => ({
      level: 'error',
      code: 'variable_twice',
      file,
      path: pointer([...path, 'env', name]),
      message: `"${name}" is set in both with and env of this stage; a variable of a run is set once`,
      hint: `Keep "${name}" in with for an expression, or in env for text.`,
    }))
}

// The project and the files of a definition have names of this form.
const fileNamePattern = /^[a-z0-9][a-z0-9-]*$/u
const fileNameRule =
  'is made of lower-case letters, digits and "-", such as code-review'

// The problem of a name that comes from a file: an agent, an environment, a
// signal file, a schema or a skill. `file` is the file, or the folder of a
// skill.
export function fileNameForm(file: string, name: string): Array<Problem> {
  if (fileNamePattern.test(name)) return []
  const better = name.toLowerCase().replace(/[^a-z0-9-]+/gu, '-')
  const at = file.lastIndexOf(name)
  return [
    {
      level: 'error',
      code: 'name_form',
      file,
      path: '/',
      message: `a name that comes from a file, as "${name}" does, ${fileNameRule}`,
      ...(fileNamePattern.test(better)
        ? {
            hint: `Rename it to ${file.slice(0, at)}${better}${file.slice(at + name.length)}.`,
          }
        : {}),
    },
  ]
}

function mapAt(value: unknown, key: string): Map | undefined {
  if (!isMap(value)) return undefined
  const inner = value[key]
  return isMap(inner) ? inner : undefined
}

function isMap(value: unknown): value is Map {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// A JSON pointer. The spec writes the whole file as `/`.
function pointer(path: ReadonlyArray<string>): string {
  return `/${path.map(JsonPointer.escapeToken).join('/')}`
}
