import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { type TestContext, test } from 'node:test'

const revision = execFileSync('git', ['rev-parse', 'HEAD'], {
  encoding: 'utf8',
}).trim()

function fixture(t: TestContext) {
  mkdirSync('.amp/in/orb-backup', { recursive: true })
  const dir = mkdtempSync(resolve('.amp/in/orb-backup/campaign-'))
  t.after(() => rmSync(dir, { recursive: true }))
  writeFileSync(`${dir}/clock.cjs`, 'Date.now = () => 1800002')
  writeFileSync(
    `${dir}/pnpm`,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
const phase = args[0] === 'test:crash' ? 'crash' :
  args.includes('--sequence.shuffle=true') ? 'stress' :
  args.includes('--maxWorkers=2') ? 'concurrency' : 'control'
const files = phase === 'crash' ? ['test/crash/matrix.crash.ts'] : args.filter(f => f.endsWith('.test.ts'))
const emit = row => appendFileSync(process.env.NIGEL_FLAKE_LOG, JSON.stringify(row)+'\\n')
console.error('private-message')
console.log('private-output')
const fault = process.env.FAIL
const fail = fault.split(',').includes(phase)
const matrix = phase === 'crash' && !fault.includes('baseline') ? {drops:98, firstFailedDrop:fail?41:null} : undefined
const prefix = fault === 'mismatch' && phase === 'concurrency' ? '13_' : '12_'
files.forEach((file, i) => emit({event:'case', file, id: prefix+i, state: fail && i === 0 ? 'failed' : 'passed', matrix, secret:'private-secret'}))
if (phase === 'control' && fault === 'truncated') process.exit(0)
emit({event:'complete', reason:fail?'failed':'passed', unhandledErrors:0, tiedTime:true, count:files.length})
process.exitCode = fail ? 1 : 0`,
    { mode: 0o755 },
  )
  return (fail: string, attempt = 1, env: NodeJS.ProcessEnv = {}) => {
    const result = spawnSync(
      process.execPath,
      ['--require', `${dir}/clock.cjs`, 'scripts/campaign.ts'],
      {
        encoding: 'utf8',
        env: {
          PATH: `${dir}:${process.env.PATH}`,
          RUNNER_TEMP: dir,
          GITHUB_EVENT_NAME: 'workflow_dispatch',
          GITHUB_RUN_ID: '42',
          GITHUB_SHA: revision,
          GITHUB_RUN_ATTEMPT: String(attempt),
          START_MS: '1',
          INSTALL_OUTCOME: 'success',
          SEED: '731',
          FAIL: fail,
          ...env,
        },
      },
    )
    assert.doesNotMatch(result.stdout + result.stderr, /private-/)
    assert.ok(result.stdout, result.stderr)
    const records = result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    return { exit: result.status, summary: records.pop(), phases: records }
  }
}

test('a new shuffled failure stands despite passing concurrency and a green replay', (t) => {
  const run = fixture(t)
  const first = run('stress')
  assert.equal(first.exit, 1)
  assert.deepEqual(
    first.phases.map((r) => [r.phase, r.workers, r.shuffle, r.seed, r.outcome]),
    [
      ['control', 1, false, 731, 'passed'],
      ['stress', 1, true, 731, 'new_failure'],
      ['concurrency', 2, false, 731, 'passed'],
      ['crash', 1, false, 731, 'passed'],
    ],
  )
  assert.deepEqual(first.phases[1].order, ['12_0', '12_1'])
  assert.equal(first.phases[1].firstFailedCase, '12_0')
  assert.equal(first.summary.firstFailure, 'stress')
  assert.equal(first.summary.revision, revision)
  assert.equal(first.summary.attempt, 1)
  assert.equal(first.summary.runnerMs, 1800001)
  assert.equal(first.summary.withinTarget, false)
  const replay = run('', 2, { START_MS: '2' })
  assert.equal(replay.summary.withinTarget, true)
  assert.equal(replay.summary.attempt, 2)
  assert.equal(replay.summary.firstFailure, null)
  assert.equal(replay.exit, 1)
  assert.equal(run('').exit, 0)
})

test('a broken control or changed case set cannot establish a new failure', (t) => {
  const run = fixture(t)
  const failed = run('control,concurrency')
  assert.equal(failed.exit, 1)
  assert.equal(failed.summary.firstFailure, 'control')
  assert.equal(failed.phases[0].outcome, 'inconclusive')
  assert.equal(failed.phases[2].outcome, 'inconclusive')
  assert.equal(failed.phases[2].firstFailedCase, '12_0')
  assert.equal(run('mismatch').exit, 1)
  assert.equal(run('truncated').exit, 1)
})

test('the crash suite contributes its first failed drop only after its own control', (t) => {
  const run = fixture(t)
  const failed = run('crash')
  assert.equal(failed.exit, 1)
  assert.equal(failed.summary.firstFailure, 'crash')
  assert.equal(failed.phases[3].firstFailedDrop, 41)
  assert.equal(failed.phases[3].outcome, 'new_failure')
  const baseline = run('crash,baseline')
  assert.equal(baseline.phases[3].outcome, 'inconclusive')
  assert.equal(run('baseline').exit, 1)
})

test('scheduled attempts derive a repeatable seed and require the requested checkout and timing', (t) => {
  const run = fixture(t)
  const schedule = { GITHUB_EVENT_NAME: 'schedule', SEED: '' }
  const first = run('', 1, schedule)
  assert.equal(first.exit, 0)
  assert.equal(first.phases[1].seed, 43)
  assert.equal(run('', 2, schedule).phases[1].seed, 43)
  for (const env of [
    { GITHUB_SHA: '0'.repeat(40) },
    { INSTALL_OUTCOME: 'failure' },
    { SEED: 'private-seed' },
    { START_MS: '' },
  ]) {
    const failed = run('', 1, env)
    assert.equal(failed.exit, 1)
    assert.deepEqual(failed.phases, [])
    assert.equal(failed.summary.firstFailure, 'setup')
  }
})
