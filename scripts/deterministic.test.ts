import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'

test('scheduled and failed manual attempts retain only the tested revision, timing and case outcomes', (t) => {
  mkdirSync('.amp/in/orb-backup', { recursive: true })
  const dir = mkdtempSync(resolve('.amp/in/orb-backup/suite-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const head = execFileSync('git', ['rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim()
  function run(
    event: string,
    states: string,
    exit: number,
    sha = head,
    install = 'success',
  ) {
    writeFileSync(
      `${dir}/pnpm`,
      `#!/bin/sh
      [ "$*" = test:e2e ] || exit 2
      echo private-output
      echo private-trace >&2
      printf %s '${states}' > "$NIGEL_CASE_STATES"
      exit ${exit}`,
      { mode: 0o755 },
    )
    const child = spawnSync(process.execPath, ['scripts/deterministic.ts'], {
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        RUNNER_TEMP: dir,
        INSTALL_OUTCOME: install,
        GITHUB_SHA: sha,
        GITHUB_EVENT_NAME: event,
        GITHUB_RUN_ATTEMPT: '2',
        PRIVATE: 'private-secret',
        SCHEDULE: '17 18 * * *',
        CREATED: '2026-12-21T00:18:00Z',
      },
      encoding: 'utf8',
    })
    assert.doesNotMatch(child.stdout + child.stderr, /private/)
    return { status: child.status, report: JSON.parse(child.stdout) }
  }
  const scheduled = run('schedule', 'P'.repeat(15), 0)
  assert.equal(scheduled.status, 0)
  assert.equal(scheduled.report.revision, head)
  assert.equal(scheduled.report.scheduleDelayMs, 21660000)
  assert.ok(scheduled.report.executionMs >= 0)
  assert.equal(scheduled.report.attempt, 2)
  assert.deepEqual(scheduled.report.scenarios, {
    issue: 'PP',
    questions: 'P',
    redirect: 'PPP',
    restart: 'PP',
    replay: 'P',
    publication: 'PP',
    cancel: 'P',
    masking: 'P',
    isolation: 'PP',
  })
  const failed = run('workflow_dispatch', `FP${'P'.repeat(13)}`, 1)
  assert.equal(failed.status, 1)
  assert.equal(failed.report.scheduleDelayMs, null)
  assert.equal(failed.report.scenarios.issue, 'FP')
  assert.equal(failed.report.passed, false)
  const setup = run('workflow_dispatch', 'P'.repeat(15), 0, head, 'failure')
  assert.equal(setup.status, 1)
  assert.equal(setup.report.executionMs, null)
  assert.equal(Object.values(setup.report.scenarios).join(''), '?'.repeat(15))
  assert.equal(run('push', `F${'P'.repeat(14)}`, 0).status, 1)
  assert.equal(run('push', `?${'P'.repeat(14)}`, 0).status, 1)
  assert.equal(run('push', 'P'.repeat(14), 0).status, 1)
  assert.equal(run('push', 'P'.repeat(15), 1).status, 1)
  assert.equal(run('push', 'P'.repeat(15), 0, '0'.repeat(40)).status, 1)
})
