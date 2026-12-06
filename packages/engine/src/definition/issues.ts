import { JsonPointer, type SchemaAST, type SchemaIssue } from 'effect'
import { laterMilestone } from './later.ts'
import type { Problem } from './problem.ts'

// Turns what a schema found in one file into problems. The problems are made
// from Effect's list of what did not fit, not from its text, so a message
// speaks of text, numbers, lists and maps.
export function problemsOf(
  file: string,
  issue: SchemaIssue.Issue,
): ReadonlyArray<Problem> {
  return walk(issue, []).map(({ path, code, message }) => ({
    level: 'error',
    code,
    file,
    path: pointer(path),
    message,
  }))
}

interface Fault {
  readonly path: ReadonlyArray<string>
  readonly code: string
  readonly message: string
}

function walk(
  issue: SchemaIssue.Issue,
  path: ReadonlyArray<string>,
): ReadonlyArray<Fault> {
  // A key or a form of a later milestone names its milestone (later.ts).
  const later = laterMilestone(issue, path)
  if (later !== undefined) return [later]

  switch (issue._tag) {
    case 'Pointer':
      return walk(issue.issue, [...path, ...issue.path.map(String)])
    case 'Composite':
      return issue.issues.flatMap((inner) => walk(inner, path))
    case 'Encoding':
      return walk(issue.issue, path)
    case 'AnyOf':
      // A member of the union applied, and these are its faults.
      if (issue.issues.length > 0) {
        return issue.issues.flatMap((inner) => walk(inner, path))
      }
      return [{ path, code: 'schema', message: messageOf(issue) }]
    case 'UnexpectedKey':
      return [
        {
          path,
          code: 'unknown_key',
          message: `${quoted(path.at(-1))} is not a key here`,
        },
      ]
    case 'InvalidValue':
      return [
        {
          path,
          code: codeIn(issue.annotations) ?? 'schema',
          message: messageOf(issue),
        },
      ]
    default:
      return [{ path, code: 'schema', message: messageOf(issue) }]
  }
}

// The code that a check of nigel's own gives to what it found.
function codeIn(
  annotations: { readonly [key: string]: unknown } | undefined,
): string | undefined {
  return typeof annotations?.code === 'string' ? annotations.code : undefined
}

function messageOf(issue: SchemaIssue.Issue): string {
  switch (issue._tag) {
    case 'MissingKey':
      return 'this key is required'
    case 'InvalidType':
      return `expected ${wordFor(issue.ast)}`
    case 'AnyOf':
      return `expected ${wordFor(issue.ast)}`
    case 'Filter':
      return messageIn(issue.filter.annotations) ?? 'the value does not fit'
    case 'InvalidValue':
      return messageIn(issue.annotations) ?? 'the value does not fit'
    default:
      return 'the value does not fit'
  }
}

function messageIn(
  annotations: { readonly message?: unknown } | undefined,
): string | undefined {
  return typeof annotations?.message === 'string'
    ? annotations.message
    : undefined
}

// The words of a YAML author for what a schema expects.
function wordFor(ast: SchemaAST.AST): string {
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
