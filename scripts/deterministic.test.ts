import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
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

function rehearse(dir: string) {
  return /* external deadline: stop a hung rehearsal */ spawnSync(
    process.execPath,
    [resolve('scripts/rehearse.ts')],
    {
      cwd: dir,
      timeout: 30_000,
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        COREPACK_HOME: `${dir}/tools`,
        NIGEL_TEST_DATABASE_URL: 'external',
      },
      encoding: 'utf8',
    },
  )
}

test('a passing third repeat cannot clear two fresh failures or open another investigation', (t) => {
  mkdirSync('.amp/in/orb-backup', { recursive: true })
  const dir = mkdtempSync(resolve('.amp/in/orb-backup/rehearse-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // The reporting fixture needs no host namespace privileges.
  writeFileSync(
    `${dir}/unshare`,
    `#!/bin/sh
    set -eu
    [ "$1 $2 $3 $4" = '--map-current-user --pid --mount-proc --kill-child' ]
    shift 4
    [ "$1" = /bin/bash ]
    if [ "$#" = 3 ]; then exit 0; fi
    exec "$@"`,
    { mode: 0o755 },
  )
  writeFileSync(
    `${dir}/pnpm`,
    `#!/bin/sh
    set -eu
    [ "$*" = 'test:e2e --no-cache' ]
    [ "$COREPACK_ENABLE_NETWORK" = 0 ]
    [ "$COREPACK_HOME" = "$PWD/tools" ]
    [ -z "\${NIGEL_TEST_DATABASE_URL:-}" ]
    [ "$NIGEL_TEST_PRIVATE_TMPDIR" = 1 ]
    [ ! -e "$NIGEL_CASE_STATES" ]
    mkdir "$HOME/first-use" "$TMPDIR/first-temp-use"
    echo private-trace >&2
    if mkdir first || mkdir second; then
      printf 'PFPPPPPPPPPPPPP' > "$NIGEL_CASE_STATES"
      exit 7
    fi
    printf 'PPPPPPPPPPPPPPP' > "$NIGEL_CASE_STATES"`,
    { mode: 0o755 },
  )
  const child = rehearse(dir)
  assert.equal(child.status, 1)
  assert.doesNotMatch(child.stdout + child.stderr, /private-trace/)
  assert.equal(child.stdout.trim().split('\n').length, 4, child.stderr)
  const [first, second, third, summary] = child.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.deepEqual([first.status, second.status, third.status], [7, 7, 0])
  assert.equal(first.scenarios.issue, 'PF')
  assert.equal(summary.firstFailure, 1)
  assert.equal(summary.projectedDailyMs, null)
  assert.equal(summary.command, 'pnpm test:e2e --no-cache')
  assert.deepEqual(summary.issues, [
    {
      title: 'Scheduled acceptance: issue case 2',
      evidence: [1, 2].map(
        (id) => `Run ${id} attempt 1 at ${summary.revision}`,
      ),
    },
  ])
  assert.deepEqual(summary.notifications, ['to11ai/nigel:investigate:1'])
})

test('a denied namespace stops the rehearsal before pnpm runs', (t) => {
  mkdirSync('.amp/in/orb-backup', { recursive: true })
  const dir = mkdtempSync(resolve('.amp/in/orb-backup/denied-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(`${dir}/unshare`, '#!/bin/sh\necho denied >&2\nexit 1', {
    mode: 0o755,
  })
  writeFileSync(`${dir}/pnpm`, '#!/bin/sh\n: > started', { mode: 0o755 })
  const child = rehearse(dir)
  assert.equal(existsSync(`${dir}/started`), false)
  assert.equal(child.status, 1)
  assert.match(child.stderr, /denied/)
  assert.equal(child.stdout, '')
})
