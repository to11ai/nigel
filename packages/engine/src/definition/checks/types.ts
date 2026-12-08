import { Result } from 'effect'
import type { ValueShape } from '../declared-schema.ts'
import {
  checkTypes,
  type ExpressionType,
  type NullComparison,
  type ReadStep,
} from '../expression.ts'
import type { Problem } from '../problem.ts'
import { listed, quoted } from '../words.ts'
import { schemaType, shapesBelow, writtenBelow } from './below.ts'
import type { CrossCheck } from './check.ts'
import type { ExpressionKey } from './expressions.ts'
import { expressionNames, type NamedRead } from './names.ts'
import { declaredResults } from './schemas.ts'

// An expression fits the types that the schemas declare, and the type of the
// whole expression fits its key. Where nothing is known about a value,
// nothing is objected. A name that got an error of the check of names is
// checked as a value of which nothing is known, so no problem only follows
// from that one, and every other type of the expression is still checked.
//
// A comparison with `null` fits every value that can be `null`. One of a
// value that can never be `null` always gives the same answer, so it is a
// problem of its own, whatever the type of the value is.

// What the whole of each key is, as the type that the checker gives and in
// words for a message.
const wanted: Readonly<
  Record<ExpressionKey, readonly [ExpressionType['kind'], string]>
> = {
  when: ['boolean', 'when is true or false'],
  passes: ['boolean', 'passes is true or false'],
  stops: ['boolean', 'stops is true or false'],
  with: ['text', 'a value of with is text'],
  url: ['text', 'the url of an artifact is text'],
  document: ['text', 'the document of an artifact is text'],
}

// The kinds that `string(...)` writes as a text.
const writable: ReadonlyArray<ExpressionType['kind']> = [
  'integer',
  'fraction',
  'boolean',
]

export const types: CrossCheck = ({ read }) => {
  const problems: Array<Problem> = []
  const declared = declaredResults(read)
  for (const { key, path, expression, variables, reads } of expressionNames(
    read,
  ).expressions) {
    const problem = {
      level: 'error',
      code: 'type_mismatch',
      file: 'project.yaml',
      path,
    } as const
    // The reads that the expression compares with `null`, and those of
    // them that can never be `null`, each once by its name in a message.
    const nulls: Array<NullComparison> = []
    const neverNull = new Map<string, string | undefined>()
    for (const each of reads) {
      const { variable, steps, withNull } = each
      if (withNull === undefined) continue
      nulls.push({ variable, steps, nullAt: withNull.at })
      const root = variables.get(variable)
      if (root === undefined) continue
      const below = shapesBelow(root, steps)
      // Nothing is objected where the shape does not say what is read.
      if (below.length < steps.length) continue
      const shape = below.at(-1) ?? root
      if (shape.canBeNull === true) continue
      if (shape.type === 'unknown' && shape.number !== true) continue
      const written = quoted(each.written.at(-1) ?? variable)
      // A key of a map that a macro walks is text, whatever the map
      // declares, and no schema gives it a type.
      if (
        steps.at(-1)?.kind === 'each' &&
        (below.at(-2) ?? root).type === 'object'
      ) {
        neverNull.set(`the key ${written}`, undefined)
        continue
      }
      // A field that a schema declares can be given a type with `"null"`.
      const result =
        each.stage === undefined ? undefined : declared.ofStage(each.stage.path)
      const [first] = each.field
      const ofSchema =
        result?.status === 'known' &&
        result.shape.type === 'object' &&
        first?.kind === 'field' &&
        result.shape.fields.has(first.name)
      neverNull.set(
        ofSchema ? fieldOf(each) : written,
        ofSchema ? schemaType(shape) : undefined,
      )
    }
    if (neverNull.size > 0) {
      const one = neverNull.size === 1
      const [example] = [...neverNull.values()].filter(
        (type) => type !== undefined,
      )
      problems.push({
        ...problem,
        message: `${listed([...neverNull.keys()], 'and')} can never be null, so ${one ? 'this comparison always gives' : 'these comparisons always give'} the same answer`,
        hint:
          example === undefined
            ? `Drop the ${one ? 'comparison' : 'comparisons'}.`
            : one
              ? `Allow null in its type, such as [${example}, "null"], or drop the comparison.`
              : `Allow null in the type of each that may hold no value, such as [${example}, "null"], or drop its comparison.`,
      })
    }
    const checked = checkTypes(expression, readParts(variables, reads), nulls)
    if (Result.isFailure(checked)) {
      problems.push({ ...problem, message: checked.failure })
      continue
    }
    const whole = checked.success
    const [kind, words] = wanted[key]
    if (whole.kind === 'unknown' || whole.kind === kind) continue
    const message = `${words}, and this one is ${whole.words}`
    problems.push(
      key === 'with' && writable.includes(whole.kind)
        ? {
            ...problem,
            message,
            hint: 'A value of with becomes a variable of the run, which is text: write string(...) around a whole number or around true or false, such as string(task.visits.plan).',
          }
        : { ...problem, message },
    )
  }
  return problems
}

// A field of a result, as a message names it.
function fieldOf({ stage, field }: NamedRead): string {
  return `the field ${quoted(writtenBelow(field))} of the result of ${quoted(stage?.name ?? '')}`
}

const unknown: ValueShape = { type: 'unknown' }
// An object of which no field is known: a map of values not known.
const anyMap: ValueShape = { type: 'object', fields: new Map(), open: true }

// The parts of the variables that the reads of an expression name, and no
// others. A name that they do not declare, also a variable, is a value of
// which nothing is known: the check of names reports it. Why only the parts
// that are read: `task` holds a result for every stage, and declaring all
// of them for every expression takes time that grows with the square of
// the stages.
function readParts(
  variables: ReadonlyMap<string, ValueShape>,
  reads: ReadonlyArray<Chain & { readonly variable: string }>,
): ReadonlyMap<string, ValueShape> {
  const chains = new Map<string, Array<Chain>>()
  for (const { variable, steps, guarded } of reads) {
    const list = chains.get(variable) ?? []
    list.push({ steps, guarded })
    chains.set(variable, list)
  }
  const parts = new Map<string, ValueShape>()
  // A variable of the key that no read names: nothing is known about it,
  // which costs nothing to declare.
  for (const variable of variables.keys()) parts.set(variable, unknown)
  for (const [variable, list] of chains) {
    const shape = variables.get(variable)
    parts.set(variable, shape === undefined ? unknown : partOf(shape, list))
  }
  return parts
}

// The steps of a read below a value, and whether it stands in `has()`,
// which asks only whether its last field is there.
interface Chain {
  readonly steps: ReadonlyArray<ReadStep>
  readonly guarded: boolean
}

// The part of a shape that these steps below it name. An object that reads
// take only whole, or that a read walks by an index or a macro, is declared
// as a map whose values are not known. Why: the library gives an object
// with fields no macro, and declaring every field of `task.results` for
// every expression that reads it whole takes time that grows with the
// square of the stages. Every other object keeps the fields that are read,
// also one that another read of the expression takes whole.
function partOf(shape: ValueShape, chains: ReadonlyArray<Chain>): ValueShape {
  // `has()` of this value needs no more of it than its place.
  const whole = chains.some(
    ({ steps, guarded }) => steps.length === 0 && !guarded,
  )
  const deeper = chains.filter(({ steps }) => steps.length > 0)
  if (whole && shape.type === 'object' && deeper.length === 0) return anyMap
  if (shape.type === 'list') {
    // A list read whole, such as the list that a macro walks, still gives
    // its items the reads below it.
    if (deeper.length === 0) return shape
    if (deeper.some(({ steps: [step] }) => step?.kind === 'field')) return shape
    return { ...shape, items: partOf(shape.items, deeper.map(rest)) }
  }
  if (shape.type !== 'object') return shape
  const named = new Map<string, Array<Chain>>()
  for (const chain of deeper) {
    const [step] = chain.steps
    if (step?.kind !== 'field') return anyMap
    const list = named.get(step.name) ?? []
    list.push(rest(chain))
    named.set(step.name, list)
  }
  const fields = new Map<string, ValueShape>()
  for (const [name, list] of named) {
    const field = shape.fields.get(name)
    fields.set(name, field === undefined ? unknown : partOf(field, list))
  }
  return { type: 'object', fields }
}

function rest(chain: Chain): Chain {
  return { ...chain, steps: chain.steps.slice(1) }
}
