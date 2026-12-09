import vm from 'node:vm'
import {
  type ASTNode,
  TypeError as CelTypeError,
  Environment,
  EvaluationError,
  ParseError,
} from '@marcbachmann/cel-js'
import { Effect, Result, Schema } from 'effect'
import type { ValueShape } from './declared-schema.ts'
import { expressionLimits } from './limits.ts'
import { compilePattern } from './pattern.ts'
import { counted, kilobytes, quoted, seconds, unstorable } from './words.ts'

// Expressions: parsing one with its limits, and evaluating one. This is the
// one module that names the CEL library, so the rest of nigel sees only the
// types below.

// The tree of a parsed expression, as the parser of the library gives it.
export type ExpressionTree = ASTNode

export interface ParsedExpression {
  readonly text: string
  readonly tree: ExpressionTree
}

// Why an expression cannot be read: it does not parse, or it passes a limit
// on its size or its depth.
export interface ExpressionFault {
  readonly code: Extract<ExpressionError['code'], 'parse' | 'limit'>
  readonly message: string
}

// An expression that cannot be evaluated. The code says why, and code tells
// one error from another by it, never by the text of `message`.
export class ExpressionError extends Schema.TaggedError<ExpressionError>()(
  'ExpressionError',
  {
    code: Schema.Literals([
      'parse',
      'limit',
      'type_mismatch',
      'evaluation',
      'timeout',
    ]),
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}
type ErrorCode = ExpressionError['code']

// The variables that an expression reads, as plain data. `result` is there
// only for a key that reads it.
export interface ExpressionVariables {
  readonly task: {
    readonly labels: ReadonlyArray<string>
    readonly visits: Readonly<Record<string, number>>
    readonly results: Readonly<Record<string, unknown>>
  }
  readonly result?: unknown
}

// A value that an evaluation gives. A whole number is a plain number.
export type ExpressionValue =
  | null
  | boolean
  | number
  | string
  | ReadonlyArray<ExpressionValue>
  | { readonly [key: string]: ExpressionValue }

// Parses an expression and checks its limits on size and depth. It does not
// throw.
export function parseExpression(
  text: string,
): Result.Result<ParsedExpression, ExpressionFault> {
  return Result.map(compile(text), ({ ast }) => ({ text, tree: ast }))
}

// One step of a read below its variable.
export type ReadStep =
  // A field, written `.name` or `["name"]`.
  | { readonly kind: 'field'; readonly name: string }
  // An item of a list, or the value of a map, at an index that is not a
  // literal name, such as `[0]` or `[x]`. `at` is the index as it is
  // written when it is a whole number, and nothing for every other index,
  // of which nobody knows which item it names.
  | { readonly kind: 'index'; readonly at?: string }
  // What a macro such as `exists` or `map` walks through: an item of a list,
  // or a key of a map. `macro` is the place of that macro in the text, so
  // that the items of one walk are told from those of another.
  | { readonly kind: 'each'; readonly macro: number }

// A value that an expression reads: a variable and the steps below it, as
// far as they are written as one chain, such as `task.results.plan.plan`.
// A variable of a macro is replaced by what it walks through, so `i.name`
// inside `result.items.exists(i, ...)` reads `result` with the steps
// `items`, each, `name`.
export interface ExpressionRead {
  // The name at the root, also one that no key has, such as `gates`.
  readonly variable: string
  // The place of that name in the text. A read through a variable of a
  // macro has the place of the variable that the macro walks.
  readonly variableAt: number
  readonly steps: ReadonlyArray<ReadStep>
  // True when the read is the argument of `has()`, which asks whether the
  // last field is there.
  readonly guarded: boolean
  // True when `==` or `!=` compares the read with another value, or when
  // it stands on the left of `in`: the uses that take a value which is
  // `null`. Every other use of a value fails on `null`.
  readonly compared: boolean
  // The comparison of the read with the literal `null`, in either order:
  // the guard of a value that can be `null`. `at` is the place of that
  // `null` in the text. Nothing for every other read.
  readonly withNull?: {
    readonly operator: '==' | '!='
    readonly at: number
  }
  // The read as the author wrote it: `written[n]` is the text that gives
  // the value after `n` steps, so the last one is the whole read. Nothing
  // for a value that the text of this read does not write: each one that a
  // variable of a macro or of `cel.bind` stands for.
  readonly written: ReadonlyArray<string | undefined>
  // True when the root of the read is a variable of a macro or of
  // `cel.bind`, so its text means nothing outside of that one.
  readonly scoped: boolean
}

// Every value that a parsed expression reads, in the order of the text,
// the names inside `has()` and inside macros included. A read that is part
// of a longer chain is not listed apart: `task.results.plan.plan` is one
// read. A chain whose root is no variable, such as `string(x).y`, is no
// read.
export function readsOf(
  parsed: ParsedExpression,
): ReadonlyArray<ExpressionRead> {
  const reads: Array<ExpressionRead> = []
  // What each variable of a macro stands for: the chain that it walks, or
  // nothing when it walks a value that no variable holds.
  type Bound = ReadonlyMap<string, Chain | undefined>
  type Chain = Pick<
    ExpressionRead,
    'variable' | 'variableAt' | 'steps' | 'written' | 'scoped'
  >
  // The text of a part. Nothing for one whose place in the text cuts a
  // pair of parentheses in two, as the place of `(a).b` does.
  const textOf = (node: ExpressionTree): string | undefined => {
    const text = parsed.text.slice(node.start, node.end)
    let open = 0
    for (const char of text) {
      if (char === '(') open++
      else if (char === ')' && --open < 0) return undefined
    }
    return open === 0 ? text : undefined
  }
  // A chain as a variable of a macro or of `cel.bind` holds it: the text
  // of the read that it stands for is not the text of a read of it.
  const held = (chain: Chain | undefined): Chain | undefined =>
    chain === undefined
      ? undefined
      : { ...chain, written: chain.written.map(() => undefined), scoped: true }
  const step = (below: Chain, node: ExpressionTree, next: ReadStep): Chain => ({
    ...below,
    steps: [...below.steps, next],
    written: [...below.written, textOf(node)],
  })
  const chainOf = (node: ExpressionTree, bound: Bound): Chain | undefined => {
    if (node.op === 'id') {
      if (!bound.has(node.args)) {
        return {
          variable: node.args,
          variableAt: node.start,
          steps: [],
          written: [node.args],
          scoped: false,
        }
      }
      const chain = bound.get(node.args)
      return chain === undefined
        ? undefined
        : { ...chain, written: [...chain.written.slice(0, -1), node.args] }
    }
    if (node.op === '.') {
      const below = chainOf(node.args[0], bound)
      return below === undefined
        ? undefined
        : step(below, node, { kind: 'field', name: node.args[1] })
    }
    if (node.op === '[]') {
      const below = chainOf(node.args[0], bound)
      const index = node.args[1]
      const next: ReadStep =
        index.op !== 'value'
          ? { kind: 'index' }
          : typeof index.args === 'string'
            ? { kind: 'field', name: index.args }
            : // The parser gives a whole number as a bigint. A number is
              // one with a fraction, also `1.0`, and no list has such an
              // index.
              typeof index.args === 'bigint'
              ? { kind: 'index', at: String(index.args) }
              : { kind: 'index' }
      return below === undefined ? undefined : step(below, node, next)
    }
    return undefined
  }
  // The parts of a chain that are expressions of their own: the indexes,
  // and the value at its root when that is no variable, as in
  // `string(x).y`.
  const insideChain = (node: ExpressionTree, bound: Bound): void => {
    if (node.op === '.') {
      insideChain(node.args[0], bound)
    } else if (node.op === '[]') {
      insideChain(node.args[0], bound)
      visit(node.args[1], bound, plain)
    } else if (node.op !== 'id') {
      visit(node, bound, plain)
    }
  }
  const isChain = (node: ExpressionTree) =>
    node.op === 'id' || node.op === '.' || node.op === '[]'
  // An operand of `==` or `!=`, beside the other one.
  const operand = (
    operator: '==' | '!=',
    node: ExpressionTree,
    other: ExpressionTree,
    bound: Bound,
  ): void =>
    visit(
      node,
      bound,
      other.op === 'value' && other.args === null
        ? { ...compared, withNull: { operator, at: other.start } }
        : compared,
    )
  const visit = (part: unknown, bound: Bound, use: Use): void => {
    if (Array.isArray(part)) {
      for (const item of part) visit(item, bound, plain)
      return
    }
    if (!isNode(part)) return
    if (isChain(part)) {
      // A variable of a macro that walks a value that no variable holds
      // reads nothing.
      const chain = chainOf(part, bound)
      if (chain !== undefined) reads.push({ ...chain, ...use })
      insideChain(part, bound)
      return
    }
    if (part.op === '==' || part.op === '!=') {
      const [left, right] = part.args
      operand(part.op, left, right, bound)
      operand(part.op, right, left, bound)
      return
    }
    if (part.op === 'in') {
      const [value, container] = part.args
      visit(value, bound, compared)
      visit(container, bound, plain)
      return
    }
    if (part.op === 'call' && part.args[0] === 'has') {
      for (const argument of part.args[1]) visit(argument, bound, asked)
      return
    }
    if (part.op === 'rcall') {
      const [name, receiver, args] = part.args
      if (name === 'bind' && receiver.op === 'id' && receiver.args === 'cel') {
        const [variable, value, body] = args
        visit(value, bound, plain)
        if (variable?.op === 'id' && value !== undefined) {
          const inner = new Map(bound)
          inner.set(
            variable.args,
            isChain(value) ? held(chainOf(value, bound)) : undefined,
          )
          visit(body, inner, plain)
        }
        return
      }
      visit(receiver, bound, plain)
      const [variable, ...rest] = args
      if (macros.has(name) && variable?.op === 'id' && rest.length > 0) {
        const walked = isChain(receiver) ? chainOf(receiver, bound) : undefined
        const inner = new Map(bound)
        inner.set(
          variable.args,
          walked === undefined
            ? undefined
            : held(step(walked, part, { kind: 'each', macro: part.start })),
        )
        visit(rest, inner, plain)
        return
      }
      visit(args, bound, plain)
      return
    }
    visit(part.args, bound, plain)
  }
  visit(parsed.tree, new Map(), plain)
  return reads
}

// How a read is used, as far as it says whether `null` fails the use.
type Use = Pick<ExpressionRead, 'guarded' | 'compared' | 'withNull'>
const plain: Use = { guarded: false, compared: false }
const asked: Use = { guarded: true, compared: false }
const compared: Use = { guarded: false, compared: true }

// The text of an expression as an operand of `&&`: in parentheses when its
// outermost operator binds less tightly, so that a hint can put a guard in
// front of it.
export function asOperand(parsed: ParsedExpression): string {
  const text = parsed.text.trim()
  const { op } = parsed.tree
  return op === '||' || op === '?:' ? `(${text})` : text
}

// The macros that bind a variable to each item of what they walk.
const macros: ReadonlySet<string> = new Set([
  'all',
  'exists',
  'exists_one',
  'map',
  'filter',
])

// Evaluates a condition: an expression whose value is true or false. Any
// other value fails, so a fault is never read as false.
export const evaluateCondition = (
  text: string,
  variables: ExpressionVariables,
): Effect.Effect<boolean, ExpressionError> =>
  Effect.filterOrFail(
    evaluate(text, variables),
    (value): value is boolean => typeof value === 'boolean',
    (value) =>
      new ExpressionError({
        code: 'type_mismatch',
        message: `a condition is true or false, and this one is ${kindOf(value)}`,
        cause: undefined,
      }),
  )

// Evaluates an expression to a text, such as a value of `with`. Any other
// value fails: nothing is turned into text in silence. `textBytes` is the
// limit of the text that it gives; only the `document` of an artifact has
// another one, the limit of one result.
export const evaluateText = (
  text: string,
  variables: ExpressionVariables,
  textBytes: number = expressionLimits.textBytes,
): Effect.Effect<string, ExpressionError> =>
  Effect.filterOrFail(
    evaluate(text, variables, textBytes),
    (value): value is string => typeof value === 'string',
    (value) =>
      new ExpressionError({
        code: 'type_mismatch',
        message: `the value is a text, and this one is ${kindOf(value)}; write string(...) around a whole number or around true or false`,
        cause: undefined,
      }),
  )

// Evaluates an expression to a value of plain data.
export const evaluateValue = (
  text: string,
  variables: ExpressionVariables,
): Effect.Effect<ExpressionValue, ExpressionError> =>
  Effect.flatMap(evaluate(text, variables), (value) =>
    Effect.try({ try: () => fromLibrary(value), catch: asError }),
  )

// The environment of every expression. Why one: making an environment costs
// far more than parsing.
const environment = new Environment({
  // The parser counts the whole expression as one level more.
  limits: { maxDepth: expressionLimits.depth + 1 },
})
  .registerVariable('task', 'dyn')
  .registerVariable('result', 'dyn')

// A fault that nigel finds itself while it evaluates.
class EvaluationFault extends Error {
  readonly code: ErrorCode
  constructor(code: ErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

// `matches(text, pattern)` is true when the pattern is found somewhere in
// the text. It runs on the pattern engine of nigel, whose time grows only
// with the length of the text, and it reads a text of at most the limit.
const matchesSignature = 'matches(string, string): bool'
function matches(text: string, source: string): boolean {
  const characters = codePoints(text)
  if (characters > expressionLimits.matchesCharacters) {
    throw new EvaluationFault(
      'limit',
      `matches reads a text of at most ${counted(expressionLimits.matchesCharacters)} characters, and this one has ${counted(characters)}`,
    )
  }
  const pattern = compilePattern(source)
  if (Result.isFailure(pattern)) {
    throw new EvaluationFault('parse', pattern.failure.message)
  }
  return pattern.success.test(text)
}
environment.registerFunction(matchesSignature, matches)

// `==`, `!=` and `in` between two values of unlike types fail, also between
// two items of a list or two values of a map that they compare. Why: the
// library answers false for unlike types that it meets at run time, so
// `result.count == '2'` would be false in silence. A whole number and a
// number with a fraction are both numbers and compare by value, and `null`
// compares with every type. The library takes no operator of nigel's own in
// place of its `==` for a list or a map, so before an evaluation each `==`,
// `!=` and `in` of the expression is written as a call of a function below
// (see `withOwnComparisons`).
const equalsFunction = 'nigel_equals'
const inFunction = 'nigel_in'

// The environment that evaluates an expression written with those calls. A
// call adds a level where the operator added none, so its limit on depth is
// that of the longest expression; the expression as written was held to its
// limit when it was parsed.
const runtime = environment
  .clone({
    limits: {
      maxDepth: expressionLimits.depth + 1 + expressionLimits.characters,
    },
  })
  .registerFunction(
    `${equalsFunction}(dyn, dyn): bool`,
    (a: unknown, b: unknown) => sameValue(a, b, '=='),
  )
  .registerFunction(`${inFunction}(dyn, dyn): bool`, isIn)

// The `==` and the `in` of the library: `==` for two values of one sort
// that are no list and no map, and `in` for a container that is no list.
const library = new Environment()
  .registerVariable('a', 'dyn')
  .registerVariable('b', 'dyn')
const libraryEquals = library.parse('a == b')
const libraryIn = library.parse('a in b')

// Whether two values are equal, as `==` of nigel: two values of unlike
// types fail, item by item inside a list and value by value inside a map.
// Each item is compared, so a fault is found also after an unequal item.
function sameValue(a: unknown, b: unknown, operator: '==' | 'in'): boolean {
  if (a === null || b === null) return a === b
  const sort = sortOf(a)
  if (sort !== sortOf(b)) {
    throw new EvaluationFault(
      'type_mismatch',
      operator === '=='
        ? `== and != compare two values of one type, also inside a list or a map, and this compares ${kindOf(a)} with ${kindOf(b)}`
        : `in compares a value with the items of a list, which are of its type, and this compares ${kindOf(a)} with ${kindOf(b)}`,
    )
  }
  if (sort === 'list') {
    const [left, right] = [
      [...(a as Iterable<unknown>)],
      [...(b as Iterable<unknown>)],
    ]
    let equal = left.length === right.length
    for (const [index, item] of left.slice(0, right.length).entries()) {
      if (!sameValue(item, right[index], operator)) equal = false
    }
    return equal
  }
  if (sort === 'map') {
    // The keys of a map compare by their text, as the library holds them:
    // a map written in an expression has text keys at run time as well.
    const left = entriesOf(a)
    const right = new Map(
      entriesOf(b).map(([key, item]) => [String(key), item]),
    )
    let equal = left.length === right.size
    for (const [key, item] of left) {
      const other = right.get(String(key))
      if (!right.has(String(key)) || !sameValue(item, other, operator)) {
        equal = false
      }
    }
    return equal
  }
  return libraryEquals({ a, b }) === true
}

// `value in container`: the value is an item of a list, compared with each
// item as `==` compares. Any other container is the library's: the keys of
// a map, as the library holds them.
function isIn(value: unknown, container: unknown): boolean {
  if (container === null || sortOf(container) !== 'list') {
    return libraryIn({ a: value, b: container }) === true
  }
  let found = false
  for (const item of container as Iterable<unknown>) {
    if (sameValue(value, item, 'in')) found = true
  }
  return found
}

// The sort of a value for a comparison: all numbers are one sort. The
// library gives an unsigned whole number as an object of its class
// `UnsignedInt`, which it does not export.
function sortOf(value: unknown): string {
  if (typeof value === 'bigint' || typeof value === 'number') return 'number'
  if (value instanceof Uint8Array) return 'bytes'
  if (Array.isArray(value) || value instanceof Set) return 'list'
  if (value instanceof Map || isPlainObject(value)) return 'map'
  if (typeof value === 'object' && value !== null) {
    const name = value.constructor?.name ?? 'object'
    return name === 'UnsignedInt' ? 'number' : name
  }
  return typeof value
}

function entriesOf(map: unknown): ReadonlyArray<readonly [unknown, unknown]> {
  return map instanceof Map ? [...map] : Object.entries(map as object)
}

// The text of a parsed expression in which each `==`, `!=` and `in` is a
// call of nigel's own comparison. A literal keeps the text that the author
// wrote, and a part is put in parentheses only where the order of the
// operators asks for it.
function withOwnComparisons(text: string, tree: ExpressionTree): string {
  // How tightly each operator binds, as the parser of the library reads
  // them: a higher number binds tighter.
  const ternary = 1
  const unary = 8
  const atom = 9
  const binding: Readonly<Record<string, number>> = {
    '||': 2,
    '&&': 3,
    '<': 5,
    '<=': 5,
    '>': 5,
    '>=': 5,
    '+': 6,
    '-': 6,
    '*': 7,
    '/': 7,
    '%': 7,
  }
  const wrapped = (
    [part, tightness]: readonly [string, number],
    below: number,
  ) => (tightness < below ? `(${part})` : part)
  const all = (parts: ReadonlyArray<ExpressionTree>) =>
    parts.map((part) => print(part)[0]).join(', ')
  // A receiver of `.`, `[]` or a method; a literal there is put in
  // parentheses, so that `1.5` and `.` are never read as one number.
  const receiver = (node: ExpressionTree) =>
    node.op === 'value' ? `(${print(node)[0]})` : wrapped(print(node), atom)
  const print = (node: ExpressionTree): readonly [string, number] => {
    switch (node.op) {
      case 'value':
        return [text.slice(node.start, node.end), atom]
      case 'id':
        return [node.args, atom]
      case '==':
        return [`${equalsFunction}(${all(node.args)})`, atom]
      case '!=':
        return [`!${equalsFunction}(${all(node.args)})`, unary]
      case 'in':
        return [`${inFunction}(${all(node.args)})`, atom]
      case '!_':
      case '-_': {
        const operand = wrapped(print(node.args), unary)
        const sign = node.op === '!_' ? '!' : '-'
        return [
          `${sign}${operand.startsWith(sign) ? ' ' : ''}${operand}`,
          unary,
        ]
      }
      case '.':
      case '.?':
        return [`${receiver(node.args[0])}${node.op}${node.args[1]}`, atom]
      case '[]':
      case '[?]': {
        const open = node.op === '[]' ? '[' : '[?'
        return [
          `${receiver(node.args[0])}${open}${print(node.args[1])[0]}]`,
          atom,
        ]
      }
      case 'call':
        return [`${node.args[0]}(${all(node.args[1])})`, atom]
      case 'rcall':
        return [
          `${receiver(node.args[1])}.${node.args[0]}(${all(node.args[2])})`,
          atom,
        ]
      case 'list':
        return [`[${all(node.args)}]`, atom]
      case 'map':
        return [
          `{${node.args.map(([key, value]) => `${print(key)[0]}: ${print(value)[0]}`).join(', ')}}`,
          atom,
        ]
      case '?:': {
        const [condition, then, otherwise] = node.args
        return [
          `${wrapped(print(condition), ternary + 1)} ? ${print(then)[0]} : ${print(otherwise)[0]}`,
          ternary,
        ]
      }
      default: {
        // Every other operator takes two operands and reads from the left.
        const tightness = binding[node.op] ?? atom
        const [left, right] = node.args as readonly [
          ExpressionTree,
          ExpressionTree,
        ]
        return [
          `${wrapped(print(left), tightness)} ${node.op} ${wrapped(print(right), tightness + 1)}`,
          tightness,
        ]
      }
    }
  }
  return print(tree)[0]
}

// The environment that checks types. It has no function above, and so it
// refuses a comparison of two types that can never be equal, such as
// `int == string`. A whole number and a number with a fraction compare by
// value, as at run time. Each check takes a copy and declares its variables
// there.
const checker = new Environment({
  limits: { maxDepth: expressionLimits.depth + 1 },
}).registerFunction(matchesSignature, matches)
for (const pair of ['int == double', 'int == uint', 'uint == double']) {
  checker.registerOperator(
    pair,
    (a: unknown, b: unknown) => Number(a) === Number(b),
  )
}

// For a call on a value of which nothing is known, the checker takes the
// type of the result from every function of that name. `of` and `none` are
// functions of the namespace `optional` of the library only, and `value`
// is one of an optional value only. So the checker would read every such
// value as that namespace or as an optional value, neither of which an
// expression has, and give the call an optional type or a type that it
// never fills in, on which it then fails. With a second function of each
// name whose result is not known, nothing is known of what such a call
// gives. The type that these functions belong to is one that no value has,
// so on a value of a known type they stay no function of it. They are
// never called.
const noValue = 'nigel.NoValue'
checker
  .registerType({ name: noValue, fields: {} })
  .registerFunction(`${noValue}.of(dyn): dyn`, () => null)
  .registerFunction(`${noValue}.none(): dyn`, () => null)
  .registerFunction(`${noValue}.value(): dyn`, () => null)

// What the checker knows about the type of a whole expression.
export interface ExpressionType {
  readonly kind:
    | 'unknown'
    | 'boolean'
    | 'text'
    | 'integer'
    | 'fraction'
    | 'other'
  // The type in words, such as "a whole number".
  readonly words: string
}

// A read that `==` or `!=` compares with the literal `null`, as the list of
// reads of the expression gives it.
export type NullComparison = Pick<ExpressionRead, 'variable' | 'steps'> & {
  readonly nullAt: number
}

// Checks that a parsed expression fits the types of its variables, each
// given by its shape, and gives the type of the whole expression. A fault is
// the message of a type that does not fit, which holds the types. Nothing is
// objected where nothing is known. It does not throw.
//
// A comparison of a read with `null` fits whatever the type of the read is.
// Whether that read can be `null` at all is not checked here: the caller
// knows it from the shape and names each such comparison in `nulls`.
export function checkTypes(
  parsed: ParsedExpression,
  variables: ReadonlyMap<string, ValueShape>,
  nulls: ReadonlyArray<NullComparison> = [],
): Result.Result<ExpressionType, string> {
  const { text, declared } = withoutLibraryNames(parsed, variables)
  const typed = checkIn(text, declared, nulls, 'fields')
  if (typed.valid) return Result.succeed(typeOfWhole(typed.type))
  if (typed.error instanceof ParseError || isNameFault(typed.error)) {
    return Result.succeed(unknownType)
  }
  if (!typed.error?.summary.includes(objectType)) {
    return Result.fail(typeFault(typed.error))
  }
  // Why a second check: the library gives an object with fields no macro
  // and no `==` with a map, which a map has at run time. Where the fault
  // names an object, the same expression is checked with each object as a
  // map whose values are not known. The type that it gives is the type of
  // the whole.
  const maps = checkIn(text, declared, nulls, 'maps')
  if (maps.valid) return Result.succeed(typeOfWhole(maps.type))
  if (maps.error instanceof ParseError || isNameFault(maps.error)) {
    return Result.succeed(unknownType)
  }
  return Result.fail(typeFault(maps.error))
}

const unknownType: ExpressionType = { kind: 'unknown', words: 'not known' }

// The text and the variables of an expression as the checker takes them.
// A name that the library knows itself, such as the type `string`, is no
// variable of an expression: the check of names gives it `unknown_name`.
// The library declares no such name a second time, and it would check the
// name as its own. So each read of such a name is checked as a variable of
// which nothing is known, like every other name that nothing declares, and
// the other types of the expression are still checked. The variable has a
// name that the text does not hold and that is as long as the name that it
// stands for, so that every place in a message of the checker stays the
// place in the text of the author.
function withoutLibraryNames(
  parsed: ParsedExpression,
  variables: ReadonlyMap<string, ValueShape>,
): {
  readonly text: string
  readonly declared: ReadonlyMap<string, ValueShape>
} {
  const ofLibrary = [...variables.keys()].filter((name) =>
    checker.hasVariable(name),
  )
  if (ofLibrary.length === 0) return { text: parsed.text, declared: variables }
  const declared = new Map(variables)
  const standIns = new Map<string, string>()
  let next = 0
  for (const name of ofLibrary) {
    let standIn = name
    while (parsed.text.includes(standIn)) {
      standIn = `_${(next++).toString(36).padStart(name.length - 1, '0')}`
    }
    standIns.set(name, standIn)
    declared.delete(name)
    declared.set(standIn, { type: 'unknown' })
  }
  let text = parsed.text
  for (const { variable, variableAt } of readsOf(parsed)) {
    const standIn = standIns.get(variable)
    // A place that holds the stand-in already was the root of another read.
    if (standIn === undefined || !text.startsWith(variable, variableAt)) {
      continue
    }
    text = `${text.slice(0, variableAt)}${standIn}${text.slice(variableAt + variable.length)}`
  }
  return { text, declared }
}

// A name that nothing declares is the fault of the check of names, which
// gives it the code `unknown_name`, so no type is objected for it.
function isNameFault(error: { readonly code: string } | undefined): boolean {
  return error?.code === 'unknown_variable' || error?.code === 'no_such_key'
}

// The start of the name of each type that stands for an object with fields.
const objectType = 'nigel.Object'

function checkIn(
  text: string,
  variables: ReadonlyMap<string, ValueShape>,
  nulls: ReadonlyArray<NullComparison>,
  objects: 'fields' | 'maps',
) {
  const environment = checker.clone()
  const names = new Map<ValueShape, string>()
  const typeOf = (shape: ValueShape): string => {
    switch (shape.type) {
      case 'text':
        return 'string'
      case 'integer':
        return 'int'
      case 'boolean':
        return 'bool'
      case 'unknown':
        return 'dyn'
      case 'list':
        return `list<${typeOf(shape.items)}>`
      case 'object': {
        if (objects === 'maps' || (shape.open && shape.fields.size === 0)) {
          return 'map<string, dyn>'
        }
        const known = names.get(shape)
        if (known !== undefined) return known
        const name = `${objectType}${names.size + 1}`
        names.set(shape, name)
        const fields = Object.fromEntries(
          [...shape.fields].map(([field, value]) => [field, typeOf(value)]),
        )
        environment.registerType({ name, fields })
        // What a map has at run time and the library gives no object with
        // fields. With these the object keeps the types of its fields in
        // an expression that also reads it whole. They are never called.
        environment.registerFunction(`size(${name}): int`, () => 0n)
        environment.registerOperator(`${name} == ${name}`, () => true)
        environment.registerOperator(`string in ${name}`, () => true)
        return name
      }
    }
  }
  for (const [name, shape] of variables) {
    environment.registerVariable(name, typeOf(shape))
  }
  // Why the `null` of such a comparison is replaced: the checker of the
  // library takes `== null` only for a value of which it knows nothing,
  // and it has no type that is "a text or null". Each such `null` is
  // checked as a value of the type of the read beside it, which every
  // type compares with. The stand-in is a variable with a name as long as
  // `null`, so that every place in a message of the checker stays the
  // place in the text of the author. It is a name that the text does not
  // hold, so it is no variable of the expression and none of a macro.
  const standIns = new Map<string, string>()
  let next = 0
  const free = (): string => {
    for (;;) {
      const name = `_n${(next++).toString(36).padStart(2, '0')}`
      if (!text.includes(name)) return name
    }
  }
  let checked = text
  for (const { variable, steps, nullAt } of nulls) {
    if (!text.startsWith('null', nullAt)) continue
    const type = typeOf(shapeBelow(variables.get(variable), steps))
    let standIn = standIns.get(type)
    if (standIn === undefined) {
      standIn = free()
      standIns.set(type, standIn)
      environment.registerVariable(standIn, type)
    }
    checked = `${checked.slice(0, nullAt)}${standIn}${checked.slice(nullAt + 4)}`
  }
  return environment.check(checked)
}

// The shape of the value that one step below a value of this shape names:
// a field of an object, an item of a list, and a key of a map that a macro
// walks, which is text. Nothing where the shape does not say: a field that
// it does not declare, a field of a list, and every step below a value of
// which nothing is known. Every walk of a read below a shape takes its
// steps here, so that the check of types and the checks of guards agree on
// what a read names.
export function shapeAfter(
  shape: ValueShape,
  step: ReadStep,
): ValueShape | undefined {
  if (shape.type === 'list') {
    return step.kind === 'field' ? undefined : shape.items
  }
  if (shape.type !== 'object') return undefined
  if (step.kind === 'field') return shape.fields.get(step.name)
  return step.kind === 'each' ? { type: 'text' } : undefined
}

// The shape of the value that these steps below a value of this shape
// name, as the checker of the library types it. Nothing is known about a
// value that the shape does not say.
function shapeBelow(
  shape: ValueShape | undefined,
  steps: ReadonlyArray<ReadStep>,
): ValueShape {
  let at = shape
  for (const step of steps) {
    if (at === undefined) break
    at = shapeAfter(at, step)
  }
  return at ?? { type: 'unknown' }
}

// The message of a type that does not fit, with an object named a map.
function typeFault(
  error:
    | { readonly summary: string; readonly range?: { readonly start: number } }
    | undefined,
): string {
  const summary = (error?.summary ?? '').replaceAll(/nigel\.Object\d+/gu, 'map')
  const at = error?.range?.start
  const where = at === undefined ? '' : `, at character ${at + 1}`
  return `the types do not fit: ${summary}${where}`
}

// The type of a whole expression, as the checker names it, in words.
function typeOfWhole(type: string | undefined): ExpressionType {
  if (type === undefined || type === 'dyn') return unknownType
  if (type === 'bool') return { kind: 'boolean', words: 'true or false' }
  if (type === 'string') return { kind: 'text', words: 'a text' }
  if (type === 'int' || type === 'uint') {
    return { kind: 'integer', words: 'a whole number' }
  }
  if (type === 'double') {
    return { kind: 'fraction', words: 'a number with a fraction' }
  }
  if (type === 'null') return { kind: 'other', words: 'null' }
  if (type.startsWith('list<')) return { kind: 'other', words: 'a list' }
  if (type.startsWith('map<') || type.startsWith(objectType)) {
    return { kind: 'other', words: 'a map' }
  }
  return { kind: 'other', words: `a value of the type ${type}` }
}

function compile(text: string) {
  const characters = codePoints(text)
  if (characters > expressionLimits.characters) {
    return Result.fail<ExpressionFault>({
      code: 'limit',
      message: `an expression has at most ${counted(expressionLimits.characters)} characters, and this one has ${counted(characters)}`,
    })
  }
  let program: ReturnType<typeof environment.parse>
  try {
    program = environment.parse(text)
  } catch (error) {
    return Result.fail(parseFault(error))
  }
  const refused = refusedMatches(program.ast)
  if (refused !== undefined) {
    return Result.fail<ExpressionFault>({ code: 'parse', message: refused })
  }
  return Result.succeed(program)
}

function codePoints(text: string): number {
  let count = 0
  for (const _ of text) count++
  return count
}

// Why a `matches` of an expression is refused, or nothing when each is
// taken. The form of the library, `text.matches(pattern)`, runs on the
// pattern engine of the runtime, and the library takes no other function
// for it. The pattern of nigel's `matches` is a literal, so it is checked
// before a task runs.
function refusedMatches(tree: ExpressionTree): string | undefined {
  let refused: string | undefined
  const visit = (part: unknown): void => {
    if (refused !== undefined) return
    if (Array.isArray(part)) {
      for (const item of part) visit(item)
      return
    }
    if (!isNode(part)) return
    if (part.op === 'rcall' && part.args[0] === 'matches') {
      refused =
        'the form text.matches(pattern) runs on another pattern engine and is refused; write matches(text, pattern)'
      return
    }
    if (part.op === 'call' && part.args[0] === 'matches') {
      refused = refusedPattern(part.args[1])
      if (refused !== undefined) return
    }
    visit(part.args)
  }
  visit(tree)
  return refused
}

// Why the pattern of `matches(text, pattern)` is refused, or nothing.
function refusedPattern(
  args: ReadonlyArray<ExpressionTree>,
): string | undefined {
  const pattern = args[1]
  if (args.length !== 2 || pattern === undefined) {
    return 'matches takes a text and a pattern: matches(text, pattern)'
  }
  if (pattern.op !== 'value' || typeof pattern.args !== 'string') {
    return 'the pattern of matches is a literal text, such as matches(result.title, "^fix")'
  }
  const source = pattern.args
  const read = readPattern(source)
  if (read.backReference) {
    return `the pattern ${quoted(source)} of matches holds a back-reference, which the pattern engine does not take`
  }
  const compiled = compilePattern(source)
  if (Result.isFailure(compiled)) {
    return `the pattern ${quoted(source)} of matches is not taken by the pattern engine: ${compiled.failure.message}`
  }
  if (read.repetitionInsideRepetition) {
    return `the pattern ${quoted(source)} of matches holds a repetition inside a repetition: a group that holds *, + or {n,} is itself followed by *, + or {n,}`
  }
  return undefined
}

// What nigel refuses in a pattern, read from its text in the syntax of RE2.
// A repetition inside a repetition is a group that holds `*`, `+` or `{n,}`
// and is itself followed by `*`, `+` or `{n,}`. A `?` and a count with an
// upper end are no repetition here. A back-reference is `\1` to `\9` or
// `\k`, outside a class and outside `\Q...\E`.
function readPattern(source: string): {
  readonly backReference: boolean
  readonly repetitionInsideRepetition: boolean
} {
  let backReference = false
  let repetitionInsideRepetition = false
  // For each open group, and the whole pattern below them: whether it holds
  // a repetition.
  const groups: Array<boolean> = [false]
  const holdRepetition = () => {
    groups[groups.length - 1] = true
  }
  // The length of a repetition that starts at `at`: 0 when none starts
  // there. `unbounded` is false for `?` and a count with an upper end.
  const repetitionAt = (at: number) => {
    const mark = source[at]
    if (mark === '*' || mark === '+') return { length: 1, unbounded: true }
    if (mark === '?') return { length: 1, unbounded: false }
    const count = /^\{\d+(,\d*)?\}/u.exec(source.slice(at))
    if (count === null) return { length: 0, unbounded: false }
    return { length: count[0].length, unbounded: count[1] === ',' }
  }
  let at = 0
  while (at < source.length) {
    const char = source[at]
    if (char === '\\') {
      const next = source[at + 1] ?? ''
      if (next === 'Q') {
        const end = source.indexOf('\\E', at + 2)
        at = end === -1 ? source.length : end + 2
        continue
      }
      if (/^[1-9k]$/u.test(next)) backReference = true
      at += 2
      continue
    }
    if (char === '[') {
      at = endOfClass(source, at)
      continue
    }
    if (char === '(') {
      groups.push(false)
      at++
      continue
    }
    if (char === ')') {
      const holds = groups.pop() ?? false
      if (groups.length === 0) groups.push(false)
      const after = repetitionAt(at + 1)
      if (holds && after.unbounded) repetitionInsideRepetition = true
      if (holds || after.unbounded) holdRepetition()
      at += 1 + after.length
      continue
    }
    const repetition = repetitionAt(at)
    if (repetition.length > 0) {
      if (repetition.unbounded) holdRepetition()
      at += repetition.length
      continue
    }
    at++
  }
  return { backReference, repetitionInsideRepetition }
}

// The index after the class that starts at `start`. A `]` right after `[` or
// `[^` belongs to the class, and so does a class of names such as
// `[:alpha:]`.
function endOfClass(source: string, start: number): number {
  let at = start + 1
  if (source[at] === '^') at++
  if (source[at] === ']') at++
  while (at < source.length) {
    if (source[at] === '\\') {
      at += 2
      continue
    }
    if (source.startsWith('[:', at)) {
      const end = source.indexOf(':]', at + 2)
      if (end !== -1) {
        at = end + 2
        continue
      }
    }
    if (source[at] === ']') return at + 1
    at++
  }
  return at
}

function parseFault(error: unknown): ExpressionFault {
  if (!(error instanceof ParseError)) {
    return { code: 'parse', message: String(error) }
  }
  if (error.code === 'limit_exceeded') {
    // Why the text: the library names the limit only in its message.
    const message = error.summary.startsWith('Exceeded maxDepth')
      ? `an expression is nested at most ${expressionLimits.depth} levels deep`
      : `the expression passes a limit of the parser: ${error.summary}`
    return { code: 'limit', message }
  }
  const at = error.range?.start
  const where = at === undefined ? '' : `, at character ${at + 1}`
  return {
    code: 'parse',
    message: `the expression does not parse: ${error.summary}${where}`,
  }
}

// Parses and evaluates an expression within its limits. The value is the
// value of the library.
const evaluate = (
  text: string,
  variables: ExpressionVariables,
  textBytes: number = expressionLimits.textBytes,
): Effect.Effect<unknown, ExpressionError> =>
  Effect.suspend(() => {
    const compiled = compile(text)
    if (Result.isFailure(compiled)) {
      const { code, message } = compiled.failure
      return Effect.fail(
        new ExpressionError({ code, message, cause: undefined }),
      )
    }
    const program = compiled.success
    return Effect.try({
      try: () =>
        withinDeadline(() => {
          const run = runtime.parse(withOwnComparisons(text, program.ast))
          for (const [name, value] of valuesRead(program.ast, variables)) {
            limitLists(name, value)
          }
          const context: Record<string, unknown> = {
            task: toLibrary(variables.task),
          }
          if (variables.result !== undefined) {
            context.result = toLibrary(variables.result)
          }
          const value = run(context)
          checkTexts(value, textBytes)
          return value
        }),
      catch: asError,
    })
  })

// An evaluation has a deadline. Why a script of `node:vm`: an evaluation is
// synchronous, and only a timeout of `node:vm` stops it while it runs.
const deadline = vm.createContext({ run: (): unknown => undefined })
const runInDeadline = new vm.Script('run()')
function withinDeadline(run: () => unknown): unknown {
  deadline.run = run
  try {
    return runInDeadline.runInContext(deadline, {
      timeout: expressionLimits.deadline,
    })
  } finally {
    deadline.run = () => undefined
  }
}

// The values that an expression names, each with the name that a message
// gives it: `result`, each `task.results.<stage>` and each other field of
// `task` that it reads, and the whole of `task` when it reads `task` in
// another way.
function valuesRead(
  tree: ExpressionTree,
  variables: ExpressionVariables,
): ReadonlyArray<readonly [string, unknown]> {
  const found = new Map<string, unknown>()
  const visit = (part: unknown): void => {
    if (Array.isArray(part)) {
      for (const item of part) visit(item)
      return
    }
    if (!isNode(part)) return
    const field = fieldOf(part)
    if (field !== undefined) {
      const [of, name] = field
      if (isId(of, 'task')) {
        found.set(`task.${name}`, own(variables.task, name))
        return
      }
      const results = fieldOf(of)
      if (
        results !== undefined &&
        isId(results[0], 'task') &&
        results[1] === 'results'
      ) {
        found.set(`task.results.${name}`, own(variables.task.results, name))
        return
      }
    }
    if (isId(part, 'task')) found.set('task', variables.task)
    if (isId(part, 'result')) found.set('result', variables.result)
    visit(part.args)
  }
  visit(tree)
  return [...found]
}

function isNode(part: unknown): part is ExpressionTree {
  return typeof part === 'object' && part !== null && 'op' in part
}

function isId(node: ExpressionTree, name: string): boolean {
  return node.op === 'id' && node.args === name
}

// The value and the name of a field access `value.name`, also written
// `value["name"]`.
function fieldOf(
  node: ExpressionTree,
): readonly [ExpressionTree, string] | undefined {
  if (node.op === '.') return node.args
  if (node.op !== '[]') return undefined
  const [of, index] = node.args
  return index.op === 'value' && typeof index.args === 'string'
    ? [of, index.args]
    : undefined
}

function own(value: object, key: string): unknown {
  return Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined
}

// A list of more than the limit of items in a value that the expression
// reads fails the expression. Why: the library limits only a list that is
// written in an expression, and not one that a macro walks through.
function limitLists(name: string, value: unknown): void {
  const pending: Array<readonly [string, unknown]> = [[name, value]]
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [path, part] = next
    if (Array.isArray(part)) {
      if (part.length > expressionLimits.listItems) {
        throw new EvaluationFault(
          'limit',
          `the list ${path} has ${counted(part.length)} items, and an expression reads a list of at most ${counted(expressionLimits.listItems)} items`,
        )
      }
      for (const [index, item] of part.entries()) {
        pending.push([`${path}[${index}]`, item])
      }
    } else if (typeof part === 'object' && part !== null) {
      for (const [key, item] of Object.entries(part)) {
        const step = /^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)
          ? `.${key}`
          : `[${JSON.stringify(key)}]`
        pending.push([`${path}${step}`, item])
      }
    }
  }
}

// A text that an evaluation gives over the limit fails the evaluation, and
// is never cut: the value itself, and each text inside a list or a map that
// it gives, a key included. So does a text that nigel cannot store. Why
// here: an expression can write a zero character as an escape, which the
// file of the definition holds as plain text, and what an evaluation gives
// goes into an event or a stored content.
function checkTexts(value: unknown, textBytes: number): void {
  const pending: Array<unknown> = [value]
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (typeof next === 'string') {
      const held = unstorable(next)
      if (held !== undefined) {
        throw new EvaluationFault(
          'evaluation',
          `a text that an expression gives holds ${held}, which nigel cannot store`,
        )
      }
      const bytes = Buffer.byteLength(next, 'utf8')
      if (bytes > textBytes) {
        throw new EvaluationFault(
          'limit',
          `a text that an expression gives is at most ${kilobytes(textBytes)}, and this one has ${counted(bytes)} bytes`,
        )
      }
    } else if (Array.isArray(next)) {
      for (const item of next) pending.push(item)
    } else if (next instanceof Map || isPlainObject(next)) {
      const entries = next instanceof Map ? next : Object.entries(next)
      for (const [key, item] of entries) pending.push(key, item)
    }
  }
}

// A whole number of plain data is an integer of the library, and a number
// with a fraction a number with a fraction. Why: the library reads every
// JavaScript number as a number with a fraction, and `task.visits.plan + 1`
// then fails.
function toLibrary(value: unknown): unknown {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? BigInt(value) : value
  }
  if (Array.isArray(value)) return value.map(toLibrary)
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, toLibrary(item)]),
    )
  }
  return value
}

// A value of the library as plain data: an integer is a plain number again.
function fromLibrary(value: unknown): ExpressionValue {
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'number' ||
    typeof value === 'string'
  ) {
    return value
  }
  if (typeof value === 'bigint') return Number(value)
  if (Array.isArray(value)) return value.map(fromLibrary)
  if (value instanceof Map) {
    return Object.fromEntries(
      [...value].map(([key, item]) => [String(key), fromLibrary(item)]),
    )
  }
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, fromLibrary(item)]),
    )
  }
  throw new EvaluationFault(
    'type_mismatch',
    `the value of an expression is a whole number, a number with a fraction, a text, true or false, null, a list or a map, and this one is ${kindOf(value)}`,
  )
}

function isPlainObject(value: unknown): value is object {
  if (typeof value !== 'object' || value === null) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

// The kind of a value of the library, as a message names it.
function kindOf(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'bigint') return 'a whole number'
  if (typeof value === 'number') return 'a number with a fraction'
  if (typeof value === 'string') return 'a text'
  if (typeof value === 'boolean') return 'true or false'
  if (Array.isArray(value)) return 'a list'
  if (value instanceof Map || isPlainObject(value)) return 'a map'
  if (value instanceof Uint8Array) return 'bytes'
  if (value instanceof Date) return 'a timestamp'
  return `a value of the type ${value?.constructor?.name ?? typeof value}`
}

// What an evaluation threw, as the error of nigel.
function asError(error: unknown): ExpressionError {
  const [code, message] = classify(error)
  return new ExpressionError({ code, message, cause: error })
}

function classify(error: unknown): readonly [ErrorCode, string] {
  if (error instanceof EvaluationFault) return [error.code, error.message]
  if (
    error instanceof EvaluationError &&
    error.cause instanceof EvaluationFault
  ) {
    return [error.cause.code, error.cause.message]
  }
  if (isTimeout(error)) {
    return [
      'timeout',
      `an evaluation takes at most ${seconds(expressionLimits.deadline)}`,
    ]
  }
  if (error instanceof CelTypeError) return ['type_mismatch', error.summary]
  if (error instanceof EvaluationError) {
    const code =
      error.code === 'no_such_overload' || error.code === 'no_matching_overload'
        ? 'type_mismatch'
        : 'evaluation'
    return [code, error.summary]
  }
  if (error instanceof ParseError) {
    const { code, message } = parseFault(error)
    return [code, message]
  }
  return ['evaluation', error instanceof Error ? error.message : String(error)]
}

function isTimeout(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT'
  )
}
