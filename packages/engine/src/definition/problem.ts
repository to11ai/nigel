import { JsonPointer, Schema } from 'effect'

// A code is made of lower-case words that `_` joins. It keeps its meaning
// for good, and a new kind of problem gets a new code.
export const problemCodePattern = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/u

// One fault of a definition, as plain data that can be written as JSON.
export const Problem = Schema.Struct({
  level: Schema.Literals(['error', 'warning', 'unchecked']),
  code: Schema.String.check(Schema.isPattern(problemCodePattern)),
  // The path of the file in the definition. A problem about no file has none.
  file: Schema.optionalKey(Schema.String),
  // A JSON pointer to the key that the problem is about. `/` is the whole file.
  path: Schema.String,
  line: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  column: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  ),
  message: Schema.String,
  hint: Schema.optionalKey(Schema.String),
})
export type Problem = typeof Problem.Type

// The problem with its hint, or as it is when there is no hint.
export function withHint(problem: Problem, hint: string | undefined): Problem {
  return hint === undefined ? problem : { ...problem, hint }
}

// A problem that a check found inside one file, before it names the file:
// its path is the list of keys down to the value.
export interface Fault {
  readonly path: ReadonlyArray<string>
  readonly code: string
  readonly message: string
  readonly hint?: string
}

// The JSON pointer of a list of keys. The spec writes the whole file as `/`.
export function pointer(path: ReadonlyArray<string>): string {
  return `/${path.map(JsonPointer.escapeToken).join('/')}`
}

// The keys of a JSON pointer.
export function segmentsOf(path: string): ReadonlyArray<string> {
  return path === '/'
    ? []
    : path.slice(1).split('/').map(JsonPointer.unescapeToken)
}

// A file within the byte limit can give more problems than a single
// function call can take as arguments.
export function appendProblems(
  to: Problem[],
  from: ReadonlyArray<Problem>,
): void {
  for (const problem of from) to.push(problem)
}

// The same file, path, code and message is reported once.
export function once(problems: ReadonlyArray<Problem>): ReadonlyArray<Problem> {
  const seen = new Set<string>()
  return problems.filter((problem) => {
    const key = JSON.stringify([
      problem.file,
      problem.path,
      problem.code,
      problem.message,
    ])
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}
