import { spawn, spawnSync } from 'node:child_process'
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  mkdtempSync,
  openSync,
  readFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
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
const isolation = [
  '--map-current-user',
  '--pid',
  '--mount-proc',
  '--kill-child',
  '/bin/bash',
  '-c',
]
const probe = spawnSync('unshare', [...isolation, '[[ $$ == 1 ]]'], {
  env: { PATH: process.env.PATH },
  stdio: ['ignore', 'ignore', 'inherit'],
  timeout: 5000,
  killSignal: 'SIGKILL',
})
if (probe.status !== 0) {
  console.error(
    'Rehearsal requires Linux unshare, unprivileged namespaces and Bash.',
    probe.error?.message ?? '',
  )
  process.exit(1)
}
// Why: a Corepack shim needs the preinstalled pnpm even with a fresh HOME.
const corepackHome =
  process.env.COREPACK_HOME ??
  join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'node/corepack')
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

let interrupted: NodeJS.Signals | undefined
async function execute(repeat: number) {
  using temp = mkdtempDisposableSync(join(tmpdir(), 'repeat-'))
  const path = resolve(temp.path, 'states')
  const log = join(directory, `${repeat}.log`)
  const fd = openSync(log, 'wx', 0o600)
  const start = performance.now()
  try {
    // Why: Bash must stay PID 1 to reap orphans during the crash cases.
    // Keep descriptor 3 in Bash so close waits for it even if unshare dies.
    const child = spawn(
      'unshare',
      [...isolation, '"$@" 3>&- & wait "$!"', 'bash', 'pnpm', ...args],
      {
        detached: true,
        env: {
          PATH: process.env.PATH,
          HOME: temp.path,
          TMPDIR: temp.path,
          NIGEL_TEST_PRIVATE_TMPDIR: '1',
          CI: 'true',
          COREPACK_HOME: corepackHome,
          COREPACK_ENABLE_NETWORK: '0',
          PNPM_CONFIG_PM_ON_FAIL: 'error',
          PNPM_CONFIG_OFFLINE: 'true',
          NIGEL_CASE_STATES: path,
        },
        stdio: ['ignore', fd, fd, 'pipe'],
      },
    )
    let error: string | undefined
    child.on('error', (cause: NodeJS.ErrnoException) => {
      error = cause.code ?? 'spawn'
    })
    function stop() {
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL')
    }
    const deadline = setTimeout(() => {
      error = 'ETIMEDOUT'
      stop()
    }, 600_000)
    const signals = ['SIGHUP', 'SIGINT', 'SIGTERM'] as const
    function interrupt(signal: NodeJS.Signals) {
      interrupted ??= signal
      stop()
    }
    for (const signal of signals) process.on(signal, interrupt)
    await new Promise<void>((resolve) => child.once('close', () => resolve()))
    clearTimeout(deadline)
    for (const signal of signals) process.off(signal, interrupt)
    const { exitCode: status, signalCode: signal } = child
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
      error,
      executionMs,
      scenarios,
      passed,
    }
  } finally {
    closeSync(fd)
  }
}

const results = []
for (const repeat of [1, 2, 3]) {
  const result = await execute(repeat)
  if (interrupted) {
    process.kill(process.pid, interrupted)
    process.exit(1)
  }
  console.log(JSON.stringify(result))
  results.push(result)
}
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
