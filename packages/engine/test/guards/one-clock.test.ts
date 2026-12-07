import { expect, test } from 'vitest'
import { filesUnder, linesOf } from './source.ts'

// Why: the time of a decision comes from the database, read on the connection
// of the transaction after the lock is taken, through the one service for it
// (see "Time" in "How the code uses Effect" in docs/design/implementation.md).
// Any other clock can differ from it, or give the time before a wait.

const folders = ['src/store', 'src/engine', 'src/runs']
const service = 'src/store/transaction-clock.ts'

const anywhere: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bnow\s*\(/i, 'calls now()'],
  [
    /\b(?:current_timestamp|current_time|current_date|localtimestamp|localtime|transaction_timestamp|statement_timestamp|timeofday)\b/i,
    'reads a clock of the database',
  ],
  [
    /\bClock\b|\bclockWith\b|\bcurrentTime(?:Millis|Nanos)\b|\bDateTime\.now\w*|\bnowInCurrentZone\b/,
    'reads the Clock of Effect',
  ],
  [
    /\bnew\s+Date\b(?!\s*\(\s*[^\s)])|\bDate\.now\b|(?<![\w.$]|new\s+)\bDate\s*\(\s*\)/,
    'reads Date without arguments',
  ],
]
const clockTimestamp = /\bclock_timestamp\b/i

// What a line does that the rule forbids, for a file at `path`.
function readsClock(path: string, line: string): string[] {
  const found = anywhere
    .filter(([pattern]) => pattern.test(line))
    .map(([, what]) => what)
  if (path !== service && clockTimestamp.test(line)) {
    found.push('names clock_timestamp outside the service of the time')
  }
  return found
}

test('only the service of the time reads a clock in the store, the engine and the runs', async () => {
  const found: string[] = []
  for (const file of await filesUnder(folders)) {
    for (const { line, text } of linesOf(file)) {
      for (const what of readsClock(file.path, text)) {
        found.push(`${file.path}:${line}: ${what}: ${text}`)
      }
    }
  }
  expect(found).toEqual([])
})

// The guard is only as good as its patterns, so the patterns have tests too.
test('the guard refuses each way to read a clock', () => {
  const lines = [
    "tx.query('select now() as at')",
    "tx.query('select NOW () as at')",
    'create table t (at timestamptz default now());',
    "tx.query('select current_timestamp')",
    'create table t (at timestamptz default CURRENT_TIMESTAMP);',
    "tx.query('select current_time, current_date')",
    "tx.query('select localtimestamp')",
    "tx.query('select transaction_timestamp()')",
    "tx.query('select statement_timestamp()')",
    "tx.query('select timeofday()')",
    "import { Clock } from 'effect'",
    'const at = yield* Clock.currentTimeMillis',
    'const at = yield* Effect.clockWith((clock) => clock.currentTimeMillis)',
    'const at = yield* DateTime.now',
    'const at = DateTime.nowUnsafe()',
    'const at = yield* DateTime.nowAsDate',
    'const at = yield* DateTime.nowInCurrentZone',
    'const at = new Date()',
    'const at = new Date',
    'const at = new Date( )',
    'const at = Date.now()',
    'const at = Date()',
    'const at = performance.now()',
    "tx.query('select clock_timestamp() as at')",
  ]
  const missed = lines.filter(
    (line) => readsClock('src/store/thread.ts', line).length === 0,
  )
  expect(missed).toEqual([])
})

test('the guard allows the service of the time to name clock_timestamp', () => {
  expect(
    readsClock(service, "tx.query('select clock_timestamp() as at')"),
  ).toEqual([])
})

test('the guard allows what reads no clock', () => {
  const lines = [
    'const at = new Date(row.at)',
    'const at = new Date(0)',
    "const at = new Date('2026-01-01T00:00:00.000Z')",
    'const at = DateTime.makeUnsafe(row.at as Date)',
    'const at = yield* clock.time(tx)',
    'const clock = yield* TransactionClock',
    'yield* Effect.sleep("1 second")',
    'const known = isDate(value)',
    'const updated = row.updated_at',
    'const snow = 1',
    'type At = Date',
    "tx.query('select created_at from tasks where task = $1', [task])",
  ]
  const refused = lines.filter(
    (line) => readsClock('src/store/thread.ts', line).length > 0,
  )
  expect(refused).toEqual([])
})
