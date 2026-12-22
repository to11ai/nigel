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

// Why: pnpm exec and the installed controllers can create further groups.
// Collect their leaders while the ancestry still points to this repeat.
function stopSuite(root: number) {
  const listing = spawnSync('/bin/ps', ['-e', '-o', 'pid=,ppid=,pgid='], {
    encoding: 'utf8',
    timeout: 5000,
  })
  const children = new Map<number, number[]>()
  const leaders = new Set([root])
  for (const line of (listing.stdout ?? '').trim().split('\n')) {
    const [pid, parent, group] = line.trim().split(/\s+/).map(Number)
    if (!pid || !parent) continue
    if (pid === group) leaders.add(pid)
    const siblings = children.get(parent) ?? []
    siblings.push(pid)
    children.set(parent, siblings)
  }
  const tree = new Set([root])
  for (const pid of tree) {
    for (const child of children.get(pid) ?? []) tree.add(child)
    if (!leaders.has(pid)) continue
    try {
      process.kill(-pid, 'SIGKILL')
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ESRCH') throw cause
    }
  }
}

async function execute(repeat: number) {
  using temp = mkdtempDisposableSync(join(tmpdir(), 'repeat-'))
  const path = resolve(temp.path, 'states')
  const log = join(directory, `${repeat}.log`)
  const fd = openSync(log, 'wx', 0o600)
  const start = performance.now()
  try {
    const child = spawn('pnpm', args, {
      detached: true,
      env: {
        PATH: process.env.PATH,
        HOME: temp.path,
        TMPDIR: temp.path,
        CI: 'true',
        COREPACK_HOME: corepackHome,
        COREPACK_ENABLE_NETWORK: '0',
        PNPM_CONFIG_PM_ON_FAIL: 'error',
        PNPM_CONFIG_OFFLINE: 'true',
        NIGEL_CASE_STATES: path,
      },
      stdio: ['ignore', fd, fd],
    })
    let error: string | undefined
    child.on('error', (cause: NodeJS.ErrnoException) => {
      error = cause.code ?? 'spawn'
    })
    const deadline = setTimeout(() => {
      error = 'ETIMEDOUT'
      if (child.pid) stopSuite(child.pid)
    }, 600_000)
    const signals = ['SIGHUP', 'SIGINT', 'SIGTERM'] as const
    function interrupt(signal: NodeJS.Signals) {
      if (child.pid) stopSuite(child.pid)
      process.kill(process.pid, signal)
    }
    for (const signal of signals) process.once(signal, interrupt)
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
