import type { Milliseconds } from './duration.ts'
import type { Problem } from './problem.ts'

// The default numbers of a definition. No other code of a definition holds
// one of them. The table of default numbers in docs/design/implementation.md
// holds the same numbers.
export const definitionLimits = {
  // The timeout of an action stage that declares none.
  actionTimeout: (30 * 60_000) as Milliseconds,
  // The timeout of a gate that declares none.
  gateTimeout: (7 * 86_400_000) as Milliseconds,
  // The rounds of a loop that declares no `max`.
  loopRounds: 3,
  // The files of one definition.
  files: 1_000,
  // One file of a definition, in bytes. A MB is 1024 KB, as the other
  // limits of the design count it.
  fileBytes: 1024 * 1024,
  // All files of one definition together, in bytes.
  totalBytes: 16 * 1024 * 1024,
  // The levels of maps and lists inside one another in one file. The top
  // map of a file is the first. Why 64: a loop adds three levels and a
  // schema written in place a few more, and the reader and the schemas walk
  // a value level by level, which a deeper one would run out of stack for.
  nesting: 64,
  // The folders and links that reading one definition passes through. Why:
  // links that each point to the next folder twice make a walk that visits
  // a folder millions of times without reading a file.
  foldersAndLinks: 10_000,
  // The most characters that a `maxLength` next to a pattern of a declared
  // schema allows, for `pattern` and for the `propertyNames` next to
  // `patternProperties`. Why: the length is checked before the pattern
  // runs, so it bounds what a pattern reads.
  patternLength: 1_000,
} as const

// The default numbers of expressions. No other code holds one of them. The
// table of default numbers in docs/design/implementation.md holds the same
// numbers.
export const expressionLimits = {
  // The characters of one expression, counted as code points.
  characters: 2_000,
  // The levels of one expression, as the parser of the CEL library counts
  // them below the whole expression: each pair of parentheses, each `.` or
  // `[]`, each call and each list or map adds one.
  depth: 32,
  // The items of a list in a value that an expression reads.
  listItems: 1_000,
  // The characters of a text that `matches` reads, counted as code points.
  matchesCharacters: 1_000,
  // The bytes of a text that an evaluation gives, such as a value of
  // `with`, in its UTF-8 form. A KB is 1024 bytes, as the limits of a
  // definition count it.
  textBytes: 32 * 1024,
  // The time that one evaluation may take. A second line: every other limit
  // holds on its own.
  deadline: 1_000 as Milliseconds,
} as const

// Numbers of the code that are no default numbers of the design: nobody
// who writes a definition meets them, so the table of default numbers does
// not hold them.
export const codeLimits = {
  // The schemas that one instance of the schema library compiles before a
  // new instance takes its place. Why: an instance keeps the code of every
  // schema that it compiled, and of every pattern, for its whole life,
  // about 12 KB for a schema with one pattern, and a process that validates
  // definitions lives long. A new instance takes about 10 ms.
  schemasPerLibrary: 1_000,
} as const

// A definition that passes a limit on its files. The limit on one file names
// that file at its start, line 1 and column 1, without reading it; the others
// are about no file and have no position. The reader of YAML finds where a
// file passes the limit on nesting, and names that place.
export function limitPassed(
  limit: 'files' | 'fileBytes' | 'totalBytes' | 'foldersAndLinks',
  file?: string,
): Problem {
  const problem = {
    level: 'error',
    code: 'limit',
    path: '/',
    message: limitMessages[limit],
  } as const
  return file === undefined ? problem : { ...problem, file, line: 1, column: 1 }
}

export const limitMessages = {
  nesting: `a file of a definition nests maps and lists at most ${definitionLimits.nesting} deep`,
  files: `a definition holds at most ${definitionLimits.files.toLocaleString('en-US')} files`,
  fileBytes: `a file of a definition is at most ${megabytes(definitionLimits.fileBytes)}`,
  totalBytes: `the files of a definition are at most ${megabytes(definitionLimits.totalBytes)} together`,
  foldersAndLinks: `reading a definition passes through at most ${definitionLimits.foldersAndLinks.toLocaleString('en-US')} folders and links`,
} as const

function megabytes(bytes: number): string {
  return `${bytes / (1024 * 1024)} MB`
}
