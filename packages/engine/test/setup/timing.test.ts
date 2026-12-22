import { spawnSync } from 'node:child_process'
import { assert, it, vi } from 'vitest'
import type { TestCase, TestModule } from 'vitest/node'
import TimingReporter from '../helpers/timing-reporter.ts'

it('samples completed cases without identifying them or counting skips', () => {
  const reporter = new TimingReporter(false)
  const sample = (state: string) =>
    ({ name: 'private', result: () => ({ state }) }) as unknown as TestCase
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
  try {
    reporter.onTestCaseReady?.(sample('pending'))
    reporter.onTestCaseResult?.(sample('skipped'))
    assert.deepEqual(log.mock.calls, [['nigel-progress tests-start']])
    reporter.onTestCaseResult?.(sample('passed'))
    clock.mockReturnValue(9999)
    reporter.onTestCaseResult?.(sample('passed'))
    clock.mockReturnValue(10000)
    reporter.onTestCaseResult?.(sample('failed'))
    assert.deepEqual(log.mock.calls, [
      ['nigel-progress tests-start'],
      ['nigel-progress case'],
      ['nigel-progress case'],
    ])
  } finally {
    clock.mockRestore()
    log.mockRestore()
  }
})

it.each([
  ['clean', '1 passed'],
  ['repeated', 'Repeated test file:'],
  ['missing', 'Unfinished test files:'],
  ['unexpected', 'Unexpected test result:'],
])(
  'checks the file inventory exit status: %s',
  (inventory, message) => {
    const run = spawnSync(
      process.execPath,
      [
        'node_modules/vitest/vitest.mjs',
        'run',
        '--config',
        'test/setup/inventory-run/vitest.config.ts',
      ],
      {
        encoding: 'utf8',
        timeout: 10000,
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          INVENTORY: inventory,
        },
      },
    )
    const output = run.stdout + run.stderr
    assert.equal(run.status, inventory === 'clean' ? 0 : 1, output)
    assert.include(output, message)
  },
  15000,
)

it('reports only bounded claim progress for a failed initial wait with no session', async () => {
  const claims = { started: 2, empty: 1, pending: true, text: 'private' }
  const initial = {
    phase: 'initial',
    sessions: 0,
    claims,
    events: ['run.queued'],
  }
  const sample = (
    state: string,
    wait: unknown,
    file = 'test/runner/wait.test.ts',
  ) => ({
    module: { relativeModuleId: file, diagnostic: () => ({ workerId: 1 }) },
    result: () => ({ state }),
    meta: () => ({ timing: { spans: [], wait } }),
    attempts: () => [{}],
    diagnostic: () => ({ startTime: 1, duration: 1 }),
  })
  const cases = [
    sample('failed', initial),
    sample('failed', { ...initial, claims: { ...claims, empty: 2 } }),
    sample('failed', { ...initial, phase: 'completion' }),
    sample('failed', { ...initial, sessions: 1 }),
    sample('failed', initial, 'other.ts'),
    sample('pending', initial),
    sample('passed', initial),
  ]
  const file = {
    project: { name: 'database' },
    children: { allTests: () => cases },
  } as unknown as TestModule
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  try {
    await new TimingReporter(false).onTestRunEnd?.([file], [], 'failed')
    const rows = log.mock.calls.slice(1).map(([, json]) => JSON.parse(json))
    assert.lengthOf(rows, cases.length)
    assert.deepEqual(rows[0].wait.claims, {
      started: 2,
      empty: 1,
      pending: true,
    })
    assert.deepEqual(rows[1].wait.events, ['run.queued'])
    for (const row of rows.slice(1)) assert.isUndefined(row.wait?.claims)
  } finally {
    log.mockRestore()
  }
})

it('keeps started pending cases and ranks passes by overlap before truncating', async () => {
  const sample = (
    id: string,
    state: string,
    startTime?: number,
    duration?: number,
    step = 'lateHeartbeat.lateConfirm',
  ) => ({
    id,
    module: {
      relativeModuleId: 'cases.ts',
      diagnostic: () => ({ workerId: 1 }),
    },
    result: () => ({ state }),
    meta: () =>
      state === 'failed' && duration === undefined
        ? {}
        : {
            timing: {
              spans: [],
              checkpoint: { step, stage: 'plan', run: 'running', attempt: 1 },
              postgres: { phase: 'initdb', reason: 'storage', text: 'private' },
            },
          },
    attempts: () => (duration === undefined ? [] : [{ duration }]),
    diagnostic: () =>
      startTime === undefined
        ? undefined
        : { startTime, duration: duration ?? 0 },
  })
  const cases = [
    ...Array.from({ length: 16 }, (_, i) => sample(`1_${i}`, 'passed', i, 1)),
    sample('2_0', 'pending'),
    sample('3_0', 'passed', 10, 100),
    sample('4_0', 'passed', 150, 60),
    sample('5_0', 'pending', 120),
    sample('-6_0', 'failed', 100, 100),
    sample('7_0', 'failed', 110),
    sample('8_0', 'failed', 115, 0, 'lateHeartbeat.lateConfirm '),
  ]
  const file = {
    project: { name: 'database' },
    children: { allTests: () => cases },
  } as unknown as TestModule
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  try {
    await new TimingReporter(false).onTestRunEnd?.([file], [], 'failed')
    const [summary, ...rows] = log.mock.calls.map(([, json]) =>
      JSON.parse(json),
    )
    assert.equal(summary.omittedCases, 7)
    assert.deepEqual(
      rows.slice(0, 6).map((row) => row.id),
      ['-6_0', '7_0', '8_0', '5_0', '4_0', '3_0'],
    )
    assert.isNull(rows[1].ms)
    assert.isNull(rows[1].spans)
    assert.equal(rows[2].ms, 0)
    assert.isNull(rows[3].ms)
    assert.deepEqual(rows[0].postgres, { phase: 'initdb', reason: 'storage' })
    assert.isUndefined(rows[3].postgres)
    assert.isUndefined(rows[4].postgres)
    assert.deepEqual(rows[0].checkpoint, { step: 'lateHeartbeat.lateConfirm' })
    assert.isUndefined(rows[2].checkpoint)
    assert.isUndefined(rows[3].checkpoint)
    assert.isUndefined(rows[4].checkpoint)
  } finally {
    log.mockRestore()
  }
})

it('keeps the failed case and interrupted phase without printing private text', () => {
  const run = spawnSync(
    process.execPath,
    [
      'node_modules/vitest/vitest.mjs',
      'run',
      '--config',
      'test/setup/timing-run/vitest.config.ts',
      '--maxWorkers=2',
    ],
    {
      encoding: 'utf8',
      timeout: 25000,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        SAMPLE: 'private environment',
      },
    },
  )
  assert.equal(run.status, 1, run.stderr)
  assert.include(run.stdout, 'nigel-settings {"workers":2,"seed":null}')
  const lines = run.stdout
    .split('\n')
    .filter((line) => line.startsWith('nigel-timing '))
  assert.lengthOf(lines, 17, run.stderr)
  assert.notInclude(lines.join('\n'), 'private')
  assert.isBelow(Buffer.byteLength(lines.join('\n')), 32768)
  const [summary, failure, timeout, control] = lines.map((line) =>
    JSON.parse(line.slice('nigel-timing '.length)),
  )
  assert.deepEqual(summary, { reason: 'failed', omittedCases: 2 })
  assert.equal(failure.state, 'failed')
  assert.isString(failure.id)
  assert.isString(timeout.id)
  assert.notEqual(failure.id, timeout.id)
  assert.isAbove(failure.worker, 0)
  assert.equal(failure.omitted, 1)
  assert.lengthOf(failure.spans, 16)
  assert.equal(failure.spans[0].phase, 'setup')
  assert.isAtLeast(failure.spans[0].ms, 55)
  assert.equal(failure.spans[1].phase, 'scan')
  assert.isAtLeast(failure.spans[1].ms, 25)
  assert.equal(failure.spans[2].phase, 'remove')
  assert.equal(failure.spans[2].outcome, 'interrupted')
  assert.equal(timeout.state, 'failed')
  assert.equal(timeout.spans[0].phase, 'drop')
  assert.isNull(timeout.spans[0].ms)
  assert.isNull(timeout.spans[0].outcome)
  assert.equal(control.state, 'passed')
  assert.lengthOf(control.spans, 1)
  assert.equal(control.spans[0].phase, 'setup')
}, 30000)
