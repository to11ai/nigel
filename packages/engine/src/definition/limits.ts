import type { Milliseconds } from './duration.ts'
import type { Problem } from './problem.ts'
import { counted, megabytes } from './words.ts'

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
  // Why: the claim checks each selector against every visible path under the task lock.
  fileSelectors: 200,
  pathBytes: 1024,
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
  // The stages of one process, a loop and each stage inside it counted.
  // Why: the check of the shape keeps, for each stage, which stages of its
  // level it follows from and which follow from it, one bit each, so its
  // memory grows with the square of the stages: 250 KB for 1,000 and more
  // than 1 GB for the 70,000 that a file of 1 MB can hold.
  stages: 1_000,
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
  // The values that one part of an expression can stand for, which the
  // checks of a definition follow through a form such as `+`, `? :` or a
  // list. Why: a form inside a form can double them at each level, and
  // the checks then grow with the size of the expression only up to this
  // number for each read.
  followedValues: 64,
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

// The payload of one event, in the bytes of its canonical form. Why it
// stands with the numbers of a definition: a stage gives its run commands
// and variables that one event records, and the check of a definition
// refuses a stage that gives more. The store reads the number from here, so
// the check and the thread hold the same one.
export const eventLimits = {
  payloadBytes: 2 * 1024 * 1024,
  // The path of a file in an artifact, declared or attached by an agent.
  pathBytes: 500,
  // The bytes that a value of a variable takes in `run.spec`, without its
  // quotes, up to which the event holds it in place; a longer one it holds
  // by a reference to stored content. Why here: the check of a definition
  // counts each value of `with` at this size, because the claim works it out.
  valueBytes: 16 * 1024,
  // The characters of the longest cursor that the check of a definition
  // counts: `e`, a position in base 36, `.` and 8 hex characters. Why 21:
  // the engine holds a position as a number of JavaScript, which is exact up
  // to 2^53 - 1, 11 characters in base 36, so it writes no larger one.
  cursorChars: 21,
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
  limit: 'files' | 'pathBytes' | 'fileBytes' | 'totalBytes' | 'foldersAndLinks',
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

// The problem of a project file, as YAML read it, whose process holds more
// stages than its limit, or nothing. The stages are counted whether a
// schema would read them or not: the keys of the map of stages, and those
// of the map of stages of each loop, at every depth. The problem stands at
// the map of the stages of the process.
export function stagesPassed(
  file: string,
  project: unknown,
): Problem | undefined {
  let count = 0
  // Stops counting above the limit.
  const walk = (stages: unknown) => {
    if (!isMap(stages)) return
    for (const stage of Object.values(stages)) {
      count++
      if (count > definitionLimits.stages) return
      if (isMap(stage) && isMap(stage.loop)) walk(stage.loop.stages)
    }
  }
  if (isMap(project) && isMap(project.process)) walk(project.process.stages)
  if (count <= definitionLimits.stages) return undefined
  return {
    level: 'error',
    code: 'limit',
    file,
    path: '/process/stages',
    message: limitMessages.stages,
  }
}

function isMap(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export const limitMessages = {
  nesting: `a file of a definition nests maps and lists at most ${definitionLimits.nesting} deep`,
  files: `a definition holds at most ${counted(definitionLimits.files)} files`,
  pathBytes: `a relative file path holds at most ${counted(definitionLimits.pathBytes)} bytes in UTF-8`,
  fileBytes: `a file of a definition is at most ${megabytes(definitionLimits.fileBytes)}`,
  totalBytes: `the files of a definition are at most ${megabytes(definitionLimits.totalBytes)} together`,
  foldersAndLinks: `reading a definition passes through at most ${counted(definitionLimits.foldersAndLinks)} folders and links`,
  stages: `a process holds at most ${counted(definitionLimits.stages)} stages, the stages inside its loops included`,
  runGiven: `the thread records at most ${counted(eventLimits.payloadBytes / 1024)} KB of what a run is given`,
} as const
