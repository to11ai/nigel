import {
  compileSchema,
  type DeclaredShape,
  inside,
  type SchemaFinding,
  shapeOf,
  type ValueShape,
} from '../declared-schema.ts'
import type { ReadDefinition, ResultPlace } from '../parse.ts'
import type { Problem } from '../problem.ts'
import { quoted } from '../words.ts'
import type { CrossCheck } from './check.ts'
import { everyStage } from './stages.ts'

// Each declared schema compiles and keeps its limits. A schema is checked
// once, at the place where the author wrote it: in place under the `result`
// of a stage, or in its file under `schemas/`, also a file that no stage
// names.

// The declared result of a stage, as the checks of names and types read it.
export type DeclaredResult =
  // The stage declares no schema: an action stage without `result`, a gate
  // or a loop. What the engine adds to a result, such as `ok`, is not here.
  | { readonly status: 'none' }
  // The schema compiles. `file` and `path` say where it was written; an
  // agent stage without `result` has neither and an object without fields.
  // `unknownParts` are the parts below which nothing is known, each at its
  // place, for `schema_part_unchecked`.
  | {
      readonly status: 'known'
      readonly file?: string
      readonly path?: string
      readonly shape: ValueShape
      readonly unknownParts: ReadonlyArray<UnknownPartAt>
    }
  // Nothing is known about the result, for `result_unchecked`: its `result`
  // was not read or does not compile, or the kind of its stage is not known.
  // `because` is the place of the error that stands in the way, with its
  // code when this check found it.
  | {
      readonly status: 'unknown'
      readonly because: ResultPlace & { readonly code?: string }
    }

export interface UnknownPartAt extends ResultPlace {
  readonly keyword: string
}

export interface DeclaredResults {
  // The declared result of the stage at `stage`, a JSON pointer in
  // project.yaml. Nothing for a place that holds no stage that was read.
  readonly ofStage: (stage: string) => DeclaredResult | undefined
}

interface Analysis extends DeclaredResults {
  readonly problems: ReadonlyArray<Problem>
}

// What a schema gave, once for each place where it was written.
interface Compiled {
  readonly findings: ReadonlyArray<SchemaFinding>
  // Nothing when it does not compile, or its root is no plain object.
  readonly declared: DeclaredShape | undefined
}

const analyses = new WeakMap<ReadDefinition, Analysis>()

// The declared result of each stage, made once for each read definition.
// The checks of names and types (#65) read it, and no check calls another.
export function declaredResults(read: ReadDefinition): DeclaredResults {
  return analysed(read)
}

export const schemas: CrossCheck = ({ read }) => analysed(read).problems

function analysed(read: ReadDefinition): Analysis {
  const known = analyses.get(read)
  if (known !== undefined) return known
  const problems: Array<Problem> = []

  // Compiles the schema written at a place, and reports what it found
  // there once.
  const compiled = new Map<string, Compiled>()
  const compile = (place: ResultPlace, schema: unknown): Compiled => {
    const key = JSON.stringify([place.file, place.path])
    const done = compiled.get(key)
    if (done !== undefined) return done
    const { schema: compiledSchema, findings } = compileSchema(schema)
    const root = rootFindings(schema)
    const all = [...findings, ...root]
    problems.push(...all.map((finding) => problemAt(place, finding)))
    const result: Compiled = {
      findings: all,
      declared:
        compiledSchema === undefined || root.length > 0
          ? undefined
          : shapeOf(schema),
    }
    compiled.set(key, result)
    return result
  }

  // Every file under `schemas/` that was read, also one that no stage names.
  for (const [name, schema] of Object.entries(read.schemas)) {
    if (schema !== undefined) {
      compile({ file: `schemas/${name}.yaml`, path: '/' }, schema)
    }
  }

  const results = new Map<string, DeclaredResult>()
  for (const { stage, path } of everyStage(read.project)) {
    results.set(path, declaredResult(read, stage, path, compile, problems))
  }

  const analysis: Analysis = {
    problems,
    ofStage: (stage) => results.get(stage),
  }
  analyses.set(read, analysis)
  return analysis
}

function declaredResult(
  read: ReadDefinition,
  stage: ReturnType<typeof everyStage>[number]['stage'],
  path: string,
  compile: (place: ResultPlace, schema: unknown) => Compiled,
  problems: Array<Problem>,
): DeclaredResult {
  const kind = stage.kind
  if (kind === undefined) {
    return { status: 'unknown', because: { file: 'project.yaml', path } }
  }
  if (kind !== 'agent' && kind !== 'run') return { status: 'none' }
  const place = read.resultFrom(path)
  if (read.notRead('project.yaml', `${path}/result`)) {
    return {
      status: 'unknown',
      because: place ?? { file: 'project.yaml', path: `${path}/result` },
    }
  }
  const schema = stage.result
  if (schema === undefined) return { status: 'none' }
  // An agent stage without `result`: an object without fields.
  if (place === undefined) {
    return { status: 'known', ...known(undefined, shapeOf(schema)) }
  }
  const { findings, declared } = compile(place, schema)
  // A schema in a file that an action stage names gets these once, as the
  // problems of one place are reported once.
  const engineSets = kind === 'run' ? engineFields(schema) : []
  problems.push(...engineSets.map((finding) => problemAt(place, finding)))
  const [fault] = [...findings, ...engineSets].filter(
    ({ code }) => code === 'result_schema',
  )
  if (fault !== undefined) {
    return {
      status: 'unknown',
      because: {
        code: fault.code,
        file: place.file,
        path: inside(place.path, fault.path),
      },
    }
  }
  if (declared === undefined) return { status: 'unknown', because: place }
  return { status: 'known', ...place, ...known(place, declared) }
}

function known(place: ResultPlace | undefined, declared: DeclaredShape) {
  return {
    shape: declared.shape,
    unknownParts: declared.unknownParts.map(({ path, keyword }) => ({
      file: place?.file ?? 'project.yaml',
      path: inside(place?.path ?? '/', path),
      keyword,
    })),
  }
}

// The root of a result is a plain object.
function rootFindings(schema: unknown): ReadonlyArray<SchemaFinding> {
  const type = (schema as { readonly type?: unknown }).type
  if (type === 'object') return []
  return [
    {
      level: 'error',
      code: 'result_schema',
      path: ['type'],
      message: 'the root of a result is a plain object, written type: object',
      hint: 'Write type: object, and put each value under properties.',
    },
  ]
}

// The fields of a result that the engine sets on the result of an action
// stage, which its schema therefore does not declare.
function engineFields(schema: unknown): ReadonlyArray<SchemaFinding> {
  const properties = (schema as { readonly properties?: unknown }).properties
  if (typeof properties !== 'object' || properties === null) return []
  return ['ok', 'exit_code']
    .filter((name) => Object.hasOwn(properties, name))
    .map((name) => ({
      level: 'error',
      code: 'result_schema',
      path: ['properties', name],
      message: `the result of an action stage does not declare ${quoted(name)}, because the engine sets it`,
      hint: `Leave ${quoted(name)} out; an expression reads it as result.${name}.`,
    }))
}

function problemAt(place: ResultPlace, finding: SchemaFinding): Problem {
  const { path, level, code, message, hint } = finding
  return {
    level,
    code,
    file: place.file,
    path: inside(place.path, path),
    message,
    ...(hint === undefined ? {} : { hint }),
  }
}
