import { Effect, Schema } from 'effect'
import { expect, test } from 'vitest'
import { Name, storeInput, Text } from '../../src/store/input.ts'
import {
  exportsOf,
  type Listed,
  loadSource,
  waysInAmong,
  waysInProblems,
  wholeImports,
} from './ways-in.ts'

// Why: a text with a zero character must get an answer that its caller can
// act on, at every way into the engine. A way in is an exported function of
// the store, the engine or the runs that a caller outside the core reaches:
// a file of `src` outside the core imports it, or no file of `src` imports
// it. Each one declares its input as a schema, with the function of its kind
// of caller, and the types of the schema refuse the character. A new
// exported function fails this test until it declares its input or is
// listed with its reason.

// A way in that takes no text of a caller that reaches the database, with
// why.
const noText: Listed = {
  'src/engine/background.ts': {
    pauseAfter: 'works a pause out from a number',
  },
  'src/engine/conditions.ts': {
    evaluateKey:
      'evaluates an expression of a definition, and asks the database nothing',
  },
  'src/engine/digest.ts': {
    gateDigest: 'hashes an opening in memory without reaching the database',
  },
  'src/engine/prompt.ts': {
    resultReminder: 'formats the result schema without reaching the database',
    skillsSection: 'lists sandbox paths without reaching the database',
    textRenderer: 'marks text for display without reaching the database',
  },
  'src/engine/trust.ts': {
    lowest: 'compares trust levels',
  },
  'src/runs/leases.ts': {
    checkLeases: 'takes whether the engine has just started, and no text',
  },
  'src/store/canonical.ts': {
    canonical: 'writes a value in canonical form without reaching the database',
    withHalvesReplaced:
      'gives a value back with its texts mended, and asks the database nothing',
    zeroCharacterAt: 'locates a zero character without reaching the database',
  },
  'src/store/event-types.ts': {
    eventTypeOf:
      'looks up an event type in the registry without reaching the database',
  },
  'src/store/hash.ts': {
    sha256: 'hashes a text without reaching the database',
  },
  'src/store/ids.ts': {
    newId: 'makes an id from a kind and time without reaching the database',
    decodeId: 'reads an id apart, and asks the database nothing',
    isId: 'checks the kind of an id, and asks the database nothing',
  },
  'src/store/input.ts': {
    inputTypeOf: 'reads the type of a check of a schema',
  },
  'src/store/migrate.ts': {
    migrate:
      'takes the migration files of the engine itself, which no caller writes',
  },
  'src/store/retention.ts': {
    applyRetention: 'takes nothing',
  },
  'src/store/structure.ts': {
    isObject: 'checks the shape of a value in memory',
    isRemovalMark: 'recognises a removed payload without reaching the database',
  },
  'src/store/snapshots.ts': {
    maskingDefinitions: 'takes a connection, and no text',
  },
  'src/store/transcripts.ts': {
    unwantedTranscripts: 'takes nothing',
  },
  'src/store/unreadable-tasks.ts': {
    unreadableTasks: 'takes a connection, and no text',
  },
}

const source = loadSource()

test('every way into the engine declares its input or is listed with its reason', async () => {
  const { exported, files } = await source
  expect(waysInProblems(waysInAmong(exported, files), noText)).toEqual([])
})

test('no file of src imports a whole module of the store, the engine or the runs', async () => {
  const { files } = await source
  expect(wholeImports(files)).toEqual([])
})

test('the guard names a way in whose declaration is taken out', async () => {
  const { exported, files } = await source
  const taken = ['transcriptDeleted', 'deletedTranscripts']
  const undeclared = exported.map((way) =>
    way.path === 'src/store/transcripts.ts' && taken.includes(way.name)
      ? { ...way, value: () => Effect.void }
      : way,
  )
  const problems = waysInProblems(waysInAmong(undeclared, files), noText)
  expect(problems).toHaveLength(2)
  expect(problems[0]).toMatch(
    /^src\/store\/transcripts\.ts exports transcriptDeleted, which is a way into the engine: declare it with ownerInput, runnerInput or storeInput, or list it /,
  )
  expect(problems[1]).toMatch(
    /^src\/store\/transcripts\.ts exports deletedTranscripts, /,
  )
})

// The guard is only as good as what it takes for a way in, so that has tests
// too.
const read = (_task: string) => Effect.void
const declared = storeInput(
  Schema.Struct({ task: Name.task }),
  () => Effect.void,
)
const file = (path: string, text = '') => ({ path, text })
const namesOf = (ways: ReadonlyArray<{ readonly name: string }>) =>
  ways.map(({ name }) => name)

test('a function that no file of src imports is a way in', () => {
  const exported = exportsOf('src/store/thread.ts', { read, declared })
  const files = [
    file('src/store/thread.ts'),
    file('src/engine/fold.ts', "import { other } from '../store/thread.ts'"),
  ]
  expect(namesOf(waysInAmong(exported, files))).toEqual(['read', 'declared'])
})

test('a function that only files of the core import is no way in', () => {
  const exported = exportsOf('src/store/thread.ts', { read })
  const imports = [
    "import { read } from '../store/thread.ts'",
    "import {\n  other,\n  read,\n} from '../store/thread.ts'",
    "import { read as readThread } from '../store/thread.ts'",
    "import * as thread from '../store/thread.ts'",
    "export { read } from '../store/thread.ts'",
  ]
  for (const text of imports) {
    const files = [
      file('src/store/thread.ts'),
      file('src/engine/fold.ts', text),
    ]
    expect(namesOf(waysInAmong(exported, files)), text).toEqual([])
  }
})

test('a function that a file of src outside the core imports is a way in', () => {
  const exported = exportsOf('src/store/thread.ts', { read })
  const files = [
    file('src/store/thread.ts'),
    file('src/engine/fold.ts', "import { read } from '../store/thread.ts'"),
    file('src/api/threads.ts', "import { read } from '../store/thread.ts'"),
  ]
  expect(namesOf(waysInAmong(exported, files))).toEqual(['read'])
})

test('what is no function of the store, the engine or the runs is no way in', () => {
  class Refused extends Schema.TaggedError<Refused>()('Refused', {
    message: Schema.String,
  }) {}
  const files = [file('src/store/thread.ts'), file('src/definition/words.ts')]
  const exported = [
    ...exportsOf('src/store/thread.ts', {
      Refused,
      Text,
      Name,
      limit: 500,
      columns: 'task, position',
    }),
    ...exportsOf('src/definition/words.ts', { read }),
  ]
  expect(namesOf(waysInAmong(exported, files))).toEqual([])
})

test('the guard says what to write for a new way in', () => {
  const ways = exportsOf('src/store/thread.ts', { read, declared })
  expect(waysInProblems(ways, {})).toEqual([
    'src/store/thread.ts exports read, which is a way into the engine: declare it with ownerInput, runnerInput or storeInput, or list it in test/guards/ways-in.test.ts with why it takes no text of a caller that reaches the database',
  ])
  expect(
    waysInProblems(ways, { 'src/store/thread.ts': { read: 'takes nothing' } }),
  ).toEqual([])
})

test('the guard refuses an entry of the list that no longer holds', () => {
  const ways = exportsOf('src/store/thread.ts', { read, declared })
  expect(
    waysInProblems(ways, {
      'src/store/thread.ts': {
        read: 'takes nothing',
        declared: 'takes nothing',
        gone: 'takes nothing',
      },
    }),
  ).toEqual([
    'src/store/thread.ts: declared declares its input, so take it off the list',
    'src/store/thread.ts: gone is listed and is no way in: it is not exported, or a file of the core imports it, so take it off the list',
  ])
})

test('the guard refuses an import of a whole module that holds ways in', () => {
  const files = [
    file(
      'src/engine/fold.ts',
      "import { read } from '../store/thread.ts'\nimport * as thread from '../store/thread.ts'\nimport fold, { other } from './walk.ts'\nimport '../runs/leases.ts'",
    ),
    file(
      'src/api/threads.ts',
      "import * as words from '../definition/words.ts'",
    ),
  ]
  expect(wholeImports(files)).toEqual([
    'src/engine/fold.ts:2 imports the whole of ../store/thread.ts: import the names that it uses',
    'src/engine/fold.ts:3 imports the whole of ./walk.ts: import the names that it uses',
    'src/engine/fold.ts:4 imports the whole of ../runs/leases.ts: import the names that it uses',
  ])
})
