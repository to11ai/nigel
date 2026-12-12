import { Result } from 'effect'
import type { ValueShape } from '../declared-schema.ts'
import {
  checkTypes,
  type ExpressionType,
  type NullComparison,
  type ReadJoin,
  type ReadStep,
  type SideRoot,
  shapeAfter,
  stepsKey,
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
// problem of its own, whatever the type of the value is. A comparison of a
// value that a join passes on, such as an item of `a + b`, can be `null`
// when one side can.
//
// The sides of a join, `+`, `? :` or a list or a map written in the
// expression, have the one type that they agree on. A field of the same
// type on each side keeps it, and a read of a field whose types differ is
// a problem that names both. Why not once for each side: a check for each
// side doubles with each join of an expression.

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
  for (const {
    key,
    path,
    expression,
    variables,
    reads,
    joins,
  } of expressionNames(read).expressions) {
    const problem = {
      level: 'error',
      code: 'type_mismatch',
      file: 'project.yaml',
      path,
    } as const
    // The reads that the expression compares with `null`, and those of
    // them that can never be `null`, each once by its name in a message.
    const nulls: Array<NullComparison> = []
    // Each comparison by the place of its `null`: the reads of each value
    // that it compares, or nothing when one of them may be `null`.
    const comparisons = new Map<
      number,
      Array<readonly [string, string | undefined]> | undefined
    >()
    for (const each of reads) {
      const { variable, steps, withNull } = each
      if (withNull === undefined) continue
      nulls.push({
        variable,
        variableAt: each.variableAt,
        local: each.sides.at(-1)?.local,
        steps,
        nullAt: withNull.at,
      })
      if (!comparisons.has(withNull.at)) comparisons.set(withNull.at, [])
      const found = comparisons.get(withNull.at)
      if (found === undefined) continue
      const mayBeNull = () => comparisons.set(withNull.at, undefined)
      const root = variables.get(variable)
      if (root === undefined || withNull.unknownFallback) {
        mayBeNull()
        continue
      }
      const below = shapesBelow(root, steps)
      const shape = below.at(-1) ?? root
      // Nothing is objected where the shape does not say what is read.
      if (
        below.length < steps.length ||
        (shape.canBeNull === true && steps.at(-1)?.notNull !== true) ||
        (shape.type === 'unknown' && shape.number !== true)
      ) {
        mayBeNull()
        continue
      }
      const written = quoted(each.written.at(-1) ?? variable)
      // An item that a `filter` kept only when it is not `null`: its type
      // allows `null`, and the `filter` is what to change.
      if (steps.at(-1)?.notNull === true) {
        found.push([written, undefined])
        continue
      }
      // A key of a map that a macro walks is text, whatever the map
      // declares, and no schema gives it a type.
      if (
        steps.at(-1)?.kind === 'each' &&
        (below.at(-2) ?? root).type === 'object'
      ) {
        found.push([`the key ${written}`, undefined])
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
      found.push([
        ofSchema ? fieldOf(each) : written,
        ofSchema ? schemaType(shape) : undefined,
      ])
    }
    const neverNull = new Map<string, string | undefined>()
    for (const found of comparisons.values()) {
      for (const [name, type] of found ?? []) {
        if (!neverNull.has(name)) neverNull.set(name, type)
      }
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
    for (const message of joinFaults(variables, reads, joins)) {
      problems.push({ ...problem, message })
    }
    const parts = readParts(variables, reads)
    const checked = checkTypes(
      expression,
      parts,
      nulls,
      sideRoots(variables, parts, joins),
    )
    if (Result.isFailure(checked)) {
      problems.push({ ...problem, message: checked.failure })
      continue
    }
    const whole = checked.success
    const [kind, words] = wanted[key]
    if (whole.kind === 'unknown' || whole.kind === kind) continue
    const message = `${words}, and this one is ${whole.words}`
    if (whole.kind === 'optional') {
      problems.push({
        ...problem,
        message,
        hint: 'End the read with orValue() to give a fallback.',
      })
      continue
    }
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

// The shape of each side of a join, as far as it is known: the value that
// the side holds, at the depth of `wrap` lists inside the side.
function sidesOf(
  variables: ReadonlyMap<string, ValueShape>,
  join: ReadJoin,
): ReadonlyArray<ValueShape | undefined> {
  return join.sides.map(({ variable, steps }) => {
    const root = variables.get(variable)
    if (root === undefined) return undefined
    const below = shapesBelow(root, steps)
    return below.length < steps.length ? undefined : (below.at(-1) ?? root)
  })
}

// The value of a side that holds a value of this shape at `within` below
// it: in a list for an index, and in a map for a key.
function wrapIn(
  shape: ValueShape,
  within: ReadonlyArray<ReadStep | undefined>,
): ValueShape {
  let at = shape
  for (const step of [...within].reverse()) {
    if (step === undefined) {
      at = anyMap
      continue
    }
    at =
      step.kind === 'field'
        ? { type: 'object', fields: new Map([[step.name, at]]) }
        : { type: 'list', items: at }
  }
  return at
}

// The value at `within` below a value of this shape. Nothing where the
// shape does not say.
function unwrap(
  shape: ValueShape,
  within: ReadonlyArray<ReadStep>,
): ValueShape | undefined {
  let at: ValueShape | undefined = shape
  for (const step of within) {
    if (at === undefined) break
    at = shapeAfter(at, step)
  }
  return at
}

// The values of the sides of a join, each as far as it is known. Nothing
// unless the sides that are known are all lists or all maps. Why: the
// checker of the library checks such a join itself, and only a join of
// lists or of maps whose items differ in a field that nothing reads is one
// that it refuses in vain. The sum of a list and a map fails when it runs.
function sideValues(
  shapes: ReadonlyArray<ValueShape | undefined>,
  join: ReadJoin,
): ReadonlyArray<ValueShape | undefined> | undefined {
  const values = shapes.map((shape, index) =>
    shape === undefined
      ? undefined
      : wrapIn(shape, join.sides[index]?.within ?? []),
  )
  const kinds = new Set(values.map((value) => value?.type))
  kinds.delete(undefined)
  const [kind = 'list'] = kinds
  return kinds.size <= 1 && (kind === 'list' || kind === 'object')
    ? values
    : undefined
}

// The kind of a value in words, for a type of which something is known,
// and the kind that it compares as: a whole number and a number with or
// without a fraction are one.
function kindOf(
  shape: ValueShape,
): { readonly words: string; readonly sort: string } | undefined {
  switch (shape.type) {
    case 'text':
      return { words: 'a text', sort: 'text' }
    case 'integer':
      return { words: 'a whole number', sort: 'number' }
    case 'boolean':
      return { words: 'true or false', sort: 'boolean' }
    case 'list':
      return { words: 'a list', sort: 'list' }
    case 'object':
      return { words: 'a map', sort: 'map' }
    default:
      return shape.number === true
        ? { words: 'a number', sort: 'number' }
        : undefined
  }
}

// A read below a join of lists or maps of a value whose type differs
// between two sides: one message for each such value, which names both
// types and both sides.
function joinFaults(
  variables: ReadonlyMap<string, ValueShape>,
  reads: ReadonlyArray<NamedRead>,
  joins: ReadonlyArray<ReadJoin>,
): ReadonlySet<string> {
  const messages = new Set<string>()
  const byId = new Map(joins.map((join) => [join.id, join]))
  const apart = apartJoins(joins)
  const values = new Map<ReadJoin, ReturnType<typeof sideValues>>()
  // Each join and way below it once. Why: the reads of the items of a
  // join pass it the same way, one for each side.
  const done = new Set<string>()
  for (const { steps, sides } of reads) {
    // The outermost join that the read passes: its sides hold those of each
    // join inside it, so it finds every fault that they would find, once.
    // A join inside it whose sides it holds apart is checked as well. Why
    // no other: a read below a chain of `+` passes every join of the chain,
    // and checking each of them grows with the cube of the chain.
    const passed = sides.filter(({ join }) => byId.has(join))
    const outer = passed.at(-1)
    for (const { join: id, below, within } of passed.filter(
      (side) => side === outer || apart.has(side.join),
    )) {
      const join = byId.get(id)
      if (join === undefined) continue
      const rest = steps.slice(below)
      const key = JSON.stringify([id, within, rest])
      if (done.has(key)) continue
      done.add(key)
      const known = values.has(join)
        ? values.get(join)
        : sideValues(sidesOf(variables, join), join)
      values.set(join, known)
      if (known === undefined) continue
      // The shape of each side at each step below the value of the read.
      let each = known.map((shape) =>
        shape === undefined ? undefined : unwrap(shape, within),
      )
      for (let index = 0; index <= rest.length; index++) {
        const step = rest[index - 1]
        if (step !== undefined) {
          each = each.map((shape) =>
            shape === undefined ? undefined : shapeAfter(shape, step),
          )
        }
        const kinds = each.map((shape) =>
          shape === undefined ? undefined : kindOf(shape),
        )
        const first = kinds.findIndex((kind) => kind !== undefined)
        const other = kinds.findIndex(
          (kind) => kind !== undefined && kind.sort !== kinds[first]?.sort,
        )
        if (first === -1 || other === -1) continue
        const name = writtenBelow(rest.slice(0, index)).replace(
          /^(\[\])+\.?/u,
          '',
        )
        const sideOf = (at: number) => {
          const text = join.sides[at]?.text
          return text === undefined ? 'one side' : quoted(text)
        }
        messages.add(
          `${name === '' ? 'the values are' : `the field ${quoted(name)} is`} ${kinds[first]?.words} in ${sideOf(first)} and ${kinds[other]?.words} in ${sideOf(other)}, so the values that this joins have no one type`,
        )
        break
      }
    }
  }
  return messages
}

// The root of each side of a join of lists or maps, with the part of its
// variable that the checker gets there: the value of the side has the one
// shape that the sides agree on, so that the checker takes the join. A join
// around another, which names the same sides, sees what the inner one
// agreed on. Why a root of its own for each side: another read of the same
// value outside the join keeps its own types.
function sideRoots(
  variables: ReadonlyMap<string, ValueShape>,
  parts: ReadonlyMap<string, ValueShape>,
  joins: ReadonlyArray<ReadJoin>,
): ReadonlyArray<SideRoot> {
  if (joins.length === 0) return []
  const agreedAt = new Map<
    string,
    ReadJoin['sides'][number] & { readonly shape: ValueShape }
  >()
  const apart = apartJoins(joins)
  // The outermost join first: a join comes after the joins inside its
  // sides. A join whose sides an outer one gave a shape already agrees on
  // nothing more, unless that join holds them apart. Why skip it: the outer
  // shape is the one that the sides keep, and agreeing each inner join of a
  // chain of `+` again grows with the square of the chain.
  for (const join of [...joins].reverse()) {
    const again = apart.has(join.id)
    if (!again && join.sides.every((side) => agreedAt.has(keyOf(side)))) {
      continue
    }
    const shapes = sidesOf(variables, join)
    const known = join.sides.map(
      (side, index) => agreedAt.get(keyOf(side))?.shape ?? shapes[index],
    )
    if (known.some((shape) => shape === undefined)) continue
    const values = sideValues(known, join)
    if (values === undefined) continue
    const [first = unknown, ...rest] = values
    const agreed = rest.reduce<ValueShape>(
      (one, other) => agree(one, other ?? unknown),
      first ?? unknown,
    )
    for (const side of join.sides) {
      const key = keyOf(side)
      if (!again && agreedAt.has(key)) continue
      const shape = unwrap(agreed, side.within) ?? unknown
      agreedAt.set(key, { ...side, shape })
    }
  }
  // The sides of each root, by its place.
  const byPlace = new Map<
    number,
    { readonly variable: string; readonly placed: Map<string, Placed> }
  >()
  const locals = new Map<number, SideRoot>()
  for (const {
    variable,
    variableAt,
    steps,
    shape,
    local,
  } of agreedAt.values()) {
    // The checker gives a binding one type. Replace only the occurrence
    // inside the join, with the shape at the binding's depth.
    if (local !== undefined) {
      const part = parts.get(variable)
      if (part === undefined) continue
      const root = unwrap(part, steps.slice(0, local.depth)) ?? unknown
      const placed = put(root, [{ steps: steps.slice(local.depth), shape }])
      const value = wrapIn(placed, local.within)
      const previous = locals.get(local.at)
      locals.set(local.at, {
        at: local.at,
        variable: local.name,
        shape: previous === undefined ? value : agree(previous.shape, value),
      })
      continue
    }
    const at = byPlace.get(variableAt) ?? { variable, placed: new Map() }
    const key = stepsKey(steps)
    if (!at.placed.has(key)) at.placed.set(key, { steps, shape })
    byPlace.set(variableAt, at)
  }
  // As few shapes as fit for each variable, with the value of every side
  // below it replaced: the roots share one shape unless two of them give
  // one place two shapes, as two joins that read the same value do, or one
  // replaces a value below a value that the other replaces. Why
  // share: a root reads one chain, which passes only its own side, and one
  // shape is one type that the checker registers once.
  const groups = new Map<
    string,
    Array<{ places: Array<number>; placed: Map<string, Placed> }>
  >()
  for (const [at, { variable, placed }] of byPlace) {
    const list = groups.get(variable) ?? []
    groups.set(variable, list)
    const fits = list.find((group) =>
      [...placed].every(([key, { steps, shape }]) => {
        const other = group.placed.get(key)
        if (other !== undefined) return other.shape === shape
        return [...group.placed.values()].every(
          (each) => !nested(each.steps, steps),
        )
      }),
    )
    if (fits === undefined) {
      list.push({ places: [at], placed: new Map(placed) })
      continue
    }
    fits.places.push(at)
    for (const [key, each] of placed) fits.placed.set(key, each)
  }
  const roots = [...groups].flatMap(([variable, list]) => {
    const part = parts.get(variable)
    if (part === undefined) return []
    return list.flatMap(({ places, placed }) => {
      const shape = put(part, [...placed.values()])
      return places.map((at) => ({ at, variable, shape }))
    })
  })
  return [...roots, ...locals.values()]
}

// A side of a join, by the place of its root and its steps.
function keyOf({
  variableAt,
  steps,
  local,
}: ReadJoin['sides'][number]): string {
  return `${variableAt} ${local?.at ?? ''} ${stepsKey(steps)}`
}

// The joins whose sides the outermost join that holds them holds at places
// that differ, such as the values at two keys of a map that is the value
// of a map. The outer join keeps such values apart, so a read below this
// join is where they meet.
function apartJoins(joins: ReadonlyArray<ReadJoin>): ReadonlySet<number> {
  const apart = new Set<number>()
  const placeOf = new Map<string, string>()
  for (const join of [...joins].reverse()) {
    const places = join.sides.map((side) => placeOf.get(keyOf(side)))
    if (places.every((place) => place !== undefined)) {
      if (new Set(places).size > 1) apart.add(join.id)
      continue
    }
    for (const side of join.sides) {
      const key = keyOf(side)
      if (!placeOf.has(key)) {
        placeOf.set(key, `${join.id} ${stepsKey(side.within)}`)
      }
    }
  }
  return apart
}

// Whether one of two reads names a value below the value that the other
// names, as `put` walks them: an index and a key of a map are one step.
function nested(
  one: ReadonlyArray<ReadStep>,
  other: ReadonlyArray<ReadStep>,
): boolean {
  if (one.length === other.length) return false
  const [short, long] = one.length < other.length ? [one, other] : [other, one]
  return short.every((step, index) => {
    const below = long[index]
    return step.kind === 'field'
      ? below?.kind === 'field' && below.name === step.name
      : below?.kind !== 'field'
  })
}

// A value that replaces the one that `steps` name.
interface Placed {
  readonly steps: ReadonlyArray<ReadStep>
  readonly shape: ValueShape
}

// The shape that two values agree on: a value of which nothing is known
// where their types differ. It can be `null` when one of them can.
function agree(one: ValueShape, other: ValueShape): ValueShape {
  const canBeNull =
    one.canBeNull === true || other.canBeNull === true
      ? ({ canBeNull: true } as const)
      : {}
  if (one.type === 'list' && other.type === 'list') {
    return { type: 'list', items: agree(one.items, other.items), ...canBeNull }
  }
  if (one.type === 'object' && other.type === 'object') {
    const fields = new Map(one.fields)
    for (const [name, shape] of other.fields) {
      const mine = fields.get(name)
      fields.set(name, mine === undefined ? shape : agree(mine, shape))
    }
    const open = one.open === true || other.open === true ? { open: true } : {}
    return { type: 'object', fields, ...open, ...canBeNull }
  }
  if (one.type === other.type && one.type !== 'unknown') {
    return { ...one, ...canBeNull }
  }
  return { type: 'unknown', ...canBeNull }
}

// A shape with the values that the steps of each name below it replaced,
// each map copied once. Nothing changes where a step names no part that
// the shape declares. Why the other fields stay: the root of a side can be
// the value of `cel.bind`, whose variable is read outside the join as well.
function put(shape: ValueShape, placed: ReadonlyArray<Placed>): ValueShape {
  const here = placed.findLast(({ steps }) => steps.length === 0)
  if (here !== undefined) return here.shape
  const below = (step: ReadStep) => (each: Placed) =>
    each.steps[0]?.kind === step.kind &&
    (step.kind !== 'field' ||
      (each.steps[0]?.kind === 'field' && each.steps[0].name === step.name))
  const rest = (each: Placed): Placed => ({
    ...each,
    steps: each.steps.slice(1),
  })
  if (shape.type === 'list') {
    const items = placed.filter(({ steps }) => steps[0]?.kind !== 'field')
    return items.length === 0
      ? shape
      : { ...shape, items: put(shape.items, items.map(rest)) }
  }
  if (shape.type !== 'object') return shape
  const fields = new Map(shape.fields)
  for (const [name, field] of shape.fields) {
    const named = placed.filter(below({ kind: 'field', name }))
    if (named.length > 0) fields.set(name, put(field, named.map(rest)))
  }
  return { ...shape, fields }
}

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
