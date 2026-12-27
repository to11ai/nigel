import assert from 'node:assert/strict'
import { test } from 'node:test'
import { progress } from './ci-progress.ts'

const time = (seconds: number) => new Date(seconds * 1000).toISOString()
function step(
  name: string,
  start: number,
  end: number,
  conclusion = 'success',
) {
  return { name, started_at: time(start), completed_at: time(end), conclusion }
}
const check = step('Run pnpm check', 80, 600, 'cancelled')
function line(at: number, event: string, engine = 'unknown') {
  return `${time(at)} check ${event} ms=${(at - 80) * 1000} root=35 engine=${engine}`
}

test('an advancing check survives cancellation without a report or artifact', () => {
  const result = progress(
    [
      step('Set up job', 0, 2),
      step('Run pnpm install --frozen-lockfile', 2, 80),
      check,
    ],
    [
      line(81, 'start //#test'),
      line(90, 'database-start'),
      line(92, 'database-ready'),
      line(150, 'finish //#test'),
      line(500, 'elapsed', '200'),
      line(596, 'case', '200'),
      line(598, 'private'),
      line(599, 'elapsed', '200'),
    ].join('\n'),
  )
  assert.equal(result.phases.installation.state, 'slow_progress')
  assert.equal(result.phases.database.last, time(92))
  assert.equal(result.phases.root.last, time(150))
  assert.equal(result.phases.tests.last, time(596))
  assert.equal(result.phases.tests.state, 'slow_progress')
  assert.equal(result.phases.cleanup.state, 'insufficient_evidence')
  assert.equal(result.reportComplete, null)
  assert.doesNotMatch(JSON.stringify(result), /private/)
})

test('a live heartbeat cannot move a blocked phase or confirm a stall', () => {
  const blocked = [
    line(500, 'database-start'),
    line(540, 'case', '1'),
    line(599, 'elapsed', '1'),
  ]
  const { phases } = progress([check], blocked.join('\n'))
  assert.equal(phases.database.last, time(500))
  assert.equal(phases.database.state, 'suspected_stall')
  assert.equal(phases.tests.state, 'observed')
  const lost = progress([check], blocked.slice(0, 2).join('\n'))
  assert.equal(lost.phases.database.state, 'insufficient_evidence')
  assert.equal(lost.reporter, time(540))
  assert.deepEqual(
    progress([{ ...check, name: 'Run ordinary checks' }], blocked.join('\n')),
    progress([check], blocked.join('\n')),
  )
})

test('step observations survive lost logs and exclude skipped cleanup', () => {
  const result = progress(
    [
      step('Resolve factory packages', 5, 90, 'cancelled'),
      step('Post Run actions/checkout@abc', 90, 90, 'skipped'),
    ],
    null,
  )
  assert.equal(result.phases.provisioning.state, 'suspected_stall')
  assert.equal(result.phases.provisioning.last, time(5))
  assert.equal(result.phases.cleanup.last, null)
  assert.equal(result.phases.runnerCleanup.last, null)
  assert.equal(result.logAvailable, false)
})

test('a completed reporter in the final fractional second survives a cancelled step', () => {
  const result = progress(
    [check],
    [
      line(500, 'cleanup-start'),
      line(502, 'cleanup-end'),
      line(600.5, 'report-complete'),
      line(605, 'case'),
    ].join('\n'),
  )
  assert.equal(result.reportComplete, time(600.5))
  assert.equal(result.phases.cleanup.last, time(502))
  assert.equal(result.phases.tests.last, null)
})

test('a blocked first case and blocked teardown have separate clocks', () => {
  const log = [line(100, 'tests-start'), line(599, 'elapsed')]
  assert.equal(
    progress([check], log.join('\n')).phases.tests.state,
    'suspected_stall',
  )
  log.splice(1, 0, line(450, 'case'), line(470, 'cleanup-start'))
  const { phases } = progress(
    [check, step('Post Run actions/checkout@abc', 601, 602)],
    log.join('\n'),
  )
  assert.equal(phases.tests.last, time(450))
  assert.equal(phases.tests.closed, true)
  assert.equal(phases.cleanup.state, 'suspected_stall')
  assert.equal(phases.runnerCleanup.last, time(602))
})

test('engine exit stops unfinished database phases without inventing completion', () => {
  for (const phase of ['database', 'cleanup'] as const) {
    const log = [
      line(100, `${phase}-start`),
      line(110, 'finish @nigel/engine#test'),
      line(590, 'finish //#test'),
      line(599, 'elapsed'),
    ]
    const { phases } = progress([check], log.join('\n'))
    assert.deepEqual(phases[phase], {
      start: time(100),
      last: time(100),
      closed: true,
      state: 'insufficient_evidence',
    })
    assert.equal(
      phases[phase === 'database' ? 'cleanup' : 'database'].closed,
      false,
    )
  }
})

test('heartbeats on inherited pipes after pnpm exit cannot prove a stall', () => {
  for (const phase of ['database', 'cleanup'] as const) {
    const log = [
      line(100, `${phase}-start`),
      line(110, 'child-exit'),
      line(599, 'elapsed'),
    ]
    const interrupted = progress([check], log.join('\n')).phases[phase]
    assert.equal(interrupted.state, 'insufficient_evidence')
    assert.equal(interrupted.last, time(100))

    log.splice(
      2,
      0,
      line(111, phase === 'database' ? 'database-ready' : 'cleanup-end'),
    )
    const buffered = progress([check], log.join('\n')).phases[phase]
    assert.equal(buffered.state, 'observed')
    assert.equal(buffered.last, time(111))
    assert.equal(buffered.closed, true)
  }
})

test('report completion without task exits cannot establish a stall or a pass', () => {
  const { phases } = progress(
    [check],
    [
      line(100, 'database-start'),
      line(101, 'tests-start'),
      line(599, 'report-complete'),
    ].join('\n'),
  )
  for (const phase of [phases.root, phases.database, phases.tests]) {
    assert.equal(phase.closed, true)
    assert.equal(phase.state, 'insufficient_evidence')
  }
})

test('replayed counts after Turbo cache hits cannot start or reopen execution', () => {
  const { phases } = progress(
    [check],
    [
      line(100, 'start //#test'),
      line(100, 'finish //#test'),
      line(101, 'start @nigel/engine#test'),
      line(101, 'finish @nigel/engine#test'),
      line(115, 'elapsed', '300').replace('root=35', 'root=400'),
      line(599, 'elapsed', '300'),
    ].join('\n'),
  )
  assert.equal(phases.root.last, time(100))
  assert.equal(phases.root.closed, true)
  assert.equal(phases.tests.last, null)
  assert.equal(phases.tests.state, 'insufficient_evidence')
})
