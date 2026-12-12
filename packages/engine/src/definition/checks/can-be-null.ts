import { asOperand } from '../expression.ts'
import type { Problem } from '../problem.ts'
import { listed, quoted } from '../words.ts'
import { place, shapesBelow, writtenBelow } from './below.ts'
import type { CrossCheck } from './check.ts'
import type { ExpressionKey } from './expressions.ts'
import { type GraphStage, processGraph } from './graph.ts'
import { expressionNames, type NamedExpression } from './names.ts'
import { writtenSubject } from './subject.ts'

// A field that can be `null` is compared with `null` before it is used.
// Such a field is the one way to say "there is none" below a result. An
// expression or a subject that uses one in a way that fails on `null` is
// reported, so that no task stops on a value that is not there.
//
// What a value that can be `null` may do without a guard is a short list:
// `==` and `!=` compare it, and it stands on the left of `in`. Every other
// use needs the guard. Why a list of what is allowed: it lets `null`
// through no use that a list of what fails forgot.
//
// The guard is a comparison of the same value with `null`, with `==` or
// `!=`, anywhere in the same expression. Why anywhere: `&&` and `||` of
// the CEL library pass over a side that fails when the other side decides.
// `has()` is no guard here: it is true for a field that is `null`.

const file = 'project.yaml'
const code = 'field_can_be_null'

// The keys whose whole value is true or false, so that a hint can put a
// guard in front of the expression with `&&`.
const conditions: ReadonlyArray<ExpressionKey> = ['when', 'passes', 'stops']

// An example in a hint holds the expression only when it has at most this
// many characters. Why: a hint is read on a line or two of a terminal, and
// an expression can have 1,000 characters.
const exampleLength = 120

// A value that can be `null` and that an expression uses without a guard.
// One name of a message can stand for several of them: `steps[]` is the
// item at each written index, the items that each macro walks, and every
// item at an index that no comparison guards.
interface Unguarded {
  // How a message writes it: `details.kind`, or `steps[]` for an item.
  readonly name: string
  // How the author wrote it. Nothing when no read of the expression writes
  // it.
  readonly text: string | undefined
  // True when that text holds a variable of a macro or of `cel.bind`.
  readonly scoped: boolean
  // True when the expression holds `has()` of it.
  readonly asked: boolean
  // False for a value at or below an index that is not written as a whole
  // number, which no comparison is known to name as well.
  readonly placed: boolean
}

// The values that the expression compares with `null`, those of them that
// it compares with `!=`, and those that it asks about with `has()`.
function guardsOf({ reads }: NamedExpression) {
  const guards = new Set<string>()
  const there = new Set<string>()
  const asked = new Set<string>()
  for (const { stage, field, withNull, guarded, fallback } of reads) {
    if (stage === undefined) continue
    const at = place(stage, field)
    if (at === undefined) continue
    if (withNull !== undefined) guards.add(fallback ? `${at}\n${fallback}` : at)
    if (!fallback && withNull?.operator === '!=') there.add(at)
    if (guarded) asked.add(at)
  }
  return { guards, there, asked }
}

const unplaced =
  'No comparison guards a value at or below an index that is not written as a whole number. Walk the list with a macro, and compare the value with null inside it.'

// The way out, for every value that still needs a guard. A value that is
// written in a way which means the same in front of the expression gets its
// guard there, and when every value is such a one and the expression is
// short, the example holds the whole expression. A value that a variable
// of a macro or of `cel.bind` holds gets its guard where it is read, and a
// value that no comparison guards gets the way around it.
function hint(
  values: ReadonlyArray<Unguarded>,
  { key, expression }: NamedExpression,
): string {
  const placed = values.filter(({ placed }) => placed)
  const guardOf = (scoped: boolean) =>
    [
      ...new Set(
        placed.flatMap((value) =>
          value.text === undefined || value.scoped !== scoped
            ? []
            : [`${value.text} != null`],
        ),
      ),
    ].join(' && ')
  const inFront = guardOf(false)
  const whereRead = guardOf(true)
  // The values whose guard stands in front of the expression, those that
  // no read writes included, and those whose guard stands where they are
  // read.
  const first = placed.filter(({ scoped }) => !scoped)
  const later = placed.filter(({ scoped }) => scoped)
  // "it" for one field as the message names it, also at several places.
  const it = (of: ReadonlyArray<Unguarded>) =>
    new Set(of.map(({ name }) => name)).size === 1 ? 'it' : 'each'
  const whole = asOperand(expression)
  if (
    first.length === values.length &&
    first.every(({ text }) => text !== undefined) &&
    whole.length <= exampleLength
  ) {
    return conditions.includes(key)
      ? `Compare ${it(first)} with null first, such as ${inFront} && ${whole}.`
      : `Compare ${it(first)} with null first, such as ${inFront} ? ${whole} : "".`
  }
  const sentences: Array<string> = []
  if (first.length > 0) {
    sentences.push(
      inFront === ''
        ? `Compare ${it(first)} with null first.`
        : `Compare ${it(first)} with null first, such as ${inFront} && ...`,
    )
  }
  if (later.length > 0) {
    sentences.push(
      `Compare ${it(later)} with null first, where it is read, such as ${whereRead} && ...`,
    )
  }
  if (placed.length < values.length) sentences.push(unplaced)
  return sentences.join(' ')
}

export const canBeNull: CrossCheck = ({ read }) => {
  const graph = processGraph(read)
  const { expressions, resultOf } = expressionNames(read)
  const problems: Array<Problem> = []

  // What the `when` of each stage compares with `null` by `!=`, by the
  // path of the stage, for a subject, which holds no comparison. Why `!=`
  // only: the `when` says whether the approval asks at all, and one that
  // holds `== null` asks when there is nothing to approve.
  const whenGuards = new Map<string, ReadonlySet<string>>()

  for (const expression of expressions) {
    const { guards, there, asked } = guardsOf(expression)
    if (expression.key === 'when') {
      whenGuards.set(expression.stage.path, there)
    }
    // The values without a guard by the stage of their result, each once
    // by its place. Those that no comparison guards have no place, and
    // those of one name in a message are one value here.
    const unguarded = new Map<GraphStage, Map<string, Unguarded>>()
    const throughNull = new Set<GraphStage>()
    const unwrapped = new Set<GraphStage>()
    for (const each of expression.reads) {
      const { stage, field } = each
      if (stage === undefined) continue
      const result = resultOf(stage)
      if (result.status !== 'known') continue
      // The steps of the read that lead to the result.
      const above = each.steps.length - field.length
      for (const [index, shape] of shapesBelow(result.shape, field).entries()) {
        // A `filter` that drops the items that are `null` guards the items
        // that it keeps.
        if (shape.canBeNull !== true || field[index]?.notNull === true) {
          continue
        }
        // The value that the read ends with is used as the read is. Every
        // value above it has a field or an item read from it.
        const whole = index === field.length - 1
        if (field[index + 1]?.optional || field[index]?.optional === true)
          continue
        if (whole && (each.guarded || each.compared)) continue
        const steps = field.slice(0, index + 1)
        const at = place(stage, steps)
        if (at !== undefined && guards.has(at)) continue
        if (
          whole &&
          at !== undefined &&
          each.fallback &&
          guards.has(`${at}\n${each.fallback}`)
        )
          continue
        if (!whole) throughNull.add(stage)
        if (field[index]?.optional === 'unwrapped') unwrapped.add(stage)
        const values = unguarded.get(stage) ?? new Map<string, Unguarded>()
        unguarded.set(stage, values)
        const name = writtenBelow(steps)
        // A place starts with the path of its stage, so no place is the
        // key of a value without one.
        const key = at ?? `no place ${name}`
        // The first read that writes the value gives its text.
        if (values.get(key)?.text !== undefined) continue
        values.set(key, {
          name,
          text: each.written[above + index + 1],
          scoped: each.scoped,
          asked: at !== undefined && asked.has(at),
          placed: at !== undefined,
        })
      }
    }
    for (const [stage, found] of unguarded) {
      const values = [...found.values()]
      // A message names each value once as it writes it.
      const names = [...new Set(values.map(({ name }) => name))]
      const one = names.length === 1
      const has = values.some(({ asked }) => asked)
        ? '; has() is true for null, so it is no guard here'
        : ''
      const fallback = unwrapped.has(stage)
        ? '; orValue() replaces a missing value, not null'
        : ''
      const optional = throughNull.has(stage)
        ? ' Or read through it with .? and end with orValue().'
        : ''
      problems.push({
        level: 'error',
        code,
        file,
        path: expression.path,
        message: `the ${one ? 'field' : 'fields'} ${listed(
          names.map((name) => quoted(name)),
          'and',
        )} of the result of ${quoted(stage.name)} can be null, so this expression fails when ${one ? 'it' : 'one of them'} is${has}${fallback}`,
        hint: hint(values, expression) + optional,
      })
    }
  }

  // A subject is a read of its approval: the own `when` of the approval
  // guards it.
  for (const approval of graph.stages) {
    const subject = writtenSubject(approval)
    if (subject?.field === undefined) continue
    const stage = graph.stage(subject.name)
    if (stage === undefined) continue
    const result = resultOf(stage)
    if (result.status !== 'known') continue
    const steps = [{ kind: 'field', name: subject.field }] as const
    const [shape] = shapesBelow(result.shape, steps)
    if (shape?.canBeNull !== true) continue
    const at = place(stage, steps)
    if (at !== undefined && whenGuards.get(approval.path)?.has(at) === true) {
      continue
    }
    problems.push({
      level: 'error',
      code,
      file,
      path: subject.at,
      message: `the subject names the field ${quoted(subject.field)}, which can be null in the result of ${quoted(stage.name)}, so there may be nothing to approve`,
      hint: `Compare it with null in the "when" of the approval, such as when: task.results.${stage.name}.${subject.field} != null.`,
    })
  }
  return problems
}
