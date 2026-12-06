import { JsonPointer, SchemaAST, type SchemaIssue } from 'effect'
import { laterKey, laterList } from './later.ts'
import type { Problem } from './problem.ts'

// Turns what a schema found in one file into problems. The problems are made
// from Effect's list of what did not fit, not from its text, so a message
// speaks of text, numbers, lists and maps.
export function problemsOf(
  file: string,
  issue: SchemaIssue.Issue,
): ReadonlyArray<Problem> {
  return walk(issue, []).map(({ path, code, message, hint }) => ({
    level: 'error',
    code,
    file,
    path: pointer(path),
    message,
    ...(hint === undefined ? {} : { hint }),
  }))
}

interface Fault {
  readonly path: ReadonlyArray<string>
  readonly code: string
  readonly message: string
  readonly hint?: string
}

// The annotations of a map that its problems read:
// - `place`: what the map is, in the words of an author, such as
//   `an agent stage`. Without it the place is named by its key.
// - `unexpectedKeys`: what a key that the map does not take says instead of
//   the plain `unknown_key`, such as a key that another kind of stage takes.
//   An entry may give its own code.
// A key whose schema is annotated `parsedOnly` is added by parsing, and no
// author writes it, so no hint names it.
interface MapAnnotations {
  readonly place?: string
  readonly unexpectedKeys?: Readonly<Record<string, UnexpectedKeyProblem>>
}

export interface UnexpectedKeyProblem {
  readonly code?: string
  readonly message: string
  readonly hint?: string
}

// A key that the map at `path` does not take. A key of a later milestone
// names its milestone (later.ts), then the map's own words come, then the
// plain `unknown_key` with the nearest key that the map takes.
function unexpectedKey(ast: SchemaAST.AST, path: ReadonlyArray<string>): Fault {
  const key = path.at(-1) ?? ''
  const later = laterKey(ast, key)
  if (later !== undefined) return { path, ...later }
  const own = annotationsOf(ast).unexpectedKeys?.[key]
  if (own !== undefined) {
    return {
      path,
      code: own.code ?? 'unknown_key',
      message: own.message,
      ...(own.hint === undefined ? {} : { hint: own.hint }),
    }
  }
  const hint = didYouMean(key, keysOf(ast))
  return {
    path,
    code: 'unknown_key',
    message: `${quoted(key)} is not a key of ${placeOf(ast, path.slice(0, -1))}`,
    ...(hint === undefined ? {} : { hint }),
  }
}

function annotationsOf(ast: SchemaAST.AST): MapAnnotations {
  const { place, unexpectedKeys } = ast.annotations ?? {}
  return {
    ...(typeof place === 'string' ? { place } : {}),
    ...(typeof unexpectedKeys === 'object' && unexpectedKeys !== null
      ? {
          unexpectedKeys: unexpectedKeys as Readonly<
            Record<string, UnexpectedKeyProblem>
          >,
        }
      : {}),
  }
}

// The keys that an author can write in a map.
function keysOf(ast: SchemaAST.AST): ReadonlyArray<string> {
  if (!SchemaAST.isObjects(ast)) return []
  return ast.propertySignatures
    .filter(({ type }) => type.annotations?.parsedOnly !== true)
    .map(({ name }) => String(name))
}

// The map at `path`: its own name, or else its key.
function placeOf(ast: SchemaAST.AST, path: ReadonlyArray<string>): string {
  return annotationsOf(ast).place ?? nameOf(path)
}

// The value at `path`, named by its key: `"approval"`, an item of a list, or
// the whole file.
function nameOf(path: ReadonlyArray<string>): string {
  const key = path.at(-1)
  if (key === undefined) return 'the file'
  if (/^\d+$/u.test(key) && path.length > 1) {
    return `an item of ${quoted(path.at(-2))}`
  }
  return quoted(key)
}

// `Did you mean "prompt"?` when one of the words is near the given one: at
// most two letters apart, and fewer than half of its letters.
export function didYouMean(
  given: string,
  words: ReadonlyArray<string>,
): string | undefined {
  let nearest: string | undefined
  let best = Number.POSITIVE_INFINITY
  for (const word of words) {
    const distance = editDistance(given.toLowerCase(), word.toLowerCase())
    if (distance < best) {
      nearest = word
      best = distance
    }
  }
  if (nearest === undefined || best > 2) return undefined
  if (best * 2 >= Math.max(given.length, nearest.length)) return undefined
  return `Did you mean ${quoted(nearest)}?`
}

// The number of letters to add, remove or change to turn one word into the
// other.
function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const current = [i]
    for (let j = 1; j <= b.length; j++) {
      const change = a[i - 1] === b[j - 1] ? 0 : 1
      current[j] = Math.min(
        (previous[j] ?? 0) + 1,
        (current[j - 1] ?? 0) + 1,
        (previous[j - 1] ?? 0) + change,
      )
    }
    previous = current
  }
  return previous[b.length] ?? 0
}

// `map` is the map whose keys the issue is about, so that a missing key can
// name it.
function walk(
  issue: SchemaIssue.Issue,
  path: ReadonlyArray<string>,
  map?: SchemaAST.AST,
): ReadonlyArray<Fault> {
  switch (issue._tag) {
    case 'Pointer':
      return walk(issue.issue, [...path, ...issue.path.map(String)], map)
    case 'Composite': {
      const inside = SchemaAST.isObjects(issue.ast) ? issue.ast : map
      return issue.issues.flatMap((inner) => walk(inner, path, inside))
    }
    case 'Encoding':
      return walk(issue.issue, path, map)
    case 'AnyOf':
      // A member of the union applied, and these are its faults.
      if (issue.issues.length > 0) {
        return issue.issues.flatMap((inner) => walk(inner, path, map))
      }
      return [wrongValue(issue.ast, issue.input, path)]
    case 'InvalidType': {
      // A form of a later milestone names its milestone (later.ts).
      const later = laterList(issue.ast, issue.input)
      if (later !== undefined) return [{ path, ...later }]
      // A value whose schema says in its own words what it takes.
      if (typeof issue.ast.annotations?.message === 'string') {
        return [broken(issue.ast.annotations, path)]
      }
      return [wrongValue(issue.ast, issue.input, path)]
    }
    case 'UnexpectedKey':
      return [unexpectedKey(issue.ast, path)]
    case 'MissingKey': {
      const place =
        map === undefined
          ? nameOf(path.slice(0, -1))
          : placeOf(map, path.slice(0, -1))
      return [
        {
          path,
          code: 'missing_key',
          message: `${place} needs the key ${quoted(path.at(-1))}`,
        },
      ]
    }
    case 'Filter':
      return [broken(issue.filter.annotations, path)]
    case 'InvalidValue':
      return [broken(issue.annotations, path)]
    default:
      return [{ path, code: 'schema', message: doesNotFit(path) }]
  }
}

// A value that breaks a rule of nigel's own. The rule may give its code, its
// message and its hint: `SchemaIssue.InvalidValue({ code, message, hint })`
// in a check, the same keys in the annotations of a filter, or in those of a
// schema for a value of the wrong kind.
function broken(
  annotations: { readonly [key: string]: unknown } | undefined,
  path: ReadonlyArray<string>,
): Fault {
  const { code, message, hint } = annotations ?? {}
  return {
    path,
    code: typeof code === 'string' ? code : 'schema',
    message:
      typeof message === 'string'
        ? message
        : isWholeNumberRule(annotations)
          ? `${nameOf(path)} is a whole number, such as 3`
          : doesNotFit(path),
    ...(typeof hint === 'string' ? { hint } : {}),
  }
}

// Effect's own rule of a whole number, which has no message of nigel's.
function isWholeNumberRule(
  annotations: { readonly [key: string]: unknown } | undefined,
): boolean {
  const representation = annotations?.representation
  return (
    typeof representation === 'object' &&
    representation !== null &&
    'id' in representation &&
    representation.id === 'effect/schema/isInt'
  )
}

function doesNotFit(path: ReadonlyArray<string>): string {
  return `${nameOf(path)} does not fit here`
}

// A value that its place does not take: one that is not in a fixed list, or
// one of another kind.
function wrongValue(
  ast: SchemaAST.AST,
  input: unknown,
  path: ReadonlyArray<string>,
): Fault {
  const list = listOf(ast)
  return list === undefined
    ? wrongKind(ast, input, path)
    : notInList(list, input, path)
}

// The values of a fixed list, such as `approver` and `owner`, or nothing for
// a schema that takes no such list.
function listOf(schema: SchemaAST.AST): ReadonlyArray<string> | undefined {
  const ast = SchemaAST.toEncoded(schema)
  const members = SchemaAST.isUnion(ast) ? ast.types : [ast]
  const values = members.flatMap((member) =>
    SchemaAST.isLiteral(member) ? [String(member.literal)] : [],
  )
  return values.length === members.length ? values : undefined
}

// `"who" is "approver" or "owner"`, with the nearest value as a hint.
function notInList(
  list: ReadonlyArray<string>,
  input: unknown,
  path: ReadonlyArray<string>,
): Fault {
  const quotedList = list.map(quoted)
  const last = quotedList.pop()
  const values =
    quotedList.length === 0 ? last : `${quotedList.join(', ')} or ${last}`
  const hint = typeof input === 'string' ? didYouMean(input, list) : undefined
  return {
    path,
    code: 'schema',
    message: `${nameOf(path)} is ${values}`,
    ...(hint === undefined ? {} : { hint }),
  }
}

// A value that is not of the kind that its place takes: `"name" is text, not
// a number`.
function wrongKind(
  ast: SchemaAST.AST,
  input: unknown,
  path: ReadonlyArray<string>,
): Fault {
  const expected = wordFor(ast)
  const message =
    input === null || input === undefined
      ? `${nameOf(path)} has no value; write ${expected}`
      : `${nameOf(path)} is ${expected}, not ${wordForValue(input)}`
  return { path, code: 'schema', message }
}

// The words of a YAML author for a value that YAML read.
function wordForValue(value: unknown): string {
  if (typeof value === 'string') return 'text'
  if (typeof value === 'number') return 'a number'
  if (typeof value === 'boolean') return 'true or false'
  if (Array.isArray(value)) return 'a list'
  return 'a map'
}

// The words of a YAML author for what a schema expects. A schema that decodes
// one value into another expects the value that it decodes.
function wordFor(schema: SchemaAST.AST): string {
  const ast = SchemaAST.toEncoded(schema)
  switch (ast._tag) {
    case 'String':
      return 'text'
    case 'Number':
      return 'a number'
    case 'Boolean':
      return 'true or false'
    case 'Arrays':
      return 'a list'
    case 'Objects':
      return 'a map'
    case 'Literal':
      return JSON.stringify(ast.literal)
    case 'Union':
      return ast.types.map(wordFor).join(' or ')
    default:
      return 'another value'
  }
}

function quoted(key: string | undefined): string {
  return JSON.stringify(key ?? '')
}

// A JSON pointer. The spec writes the whole file as `/`.
function pointer(path: ReadonlyArray<string>): string {
  return `/${path.map(JsonPointer.escapeToken).join('/')}`
}
