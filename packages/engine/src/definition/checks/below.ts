import type { ValueShape } from '../declared-schema.ts'
import type { ReadStep } from '../expression.ts'
import type { GraphStage } from './graph.ts'

// The steps of a read below a result: which value each step names, how a
// message writes it, and whether two reads name the same one. The checks
// of the fields that a read finds on its way read it here, so that they
// agree on what a guard guards.

// One value below a result, by the steps that lead to it. An item of a
// list is one place only where it is known which item it is: the item at
// a written index, and the items that one macro walks. Nothing for a way
// through any other index, which names no item that another read is known
// to name as well.
export function place(
  stage: GraphStage,
  steps: ReadonlyArray<ReadStep>,
): string | undefined {
  let below = ''
  for (const step of steps) {
    if (step.kind === 'field') below += `.${JSON.stringify(step.name)}`
    else if (step.kind === 'each') below += `[each ${step.macro}]`
    else if (step.at !== undefined) below += `[${step.at}]`
    else return undefined
  }
  return `${stage.path}\n${below}`
}

// The shape of the value after each step of a read below a value of this
// shape: the fields of the objects and the items of the lists that the
// schema declares. It ends before the first step of which the shape says
// nothing, such as a field that it does not declare, a field of a list,
// and every step below a value of which nothing is known.
export function shapesBelow(
  shape: ValueShape,
  steps: ReadonlyArray<ReadStep>,
): ReadonlyArray<ValueShape> {
  const found: Array<ValueShape> = []
  let at = shape
  for (const step of steps) {
    const next =
      at.type === 'list'
        ? step.kind === 'field'
          ? undefined
          : at.items
        : at.type === 'object' && step.kind === 'field'
          ? at.fields.get(step.name)
          : undefined
    if (next === undefined) break
    found.push(next)
    at = next
  }
  return found
}

// The steps below a result as a message writes them: `details.kind` for a
// field of an object, and `steps[]` for an item of a list, whichever item
// it is.
export function writtenBelow(steps: ReadonlyArray<ReadStep>): string {
  let written = ''
  for (const step of steps) {
    if (step.kind !== 'field') written = `${written}[]`
    else written = written === '' ? step.name : `${written}.${step.name}`
  }
  return written
}

// The type of a value as a schema writes it, for an example in a hint.
// Nothing for a value of which nothing is known.
export function schemaType(shape: ValueShape): string | undefined {
  switch (shape.type) {
    case 'text':
      return 'string'
    case 'list':
      return 'array'
    case 'unknown':
      return shape.number === true ? 'number' : undefined
    default:
      return shape.type
  }
}
