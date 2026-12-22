import { spawnSync } from 'node:child_process'
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  mkdtempSync,
  openSync,
  readFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  caseOutcomes,
  scenarios,
} from '../packages/engine/test/e2e/scenarios.ts'
import { checkout } from './checkout.ts'
import { investigations } from './investigations.ts'

const { git } = checkout()
const revision = git('rev-parse', 'HEAD').trim()
const dirty = git('status', '--porcelain').length > 0
const args = ['test:e2e', '--no-cache']
mkdirSync('.amp/out', { recursive: true })
const directory = mkdtempSync('.amp/out/rehearsal-')

// Each repeat models a distinct first attempt. Only the fake destination and
// the investigation journal survive between runs.
const issues: { title: string; evidence: string[] }[] = []
const notifications: string[] = []
const owners = new Map(
  [...scenarios.keys(), 'suite'].map((key) => [key, 'fake']),
)

async function investigate(id: number, outcomes: Record<string, string>) {
  const reporter = investigations({
    directory,
    owners,
    async get() {
      return {
        repository: { full_name: 'to11ai/nigel' },
        path: '.github/workflows/deterministic.yml',
        event: 'schedule',
        head_branch: 'main',
        head_sha: revision,
        id,
        run_attempt: 1,
        status: 'completed',
        conclusion: 'failure',
      }
    },
    async download() {
      return {
        repository: 'to11ai/nigel',
        runId: id,
        name: `deterministic-${id}-1`,
        report: {
          event: 'schedule',
          revision,
          attempt: 1,
          passed: false,
          scenarios: outcomes,
        },
      }
    },
    async post(path, { title, body }) {
      if (title) return { number: issues.push({ title, evidence: [body] }) }
      const issue = issues[Number(path.split('/').at(-2)) - 1]
      if (!issue) throw Error('Unknown fake issue')
      return { id: issue.evidence.push(body) }
    },
    async notify(_owner, _message, key) {
      notifications.push(key)
    },
  })
  const routed = await reporter.route(id, 1)
  if (!routed.length || routed.some((issue) => issue.notification !== 'sent'))
    throw Error('Incomplete fake delivery')
}

function execute(repeat: number) {
  using temp = mkdtempDisposableSync(join(tmpdir(), 'repeat-'))
  const path = resolve(temp.path, 'states')
  const log = join(directory, `${repeat}.log`)
  const fd = openSync(log, 'wx', 0o600)
  const start = performance.now()
  try {
    const { status, signal, error } = spawnSync('pnpm', args, {
      env: {
        PATH: process.env.PATH,
        HOME: temp.path,
        TMPDIR: temp.path,
        CI: 'true',
        COREPACK_ENABLE_NETWORK: '0',
        PNPM_CONFIG_PM_ON_FAIL: 'error',
        PNPM_CONFIG_OFFLINE: 'true',
        NIGEL_CASE_STATES: path,
      },
      timeout: 600_000,
      stdio: ['ignore', fd, fd],
    })
    const executionMs = Math.round(performance.now() - start)
    const { scenarios, completePass } = caseOutcomes(
      existsSync(path) ? readFileSync(path, 'utf8') : '',
    )
    const passed = !error && status === 0 && completePass
    return {
      repeat,
      revision,
      log,
      status,
      signal,
      error: error && 'code' in error ? error.code : undefined,
      executionMs,
      scenarios,
      passed,
    }
  } finally {
    closeSync(fd)
  }
}

const results = [1, 2, 3].map((repeat) => {
  const result = execute(repeat)
  console.log(JSON.stringify(result))
  return result
})
const failures = results.filter((result) => !result.passed)
for (const failure of failures)
  await investigate(failure.repeat, failure.scenarios)
const observedMs = results.reduce((sum, result) => sum + result.executionMs, 0)
console.log(
  JSON.stringify({
    directory,
    revision,
    dirty,
    platform: process.platform,
    node: process.version,
    command: `pnpm ${args.join(' ')}`,
    firstFailure: failures[0]?.repeat ?? null,
    issues,
    notifications,
    observedMs,
    projectedDailyMs: failures.length ? null : 4 * observedMs,
  }),
)
if (failures.length) process.exitCode = 1
