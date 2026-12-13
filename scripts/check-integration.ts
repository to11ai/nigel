import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  closeSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  isDeepStrictEqual,
  parseArgs,
  stripVTControlCharacters,
} from 'node:util'
import type { CheckReport } from './check-report.ts'

const { values, positionals } = parseArgs({
  options: {
    json: { type: 'boolean' },
    filter: { type: 'string' },
    optional: { type: 'boolean' },
  },
  allowPositionals: true,
})
const [base, head] = positionals
if (
  !base ||
  !head ||
  positionals.length !== 2 ||
  (values.optional && !values.filter) ||
  values.filter === ''
)
  throw Error(
    'Usage: node scripts/check-integration.ts BASE HEAD [--json] [--filter=package [--optional]]',
  )
const selection = values.filter
  ? [`--filter=${values.filter}`, ...(values.optional ? ['--optional'] : [])]
  : []

const env: NodeJS.ProcessEnv = {
  TURBO_FORCE: 'true',
  GIT_NO_LAZY_FETCH: '1',
  GIT_NO_REPLACE_OBJECTS: '1',
}
for (const key of [
  'PATH',
  'HOME',
  'SystemRoot',
  'USERPROFILE',
  'LOCALAPPDATA',
  'APPDATA',
  'TEMP',
  'TMP',
  'TMPDIR',
  'PNPM_HOME',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_ADDRESS',
  'LC_COLLATE',
  'LC_CTYPE',
  'LC_IDENTIFICATION',
  'LC_MEASUREMENT',
  'LC_MESSAGES',
  'LC_MONETARY',
  'LC_NAME',
  'LC_NUMERIC',
  'LC_PAPER',
  'LC_TELEPHONE',
  'LC_TIME',
  'TZ',
])
  env[key] = process.env[key]
const reports: Record<string, CheckReport & { tail?: string }> = {}
let tree: string | null = null
const format = `--object-format=${base.length === 40 ? 'sha1' : 'sha256'}`
const root = mkdtempSync(join(tmpdir(), 'integration-'))
const git = (...args: string[]) =>
  execFileSync('git', args, {
    cwd: root,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()

const windows = process.platform === 'win32'
let interrupted = false
async function run(
  cwd: string,
  command: string,
  args: string[],
  install = false,
) {
  const child = spawn(command, args, {
    cwd,
    env,
    detached: install && !windows,
    stdio: install
      ? ['ignore', 'pipe', 'pipe']
      : ['ignore', 'pipe', 'inherit', 'ipc'],
  })
  let stdout = ''
  for (const input of [child.stdout, child.stderr])
    input?.setEncoding('utf8').on('data', (chunk) => {
      stdout = install ? (stdout + chunk).slice(-4096) : stdout + chunk
    })
  function interrupt(signal: NodeJS.Signals) {
    interrupted = true
    if (!child.pid) return
    if (!install) {
      // Why: Windows would terminate the reporter before it can save evidence.
      if (child.connected) child.send(signal, () => {})
      return
    }
    if (!windows) {
      try {
        process.kill(-child.pid, signal)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      }
      return
    }
    if (child.exitCode !== null || child.signalCode !== null) return
    const stopped = spawnSync(
      `${env.SystemRoot}\\System32\\taskkill.exe`,
      ['/pid', String(child.pid), '/t', '/f'],
      { stdio: 'ignore' },
    )
    if (stopped.status !== 0) child.kill(signal)
  }
  const signals = ['SIGHUP', 'SIGINT', 'SIGTERM'] as const
  for (const signal of signals) process.on(signal, interrupt)
  try {
    const [status] = await once(child, 'close')
    return { status, stdout }
  } finally {
    for (const signal of signals) process.off(signal, interrupt)
  }
}

async function check(role: string, revision: string) {
  const cwd = join(root, `check-${role}`)
  // Why: linked worktrees would share local Git settings written by a check.
  git('init', '--quiet', format, cwd)
  git('-C', cwd, 'fetch', '--quiet', '--no-tags', root, revision)
  git('-C', cwd, 'checkout', '--quiet', '--detach', revision)
  mkdirSync(join(cwd, '.turbo'))
  const install = await run(
    cwd,
    windows ? 'cmd.exe' : 'pnpm',
    [
      ...(windows ? ['/d', '/s', '/c', 'pnpm'] : []),
      'install',
      '--frozen-lockfile',
      '--ignore-scripts',
    ],
    true,
  )
  if (interrupted) return 'inconclusive'
  if (install.status !== 0) throw Error(install.stdout || 'Install failed')
  const reporter = await run(cwd, process.execPath, [
    join(import.meta.dirname, 'check-report.ts'),
    '--json',
    ...selection,
  ])
  if (!reporter.stdout) return 'inconclusive'
  const report: CheckReport = JSON.parse(reporter.stdout)
  if (report.evidence) {
    const log = readFileSync(join(cwd, report.evidence))
    mkdirSync('.turbo', { recursive: true })
    writeFileSync(report.evidence, log, { flag: 'wx', mode: 0o600 })
    if (report.status !== 'passed')
      reports[role] = {
        ...report,
        tail: stripVTControlCharacters(log.toString()).trimEnd().slice(-4096),
      }
  }
  reports[role] ??= report
  if (
    interrupted ||
    report.revision !== revision ||
    reporter.status !== (report.status === 'passed' ? 0 : 1)
  )
    return 'inconclusive'
  return report.status === 'incomplete' ? 'inconclusive' : report.status
}

function compare(initial: string, other?: string) {
  for (const [role, report] of Object.entries(reports))
    writeFileSync(join(root, `${role}.json`), JSON.stringify(report))
  const run = spawnSync(
    process.execPath,
    [
      join(import.meta.dirname, 'classify.ts'),
      `${initial}.json`,
      'base.json',
      '--json',
      ...(other ? ['--other', `${other}.json`] : []),
    ],
    { cwd: root, env, encoding: 'utf8' },
  )
  if (run.error) throw run.error
  if (run.signal) return 'inconclusive'
  if (run.status !== 1 || !run.stdout.trim())
    throw Error(run.stderr || 'Missing classifier result')
  return JSON.parse(run.stdout).classification as string
}

async function verify(base: string, head: string) {
  if (![base, head].every((id) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id)))
    return 'inconclusive'
  for (const id of [base, head]) {
    const commit = spawnSync(
      'git',
      ['rev-parse', '--verify', `${id}^{commit}`],
      { env, encoding: 'utf8' },
    )
    if (commit.error) throw commit.error
    if (commit.status !== 0 || commit.stdout.trim() !== id)
      return 'inconclusive'
  }
  git('init', '--quiet', format)
  const source = git('-C', process.cwd(), 'rev-parse', '--show-toplevel')
  git('fetch', '--quiet', '--no-tags', source, base, head)
  const common = spawnSync('git', ['merge-base', base, head], {
    cwd: root,
    env,
    encoding: 'utf8',
  })
  if (common.status === 1) return 'inconclusive'
  if (common.status !== 0) throw common.error ?? Error(common.stderr)
  const ancestor = common.stdout.trim()
  if (ancestor === head) return 'inconclusive'
  let integration = head
  if (ancestor === base) tree = git('rev-parse', `${head}^{tree}`)
  else {
    // Conflict lists can exceed the child process buffer. Keep the full list on disk.
    mkdirSync('.turbo', { recursive: true })
    const path = `.turbo/merge-${randomUUID()}.log`
    const fd = openSync(path, 'wx+', 0o600)
    try {
      const merge = spawnSync(
        'git',
        ['merge-tree', '--write-tree', base, head],
        { cwd: root, env, encoding: 'utf8', stdio: ['ignore', fd, 'pipe'] },
      )
      if (merge.status === 1) {
        evidence = path
        const tail = Buffer.alloc(16384)
        const length = readSync(
          fd,
          tail,
          0,
          tail.length,
          Math.max(0, fstatSync(fd).size - tail.length),
        )
        detail = stripVTControlCharacters(tail.toString('utf8', 0, length))
          .trimEnd()
          .slice(-4096)
        return 'conflict'
      }
      if (merge.status !== 0)
        throw (
          merge.error ??
          Error(merge.stderr || 'Cannot compute integration tree')
        )
      tree = readFileSync(path, 'utf8').trim()
    } finally {
      closeSync(fd)
      if (!evidence) rmSync(path)
    }
    integration = git(
      '-c',
      'user.name=nigel',
      '-c',
      'user.email=nigel@example.org',
      'commit-tree',
      tree,
      '-p',
      base,
      '-p',
      head,
      '-m',
      'Proposed integration',
    )
  }
  const revisions = { head, ...(integration !== head && { integration }), base }
  for (const [role, id] of Object.entries(revisions)) {
    const status = await check(role, id)
    if (status === 'inconclusive') return status
    if (
      status === 'infrastructure_error' &&
      (role !== 'base' ||
        !reports.base?.failedTasks.length ||
        reports.head?.status !== 'passed' ||
        (reports.integration && reports.integration.status !== 'passed'))
    )
      return status
  }
  if (
    Object.values(reports).some(
      (row) => !isDeepStrictEqual(row.tasks, reports.base?.tasks),
    )
  )
    return 'inconclusive'
  if (reports.integration?.status === 'failed')
    return compare('integration', 'head')
  if (reports.head?.status === 'failed') return compare('head')
  return reports.head?.status ?? 'inconclusive'
}

let classification: string
let retryable = false
let detail: string | undefined
let evidence: string | undefined
try {
  classification = await verify(base, head)
} catch (error) {
  classification = 'infrastructure_error'
  // Only a temporary failure to start a process before checks began is safe.
  const fault = error as NodeJS.ErrnoException
  retryable =
    fault.code === 'EAGAIN' &&
    /^spawn(?:Sync)? /.test(fault.syscall ?? '') &&
    Object.keys(reports).length === 0
  detail = String(error)
} finally {
  rmSync(root, { recursive: true, force: true })
}
const result = {
  classification,
  base,
  head,
  tree,
  reports,
  detail,
  evidence,
  retryable,
  selection,
}
if (values.json) console.log(JSON.stringify(result))
else {
  console.log(
    `${classification}\nBase: ${base}\nHead: ${head}\nIntegration tree: ${tree ?? 'unavailable'}`,
  )
  if (detail) console.log(detail)
  if (evidence) console.log(`Evidence: ${evidence}`)
  if (retryable) console.log('Safe to retry')
  for (const [role, row] of Object.entries(reports))
    console.log(
      `${role} ${row.status} at ${row.revision}: ${row.observed}\nReproduce: ${row.reproducer}\nEvidence: ${row.evidence ?? 'unavailable'}\n${row.tail ?? ''}`,
    )
}
process.exitCode = classification === 'passed' ? 0 : 1
