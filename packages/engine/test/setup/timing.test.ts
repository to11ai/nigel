import { spawnSync } from 'node:child_process'
import { assert, it } from 'vitest'

it('keeps the failed case and interrupted phase without printing private text', () => {
  const run = spawnSync(
    process.execPath,
    [
      'node_modules/vitest/vitest.mjs',
      'run',
      '--config',
      'test/setup/timing-run/vitest.config.ts',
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
