import { Result } from 'effect'
import type { ValueShape } from '../declared-schema.ts'
import {
  type ExpressionRead,
  expressionReads,
  type ParsedExpression,
  type ReadJoin,
  type ReadStep,
} from '../expression.ts'
import { laterMilestone } from '../later.ts'
import type { ReadDefinition, ResultPlace } from '../parse.ts'
import { type Problem, withHint } from '../problem.ts'
import { didYouMean, listed, nearWords, quoted } from '../words.ts'
import { type CrossCheck, oncePerDefinition } from './check.ts'
import {
  type ExpressionKey,
  everyExpression,
  type ReadExpression,
} from './expressions.ts'
import { type GraphStage, processGraph } from './graph.ts'
import { declaredResults } from './schemas.ts'
import { writtenSubject } from './subject.ts'

// The names that expressions and subjects read are declared: a variable of
// the key, a stage, and a field of `result` or of `task.results.<stage>`.
// What each key reads, and what the result of each kind of stage holds, is
// made here once for each read definition. The checks of types, of reads
// that follow the graph and of who decides read it from
// `expressionNames(read)`, and no check calls another.

// The result of a stage as an expression reads it.
export type StageResult =
  // A loop has no result of its own.
  | { readonly status: 'loop' }
  // Nothing is known about it: its `result` was not read or does not
  // compile, or the kind of its stage is not known. `because` is the place
  // of the error, with its code when the check of schemas found it.
  | {
      readonly status: 'unknown'
      readonly because: ResultPlace & { readonly code?: string }
    }
  // What the engine sets for its kind, and what its schema declares.
  | { readonly status: 'known'; readonly shape: ValueShape }

// One value that an expression reads, with the stage whose result it is.
export interface NamedRead extends ExpressionRead {
  // The stage whose result it reads: `x` for `task.results.x...`, the
  // stage of the expression for `result...`. Nothing for every other read,
  // and for a name that no stage has.
  readonly stage: GraphStage | undefined
  // How it reads the result of `stage`: as `task.results.<stage>`, or as
  // `result`. Nothing when it reads no result.
  readonly through: 'task.results' | 'result' | undefined
  // The steps below that result: `[plan]` for `task.results.plan.plan`.
  readonly field: ReadonlyArray<ReadStep>
  // True when the read got an error of this check.
  readonly faulty: boolean
}

// One expression that parsed, with what its key reads.
export interface NamedExpression extends ReadExpression {
  readonly expression: ParsedExpression
  // The stage of the expression in the graph.
  readonly reader: GraphStage | undefined
  // The variables of its key, each with its shape: `task`, and `result`
  // for `passes`, `stops`, `url` and `document`.
  readonly variables: ReadonlyMap<string, ValueShape>
  readonly reads: ReadonlyArray<NamedRead>
  // Each form that joins the values of two or more sides.
  readonly joins: ReadonlyArray<ReadJoin>
  // True when no name of it got an error of this check.
  readonly named: boolean
}

export interface ExpressionNames {
  // Every expression of the process that parsed, in the order of
  // `everyExpression`. An expression that does not parse is left out: it
  // has its error `expression`.
  readonly expressions: ReadonlyArray<NamedExpression>
  // The result of a stage as an expression reads it.
  readonly resultOf: (stage: GraphStage) => StageResult
  // The shape of `task`: `labels`, `visits` of every stage and `results`
  // of every stage but a loop.
  readonly task: ValueShape
}

// The variables that each key reads. Why: `when` and a value of `with` are
// read before the stage runs, so no result of their own exists yet.
export const keyVariables: Readonly<
  Record<ExpressionKey, ReadonlyArray<'result' | 'task'>>
> = {
  when: ['task'],
  passes: ['result', 'task'],
  stops: ['result', 'task'],
  with: ['task'],
  url: ['result', 'task'],
  document: ['result', 'task'],
}

const file = 'project.yaml'

// The characters of a part of an expression that a message quotes.
const shownPart = 60

interface Analysis extends ExpressionNames {
  readonly problems: ReadonlyArray<Problem>
}

// What expressions read, made once for each read definition.
const analysed = oncePerDefinition(analyse)

export function expressionNames(read: ReadDefinition): ExpressionNames {
  return analysed(read)
}

export const names: CrossCheck = ({ read }) => analysed(read).problems

const unknown: ValueShape = { type: 'unknown' }
const text: ValueShape = { type: 'text' }
const integer: ValueShape = { type: 'integer' }
const boolean: ValueShape = { type: 'boolean' }
const object = (fields: ReadonlyArray<readonly [string, ValueShape]>) =>
  ({ type: 'object', fields: new Map(fields) }) as const

function analyse(read: ReadDefinition): Analysis {
  const graph = processGraph(read)
  const declared = declaredResults(read)
  const problems: Array<Problem> = []

  const results = new Map<GraphStage, StageResult>()
  const resultOf = (stage: GraphStage): StageResult => {
    const done = results.get(stage)
    if (done !== undefined) return done
    const result = stageResult(stage, declared.ofStage(stage.path))
    results.set(stage, result)
    return result
  }

  const byPath = new Map(graph.stages.map((stage) => [stage.path, stage]))
  const firstOf = new Map<string, GraphStage>()
  for (const stage of graph.stages) {
    if (!firstOf.has(stage.name)) firstOf.set(stage.name, stage)
  }
  const stageNames = [...firstOf.keys()]
  const resultNames = [...firstOf.values()]
    .filter(({ stage }) => stage.kind !== 'loop')
    .map(({ name }) => name)
  // The hints for a name, each made once: of a stage, of a stage with a
  // result, and of a field of each object.
  const nearStage = nearWords(stageNames)
  const nearResult = nearWords(resultNames)
  const nearFields = new WeakMap<
    ValueShape,
    (given: string) => string | undefined
  >()
  const nearField = (shape: ValueShape & { type: 'object' }, given: string) => {
    const near = nearFields.get(shape) ?? nearWords([...shape.fields.keys()])
    nearFields.set(shape, near)
    const hint = near(given)
    // A swap costs two edits, beyond the threshold for a short name such as url.
    if (hint || given.length < 3 || given.length > 4) return hint
    for (let i = 1; i < given.length; i++) {
      const swapped =
        given.slice(0, i - 1) + given[i] + given[i - 1] + given.slice(i + 1)
      if (shape.fields.has(swapped)) return `Did you mean ${quoted(swapped)}?`
    }
    return undefined
  }

  const task: ValueShape = object([
    ['labels', { type: 'list', items: text }],
    ['visits', object(stageNames.map((name) => [name, integer]))],
    [
      'results',
      object(
        [...firstOf.values()].flatMap((stage) => {
          const result = resultOf(stage)
          if (result.status === 'loop') return []
          return [
            [stage.name, result.status === 'known' ? result.shape : unknown],
          ] as const
        }),
      ),
    ],
  ])

  // A name that no stage that was read has, while a stage of that name may
  // stand in a part that was not read. Its error is the notice.
  const { mayStandUnread } = graph

  // The stages inside each loop that have a result, for the hint of
  // `loop_result`.
  const insideLoops = new Map<GraphStage, Array<string>>()
  for (const { name, loops, stage } of graph.stages) {
    if (stage.kind === 'loop') continue
    for (const loop of loops) {
      const inside = insideLoops.get(loop) ?? []
      inside.push(quoted(name))
      insideLoops.set(loop, inside)
    }
  }
  const loopResult = (loop: GraphStage, path: string): Problem => {
    const inside = insideLoops.get(loop) ?? []
    return withHint(
      {
        level: 'error',
        code: 'loop_result',
        file,
        path,
        message: `a loop has no result of its own, and ${quoted(loop.name)} is a loop`,
      },
      inside.length === 0
        ? undefined
        : `Read the result of a stage inside it: ${listed(inside, 'or')}.`,
    )
  }

  const resultUnchecked = (
    stage: GraphStage,
    because: ResultPlace & { readonly code?: string },
  ): Problem => {
    const why =
      because.code !== undefined
        ? `because of the error ${because.code} in ${because.file === file ? 'its "result"' : because.file}; run again when it is gone`
        : `${because.file === file && because.path === stage.path ? 'because the kind of the stage is not known' : because.file === file ? 'because its "result" was not read' : `because ${because.file} could not be read`}; run again when the error there is gone`
    return {
      level: 'unchecked',
      code: 'result_unchecked',
      file,
      path: stage.path,
      message: `the names and the types of the expressions that read the result of ${quoted(stage.name)} were not checked, ${why}`,
    }
  }

  // Each part of a declared result of which nothing is known.
  for (const stage of graph.stages) {
    const result = declared.ofStage(stage.path)
    if (result?.status !== 'known') continue
    for (const part of result.unknownParts) {
      problems.push({
        level: 'unchecked',
        code: 'schema_part_unchecked',
        file: part.file,
        path: part.path,
        message:
          {
            properties:
              'the names and the types below this object are not checked, because it declares no "properties"',
            items:
              'the names and the types below this list are not checked, because it declares no "items"',
            type: 'the names and the types below this part of the schema are not checked, because it declares no single "type"',
          }[part.keyword] ??
          `the names and the types below this part of the schema are not checked, because of the keyword ${quoted(part.keyword)}`,
      })
    }
  }

  // The steps of a read below a value of a known shape. A fault for the
  // first name that the shape does not declare.
  const below = (
    shape: ValueShape,
    steps: ReadonlyArray<ReadStep>,
    owner: string,
    written: string,
    path: string,
  ): Problem | undefined => {
    let at = shape
    let whose = owner
    let name = written
    for (const step of steps) {
      if (at.type === 'object') {
        if (step.kind === 'index') return undefined
        if (step.kind === 'each') {
          at = text
          continue
        }
        const field = at.fields.get(step.name)
        if (field === undefined && at.open === true) return undefined
        if (field === undefined) {
          return withHint(
            {
              level: 'error',
              code: 'unknown_name',
              file,
              path,
              message: `${whose} declares no field ${quoted(step.name)}`,
            },
            nearField(at, step.name),
          )
        }
        at = field
        name = `${name}.${step.name}`
        whose = quoted(name)
      } else if (at.type === 'list') {
        // A field of a list is a fault of its type.
        if (step.kind === 'field') return undefined
        whose = `an item of ${quoted(name)}`
        name = `${name}[]`
        at = at.items
      } else {
        // Nothing is known below, or a fault of a type.
        return undefined
      }
    }
    return undefined
  }

  // The problems of one read, and the stage whose result it reads.
  const check = (
    expression: ReadExpression,
    reader: GraphStage | undefined,
    { variable, steps }: ExpressionRead,
  ): {
    readonly problem: Problem | undefined
    readonly stage: GraphStage | undefined
    readonly field: ReadonlyArray<ReadStep>
  } => {
    const { key, path } = expression
    const own: ReadonlyArray<string> = keyVariables[key]
    const none = { problem: undefined, stage: undefined, field: [] }
    if (!own.includes(variable)) {
      return { ...none, problem: unknownVariable(key, variable, path) }
    }
    const fault = (message: string, hint: string | undefined) =>
      withHint(
        { level: 'error', code: 'unknown_name', file, path, message },
        hint,
      )
    // The result of a stage, and the steps below it.
    const ofResult = (
      stage: GraphStage,
      field: ReadonlyArray<ReadStep>,
      written: string,
    ) => {
      const result = resultOf(stage)
      if (result.status === 'loop') {
        return { problem: loopResult(stage, path), stage, field }
      }
      if (result.status === 'unknown') {
        problems.push(resultUnchecked(stage, result.because))
        return { problem: undefined, stage, field }
      }
      const owner = `the result of ${quoted(stage.name)}`
      return {
        problem: below(result.shape, field, owner, written, path),
        stage,
        field,
      }
    }
    if (variable === 'result') {
      if (reader === undefined) return none
      return ofResult(reader, steps, 'result')
    }
    const [first, second] = steps
    if (first?.kind !== 'field') return none
    switch (first.name) {
      case 'labels':
        return {
          ...none,
          problem: below(
            task.type === 'object'
              ? (task.fields.get('labels') ?? unknown)
              : unknown,
            steps.slice(1),
            '"task.labels"',
            'task.labels',
            path,
          ),
        }
      case 'inputs': {
        const { code, message } = laterMilestone('task.inputs', [
          '0.3',
          'the inputs of a task',
        ])
        return {
          ...none,
          problem: { level: 'error', code, file, path, message },
        }
      }
      case 'visits':
      case 'results': {
        if (second?.kind !== 'field') return none
        const name = `task.${first.name}.${second.name}`
        const stage = firstOf.get(second.name)
        if (stage === undefined) {
          if (mayStandUnread(second.name)) return none
          const near = first.name === 'visits' ? nearStage : nearResult
          return {
            ...none,
            problem: fault(
              `${quoted(name)} names no stage: no stage has the name ${quoted(second.name)}`,
              near(second.name),
            ),
          }
        }
        if (first.name === 'visits') return none
        return ofResult(stage, steps.slice(2), name)
      }
      default:
        return {
          ...none,
          problem: fault(
            `${quoted(`task.${first.name}`)} names nothing: task holds labels, visits and results`,
            didYouMean(first.name, ['labels', 'visits', 'results']),
          ),
        }
    }
  }

  const expressions: Array<NamedExpression> = []
  for (const expression of everyExpression(read)) {
    if (Result.isFailure(expression.parsed)) continue
    const parsed = expression.parsed.success
    const reader = byPath.get(expression.stage.path)
    const variables = new Map<string, ValueShape>()
    for (const variable of keyVariables[expression.key]) {
      if (variable === 'task') variables.set('task', task)
      else {
        const result = reader === undefined ? undefined : resultOf(reader)
        variables.set(
          'result',
          result?.status === 'known' ? result.shape : unknown,
        )
      }
    }
    const found = expressionReads(parsed)
    if (found.unchecked.length > 0) {
      // A long part is named by its start. Why: a part can hold most of
      // an expression of 2,000 characters.
      const places = found.unchecked.map(
        ({ at, text }) =>
          `${quoted(text.length > shownPart ? `${text.slice(0, shownPart)}…` : text)}, at character ${at + 1},`,
      )
      problems.push({
        level: 'unchecked',
        code: 'read_unchecked',
        file,
        path: expression.path,
        message: `the names, the fields and the types that this expression reads below ${listed(places, 'and')} were not checked, because nigel does not follow the value that ${places.length === 1 ? 'it gives' : 'they give'}`,
      })
    }
    const reads = found.reads.map((each): NamedRead => {
      const { problem, stage, field } = check(expression, reader, each)
      if (problem !== undefined) problems.push(problem)
      const through =
        stage === undefined
          ? undefined
          : each.variable === 'result'
            ? 'result'
            : 'task.results'
      return { ...each, stage, through, field, faulty: problem !== undefined }
    })
    expressions.push({
      ...expression,
      expression: parsed,
      reader,
      variables,
      reads,
      joins: found.joins,
      named: reads.every(({ faulty }) => !faulty),
    })
  }

  // A subject names a stage of the process, and a field that the result of
  // that stage declares.
  for (const approval of graph.stages) {
    const subject = writtenSubject(approval)
    if (subject === undefined) continue
    const { at } = subject
    const named = firstOf.get(subject.name)
    const fault = (message: string, hint: string | undefined) =>
      withHint(
        { level: 'error', code: 'unknown_subject', file, path: at, message },
        hint,
      )
    if (named === undefined) {
      if (!mayStandUnread(subject.name)) {
        problems.push(
          fault(
            `the subject names the stage ${quoted(subject.name)}, and no stage has this name`,
            nearResult(subject.name),
          ),
        )
      }
      continue
    }
    const result = resultOf(named)
    if (result.status === 'loop') {
      problems.push(loopResult(named, at))
    } else if (result.status === 'unknown') {
      problems.push(resultUnchecked(named, result.because))
    } else if (
      typeof subject.field === 'string' &&
      result.shape.type === 'object' &&
      result.shape.open !== true &&
      !result.shape.fields.has(subject.field)
    ) {
      problems.push(
        fault(
          `the subject names the field ${quoted(subject.field)}, and the result of ${quoted(named.name)} declares no field of this name`,
          nearField(result.shape, subject.field),
        ),
      )
    }
  }

  return { problems, expressions, resultOf, task }
}

// The result of a stage as an expression reads it: what the engine sets
// for its kind, and what its schema declares.
function stageResult(
  stage: GraphStage,
  declared: ReturnType<ReturnType<typeof declaredResults>['ofStage']>,
): StageResult {
  const kind = stage.stage.kind
  if (kind === 'loop') return { status: 'loop' }
  if (declared === undefined) {
    return { status: 'unknown', because: { file, path: stage.path } }
  }
  if (declared.status === 'unknown') return declared
  const shape = declared.status === 'known' ? declared.shape : undefined
  switch (kind) {
    case 'approval':
      return {
        status: 'known',
        shape: object([
          ['approved', boolean],
          ['rejected', boolean],
        ]),
      }
    case 'signal':
      return { status: 'known', shape: object([['payload', unknown]]) }
    case 'run': {
      const engine = [
        ['ok', boolean],
        ['exit_code', integer],
      ] as const
      if (shape === undefined) return { status: 'known', shape: object(engine) }
      // A result that allows other fields keeps what the engine sets.
      if (shape.type !== 'object') {
        return { status: 'known', shape: { ...object(engine), open: true } }
      }
      // What the engine sets is always there, and what the schema declares
      // keeps the fields that it does not require.
      const fields = object([...engine, ...shape.fields])
      return {
        status: 'known',
        shape:
          shape.optional === undefined
            ? fields
            : { ...fields, optional: shape.optional },
      }
    }
    default:
      return { status: 'known', shape: shape ?? object([]) }
  }
}

// The words for each key in a message.
const keyWords: Readonly<Record<ExpressionKey, string>> = {
  when: 'when',
  passes: 'passes',
  stops: 'stops',
  with: 'a value of with',
  url: 'the url of an artifact',
  document: 'the document of an artifact',
}

// Why each key that does not read `result` does not.
const before: Readonly<Partial<Record<ExpressionKey, string>>> = {
  when: 'it is read before the stage runs',
  with: 'it is read before the run starts',
}

function unknownVariable(
  key: ExpressionKey,
  variable: string,
  path: string,
): Problem {
  const own = keyVariables[key]
  const reads = `${keyWords[key]} reads ${listed([...own], 'and')}`
  const problem = {
    level: 'error',
    code: 'unknown_name',
    file,
    path,
  } as const
  if (variable === 'result') {
    return {
      ...problem,
      message: `${reads} and not "result": ${before[key] ?? ''}`,
      hint: 'Read the result of an earlier stage as task.results.<stage>.',
    }
  }
  return withHint(
    {
      ...problem,
      message: `${quoted(variable)} is not a variable: ${reads}`,
    },
    variable === 'gates'
      ? 'A gate has a result like every stage: read it as task.results.<gate>.'
      : didYouMean(variable, own),
  )
}
