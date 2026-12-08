// The conditions of a stage, `when`, `passes` and `stops`, and their record
// (see Conditions and their record in the spec of #5 and What the record of
// a condition holds in docs/design/tasks-and-process.md).

import { Effect, Result } from 'effect'
import type { GraphStage, ProcessGraph } from '../definition/checks/graph.ts'
import {
  type ExpressionRead,
  type ExpressionVariables,
  evaluateCondition,
  parseExpression,
  readsOf,
} from '../definition/expression.ts'
import type { PayloadOf } from '../store/event-types.ts'
import { isObject } from '../store/structure.ts'
import type { TaskContext } from '../store/with-task.ts'
import { engine } from './enter.ts'
import type { ProcessState } from './state.ts'

export type ConditionKey = 'when' | 'passes' | 'stops'

/** What a condition records of one value that it read. */
export type RecordedRead = PayloadOf<'condition.evaluated'>['reads'][number]

/** A condition after its evaluation, as its event holds it. */
export type Evaluated = PayloadOf<'condition.evaluated'>

/** The variables of the expressions of a task. */
export function variablesOf(
  graph: ProcessGraph,
  labels: ReadonlyArray<string>,
  state: ProcessState,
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
): Effect.Effect<Evaluated> =>
  Effect.map(
    Effect.result(evaluateCondition(expression, variables)),
    (done) => {
      const parsed = parseExpression(expression)
      const reads = Result.isSuccess(parsed)
        ? recordedReads(graph, stage, readsOf(parsed.success), variables)
        : []
      const base = { stage: stage.name, key, expression, reads }
      return Result.isSuccess(done)
        ? { ...base, value: done.success }
        : { ...base, fault: done.failure.message }
    },
  )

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
) {
  const declared: Readonly<Record<string, unknown>> = stage.stage
  const expression = Object.hasOwn(declared, key) ? declared[key] : undefined
  if (typeof expression !== 'string') return undefined
  const evaluated = yield* evaluateKey(graph, stage, key, expression, variables)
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
    if (!recorded.has(name)) {
      recorded.set(
        name,
        // Only a value of the enum is content of nobody: a result that no
        // check held to its schema can hold any other at that place.
        recordOf(
          name,
          value,
          enumOf(graph, stage, read.variable, path).includes(value),
        ),
      )
    }
  }
  return [...recorded.values()]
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
