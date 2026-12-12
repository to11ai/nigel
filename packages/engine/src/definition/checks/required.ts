import type { ValueShape } from '../declared-schema.ts'
import type { ReadStep } from '../expression.ts'
import type { Problem } from '../problem.ts'
import { listed, quoted } from '../words.ts'
import { place, schemaType } from './below.ts'
import type { CrossCheck } from './check.ts'
import { type GraphStage, processGraph } from './graph.ts'
import { expressionNames, type NamedExpression } from './names.ts'
import { writtenSubject } from './subject.ts'

// A field that is read is required. An expression or a subject that reads
// a field which its result may leave out is reported, so that no task
// stops on a field that is not there. Below a result there is then one
// kind of absence: a field that is there and holds no value.
//
// The guard of a read is `has()` of the same field anywhere in the same
// expression, as `has(task.results.<stage>)` is for a stage. `has()` asks
// about its last field only, so it reads every field above that one.

const file = 'project.yaml'
const code = 'field_not_required'

// The fields that the expression asks about with `has()`.
function guardsOf({ reads }: NamedExpression): ReadonlySet<string> {
  const guards = new Set<string>()
  for (const { guarded, stage, field } of reads) {
    if (!guarded || stage === undefined || field.length === 0) continue
    const at = place(stage, field)
    if (at !== undefined) guards.add(at)
  }
  return guards
}

// A field that a read finds on its way and that its result does not
// require: its place, how a message writes it, and its own name.
interface Optional {
  // Nothing when its way names no one item, so that no `has()` guards it.
  readonly at: string | undefined
  readonly written: string
  readonly name: string
  // What its schema says about it, for the example of the hint.
  readonly shape: ValueShape
}

// Every such field on the way of one read below a result of this shape.
// The last field of a read inside `has()` is asked about and not read.
function optionalOn(
  stage: GraphStage,
  shape: ValueShape,
  steps: ReadonlyArray<ReadStep>,
  guarded: boolean,
): ReadonlyArray<Optional> {
  const found: Array<Optional> = []
  let at = shape
  let written = ''
  for (const [index, step] of steps.entries()) {
    if (at.type === 'list') {
      // A field of a list is a fault of its type.
      if (step.kind === 'field') break
      written = `${written}[]`
      at = at.items
      continue
    }
    // Nothing is known below a key that is not written as a name, and
    // below every other value.
    if (at.type !== 'object' || step.kind !== 'field') break
    const field = at.fields.get(step.name)
    if (field === undefined) break
    written = written === '' ? step.name : `${written}.${step.name}`
    const asked = step.optional || (guarded && index === steps.length - 1)
    // A `filter` whose condition demands `has()` of the field kept only
    // the items that have it.
    const kept = steps[index - 1]?.has?.includes(step.name) === true
    if (at.optional?.has(step.name) === true && !asked && !kept) {
      found.push({
        at: place(stage, steps.slice(0, index + 1)),
        written,
        name: step.name,
        shape: field,
      })
    }
    at = field
  }
  return found
}

// The way out. It also says how a field that may have no value is
// written, with an example in the type of the first field that has one:
// below a result, "there is none" is a field that is there and is `null`.
const hint = (fields: ReadonlyArray<Optional>, stage: GraphStage) => {
  const [type] = fields.flatMap(({ shape }) => schemaType(shape) ?? [])
  const example = type === undefined ? '' : `, such as [${type}, "null"]`
  return `List ${fields.length === 1 ? quoted(fields[0]?.name) : 'each'} under "required" where the result of ${quoted(stage.name)} declares it. A field that may have no value is listed as well, and its type allows null${example}.`
}

export const required: CrossCheck = ({ read }) => {
  const graph = processGraph(read)
  const { expressions, resultOf } = expressionNames(read)
  const problems: Array<Problem> = []

  // The guards of the `when` of each stage, by the path of the stage, for
  // a subject, which cannot hold `has()`.
  const whenGuards = new Map<string, ReadonlySet<string>>()

  for (const expression of expressions) {
    const guards = guardsOf(expression)
    if (expression.key === 'when') {
      whenGuards.set(expression.stage.path, guards)
    }
    // The fields without a guard by the stage of their result, each once
    // as a message writes it.
    const unguarded = new Map<GraphStage, Map<string, Optional>>()
    for (const { stage, field, guarded } of expression.reads) {
      if (stage === undefined) continue
      const result = resultOf(stage)
      if (result.status !== 'known') continue
      for (const each of optionalOn(stage, result.shape, field, guarded)) {
        if (each.at !== undefined && guards.has(each.at)) continue
        const fields = unguarded.get(stage) ?? new Map<string, Optional>()
        if (!fields.has(each.written)) fields.set(each.written, each)
        unguarded.set(stage, fields)
      }
    }
    for (const [stage, written] of unguarded) {
      const fields = [...written.values()]
      const one = fields.length === 1
      problems.push({
        level: 'error',
        code,
        file,
        path: expression.path,
        message: `the result of ${quoted(stage.name)} does not require the ${one ? 'field' : 'fields'} ${listed(
          fields.map(({ written }) => quoted(written)),
          'and',
        )}, so ${one ? 'it' : 'they'} may not be there when this expression is read`,
        hint: hint(fields, stage),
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
    const steps: ReadonlyArray<ReadStep> = [
      { kind: 'field', name: subject.field },
    ]
    const fields = optionalOn(stage, result.shape, steps, false).filter(
      ({ at }) =>
        at === undefined || whenGuards.get(approval.path)?.has(at) !== true,
    )
    if (fields.length === 0) continue
    problems.push({
      level: 'error',
      code,
      file,
      path: subject.at,
      message: `the subject names the field ${quoted(subject.field)}, which the result of ${quoted(stage.name)} does not require, so there may be nothing to approve`,
      hint: hint(fields, stage),
    })
  }
  return problems
}
