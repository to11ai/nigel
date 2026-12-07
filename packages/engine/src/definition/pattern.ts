import { Result, Schema } from 'effect'
import { RE2JS } from 're2js'

// Patterns: the one module that names the pattern engine, so the engine can
// be replaced without a change to a caller. The engine runs a pattern in a
// time that grows only with the length of the text, in the way of RE2. Two
// callers use it: `matches` of an expression, and each pattern of a declared
// schema.

// A pattern that the engine does not take. The message is that of the
// engine, and it names the part of the pattern that it does not take.
export class PatternError extends Schema.TaggedError<PatternError>()(
  'PatternError',
  {
    pattern: Schema.String,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

// A compiled pattern. It is not anchored: `test` is true when the pattern is
// found somewhere in the text. Its text form is its source. Why: the schema
// library tells compiled patterns apart by their text form, and with another
// text form it would run every pattern of a schema as the first one.
export interface Pattern {
  readonly source: string
  readonly test: (text: string) => boolean
  readonly toString: () => string
}

// Compiles a pattern in the syntax of RE2. It does not throw.
export function compilePattern(
  source: string,
): Result.Result<Pattern, PatternError> {
  let compiled: RE2JS
  try {
    compiled = RE2JS.compile(source)
  } catch (error) {
    return Result.fail(
      new PatternError({
        pattern: source,
        message: error instanceof Error ? error.message : String(error),
        cause: error,
      }),
    )
  }
  return Result.succeed({
    source,
    test: (text) => compiled.test(text),
    toString: () => source,
  })
}
