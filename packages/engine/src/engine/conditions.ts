// The conditions of a stage, `when`, `passes` and `stops`, and their record
// (see The process in docs/design/tasks-and-process.md).

import { Effect, Result } from 'effect'
import type { GraphStage, ProcessGraph } from '../definition/checks/graph.ts'
import {
  type ExpressionRead,
  type ExpressionVariables,
  evaluateCondition,
  evaluateText,
  parseExpression,
  reachOf,
  readsOf,
} from '../definition/expression.ts'
import type { Variable } from '../definition/run-spec.ts'
import { listed, quoted } from '../definition/words.ts'
import type { PayloadOf } from '../store/event-types.ts'
import { isObject } from '../store/structure.ts'
import type { TaskContext } from '../store/with-task.ts'
import { engine } from './enter.ts'
import type { ProcessState } from './state.ts'
import { readTrust, type TextTrust } from './trust.ts'

export type ConditionKey = 'when' | 'passes' | 'stops'

/** What a condition records of one value that it read. */
export type RecordedRead = PayloadOf<'condition.evaluated'>['reads'][number]

/** A condition after its evaluation, as its event holds it. */
export type Evaluated = PayloadOf<'condition.evaluated'>

/** The variables of the expressions of a task. */
export function variablesOf(
  graph: ProcessGraph,
  labels: ReadonlyArray<string>,
  state: Pick<ProcessState, 'visits' | 'results'>,
  result?: unknown,
): ExpressionVariables {
  // `visits` has a whole number for every stage of the process.
  const visits = Object.fromEntries(
    graph.stages.map(({ name }) => [
      name,
      Object.hasOwn(state.visits, name) ? (state.visits[name] ?? 0) : 0,
    ]),
  )
  return {
    task: { labels, visits, results: state.results },
    ...(result === undefined ? {} : { result }),
  }
}

/**
 * Evaluates a condition of a stage and gives the payload of its event: the
 * value, or the message of the fault in its place, and what it read.
 */
export const evaluateKey = (
  graph: ProcessGraph,
  stage: GraphStage,
  key: ConditionKey,
  expression: string,
  variables: ExpressionVariables,
  removed: ReadonlyArray<string>,
): Effect.Effect<Evaluated> => {
  const parsed = parseExpression(expression)
  const reads = Result.isSuccess(parsed)
    ? recordedReads(graph, stage, readsOf(parsed.success), variables)
    : []
  const base = { stage: stage.name, key, expression, reads }
  const gone = removedRead(expression, removed)
  if (gone !== undefined) return Effect.succeed({ ...base, fault: gone })
  return Effect.map(
    Effect.result(evaluateCondition(expression, variables)),
    (done) =>
      Result.isSuccess(done)
        ? { ...base, value: done.success }
        : { ...base, fault: done.failure.message },
  )
}

/**
 * Works out a value of `with` of a stage as a text, with the trust level of
 * what it read. A value that cannot be worked out gives the payload of its
 * `condition.evaluated` instead, with the key `with`, the variable and the
 * fault.
 */
export const evaluateVariable = (
  graph: ProcessGraph,
  stage: GraphStage,
  variable: string,
  expression: string,
  variables: ExpressionVariables,
  removed: ReadonlyArray<string>,
  texts: TextTrust,
): Effect.Effect<Result.Result<Variable, Evaluated>> => {
  const parsed = parseExpression(expression)
  const reads = Result.isSuccess(parsed) ? readsOf(parsed.success) : []
  const fault = (message: string) =>
    Result.fail({
      stage: stage.name,
      key: 'with' as const,
      variable,
      expression,
      reads: recordedReads(graph, stage, reads, variables),
      fault: message,
    })
  const gone = removedRead(expression, removed)
  if (gone !== undefined) return Effect.succeed(fault(gone))
  return Effect.map(
    Effect.result(evaluateText(expression, variables)),
    (done) =>
      Result.isSuccess(done)
        ? Result.succeed({
            name: variable,
            value: done.success,
            trust: readTrust(reads, texts),
          })
        : fault(done.failure.message),
  )
}

/**
 * The fault of an expression that reads a result that a removal emptied and
 * no move has decided yet, or nothing. `removed` names their stages. A read
 * whose stage only the evaluation knows, such as `task.results[name]`, reads
 * every one of them. Why before the evaluation: `has(task.results.plan)`
 * would give false and send the task another way, and nobody would see why.
 */
export function removedRead(
  expression: string,
  removed: ReadonlyArray<string>,
): string | undefined {
  if (removed.length === 0) return undefined
  const parsed = parseExpression(expression)
  if (Result.isFailure(parsed)) return undefined
  const read = new Set<string>()
  for (const each of readsOf(parsed.success)) {
    const results = reachOf(each)?.results ?? 'none'
    const named =
      results === 'none'
        ? []
        : results === 'all'
          ? removed
          : removed.filter((stage) => stage === results.stage)
    for (const stage of named) read.add(stage)
  }
  const stages = removed.filter((stage) => read.has(stage)).map(quoted)
  if (stages.length === 0) return undefined
  return stages.length === 1
    ? `the result of the stage ${stages[0]} was removed; a move of the task decides how it goes on`
    : `the results of the stages ${listed(stages, 'and')} were removed; a move of the task decides how it goes on`
}

/**
 * Evaluates the condition of a key of a stage and appends its
 * `condition.evaluated`. Nothing for a stage without the key.
 */
export const judge = Effect.fnUntraced(function* (
  context: TaskContext,
  graph: ProcessGraph,
  stage: GraphStage,
  key: ConditionKey,
  variables: ExpressionVariables,
  removed: ReadonlyArray<string>,
) {
  const declared: Readonly<Record<string, unknown>> = stage.stage
  const expression = Object.hasOwn(declared, key) ? declared[key] : undefined
  if (typeof expression !== 'string') return undefined
  const evaluated = yield* evaluateKey(
    graph,
    stage,
    key,
    expression,
    variables,
    removed,
  )
  yield* context.append({
    type: 'condition.evaluated',
    payload: evaluated,
    actor: engine,
  })
  return evaluated
})

// What a condition records of each value that it read, once for each name.
function recordedReads(
  graph: ProcessGraph,
  stage: GraphStage,
  reads: ReadonlyArray<ExpressionRead>,
  variables: ExpressionVariables,
): Array<RecordedRead> {
  const recorded = new Map<string, RecordedRead>()
  for (const { name, value, path, variable } of valuesRead(reads, variables)) {
    if (!recorded.has(name)) {
      // Only a value of the enum is content of nobody: a result that no
      // check held to its schema can hold any other at that place.
      recorded.set(
        name,
        recordOf(
          name,
          value,
          enumOf(graph, stage, variable, path).includes(value),
        ),
      )
    }
  }
  return [...recorded.values()]
}

export function* valuesRead(
  reads: ReadonlyArray<ExpressionRead>,
  variables: ExpressionVariables,
) {
  for (const read of reads) {
    if (read.scoped) continue
    let value: unknown =
      read.variable === 'task'
        ? variables.task
        : read.variable === 'result'
          ? variables.result
          : undefined
    let name = read.variable
    const path: Array<string> = []
    for (const step of read.steps) {
      // A read through an item of a list, or at an index that only the
      // evaluation knows, is recorded by the list that it walks.
      if (
        step.kind === 'each' ||
        (step.kind === 'index' && step.at === undefined)
      ) {
        break
      }
      const member = step.kind === 'field' ? step.name : (step.at as string)
      value =
        Array.isArray(value) && step.kind === 'index'
          ? value[Number(member)]
          : isObject(value) && Object.hasOwn(value, member)
            ? value[member]
            : undefined
      name += step.kind === 'field' ? `.${member}` : `[${member}]`
      path.push(step.kind === 'field' ? member : '[]')
      if (value === undefined) break
    }
    yield { name, value, path, variable: read.variable }
  }
}

// What is recorded of one value: true or false, null, a count of
// `task.visits`, and a value of an `enum` as they are, and every other value
// by its kind and its size. Why no copy: a result is content that an owner
// can remove, and a copy in another event would stay.
function recordOf(read: string, value: unknown, isEnum: boolean): RecordedRead {
  if (value === undefined) return { read, kind: 'missing' }
  if (value === null || typeof value === 'boolean') return { read, value }
  if (typeof value === 'number') {
    if (isEnum || /^task\.visits\.[^.[]+$/u.test(read)) return { read, value }
    return { read, kind: Number.isInteger(value) ? 'integer' : 'number' }
  }
  if (typeof value === 'string') {
    return isEnum
      ? { read, value }
      : { read, kind: 'text', size: [...value].length }
  }
  if (Array.isArray(value)) return { read, kind: 'list', size: value.length }
  return {
    read,
    kind: 'map',
    size: isObject(value) ? Object.keys(value).length : 0,
  }
}

// The values of the `enum` that the declared schema of the result that a
// read names declares at its place, found through `properties` by the names
// of the read, or none. A read through an item of a list has none:
// `prefixItems` can give an index another schema than `items`, so the item
// is recorded by its kind.
function enumOf(
  graph: ProcessGraph,
  stage: GraphStage,
  variable: string,
  path: ReadonlyArray<string>,
): ReadonlyArray<unknown> {
  let owner: GraphStage | undefined = stage
  let rest = path
  if (variable === 'task') {
    if (path[0] !== 'results' || path[1] === undefined) return []
    owner = graph.stage(path[1])
    rest = path.slice(2)
  } else if (variable !== 'result') {
    return []
  }
  const declared = owner?.stage
  let schema: unknown =
    declared !== undefined && 'result' in declared ? declared.result : undefined
  for (const step of rest) {
    if (!isObject(schema) || step === '[]') return []
    schema =
      isObject(schema.properties) && Object.hasOwn(schema.properties, step)
        ? schema.properties[step]
        : undefined
  }
  return isObject(schema) && Array.isArray(schema.enum) ? schema.enum : []
}
