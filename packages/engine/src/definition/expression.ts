import vm from 'node:vm'
import {
  type ASTNode,
  TypeError as CelTypeError,
  Environment,
  EvaluationError,
  ParseError,
} from '@marcbachmann/cel-js'
import { Effect, Result, Schema } from 'effect'
import { expressionLimits } from './limits.ts'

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
  readonly code: 'parse' | 'limit'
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
class Fault extends Error {
  readonly code: ErrorCode
  constructor(code: ErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

// `==` and `!=` between two values of unlike types fail. Why: the library
// answers false for unlike types that it meets at run time, so
// `result.count == '2'` would be false in silence. A whole number and a
// number with a fraction are both numbers and compare by value, and `null`
// compares with every type. An operator for one order holds for the other
// as well, and the one for `==` holds for `!=`.
const comparedTypes = [
  'int',
  'uint',
  'double',
  'string',
  'bool',
  'bytes',
  'list',
  'map',
  'type',
] as const
const numbers: ReadonlyArray<string> = ['int', 'uint', 'double']
for (const [index, left] of comparedTypes.entries()) {
  for (const right of comparedTypes.slice(index + 1)) {
    if (numbers.includes(left) && numbers.includes(right)) continue
    environment.registerOperator(
      `${left} == ${right}`,
      (a: unknown, b: unknown) => {
        throw new Fault(
          'type_mismatch',
          `== and != compare two values of one type, and this compares ${kindOf(a)} with ${kindOf(b)}`,
        )
      },
    )
  }
}

function compile(text: string) {
  let characters = 0
  for (const _ of text) characters++
  if (characters > expressionLimits.characters) {
    return Result.fail<ExpressionFault>({
      code: 'limit',
      message: `an expression has at most ${expressionLimits.characters.toLocaleString('en-US')} characters, and this one has ${characters.toLocaleString('en-US')}`,
    })
  }
  try {
    return Result.succeed(environment.parse(text))
  } catch (error) {
    return Result.fail(parseFault(error))
  }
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
          for (const [name, value] of valuesRead(program.ast, variables)) {
            limitLists(name, value)
          }
          const context: Record<string, unknown> = {
            task: toLibrary(variables.task),
          }
          if (variables.result !== undefined) {
            context.result = toLibrary(variables.result)
          }
          return program(context)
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

// The value and the name of a field access `value.name`.
function fieldOf(
  node: ExpressionTree,
): readonly [ExpressionTree, string] | undefined {
  return node.op === '.' ? node.args : undefined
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
        throw new Fault(
          'limit',
          `the list ${path} has ${part.length.toLocaleString('en-US')} items, and an expression reads a list of at most ${expressionLimits.listItems.toLocaleString('en-US')} items`,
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
  throw new Fault(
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
  if (error instanceof Fault) return [error.code, error.message]
  if (error instanceof EvaluationError && error.cause instanceof Fault) {
    return [error.cause.code, error.cause.message]
  }
  if (isTimeout(error)) {
    return [
      'timeout',
      `an evaluation takes at most ${expressionLimits.deadline / 1000} s`,
    ]
  }
  if (error instanceof CelTypeError) return ['type_mismatch', error.summary]
  if (error instanceof EvaluationError) {
    const code =
      error.code === 'no_such_overload' ? 'type_mismatch' : 'evaluation'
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
