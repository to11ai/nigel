import { execFileSync, spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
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

function check(role: string, revision: string) {
  const cwd = join(root, `check-${role}`)
  // Why: linked worktrees would share local Git settings written by a check.
  git('init', '--quiet', format, cwd)
  git('-C', cwd, 'fetch', '--quiet', '--no-tags', root, revision)
  git('-C', cwd, 'checkout', '--quiet', '--detach', revision)
  mkdirSync(join(cwd, '.turbo'))
  const windows = process.platform === 'win32'
  execFileSync(
    windows ? 'cmd.exe' : 'pnpm',
    [
      ...(windows ? ['/d', '/s', '/c', 'pnpm'] : []),
      'install',
      '--frozen-lockfile',
      '--ignore-scripts',
    ],
    { cwd, env, stdio: 'pipe' },
  )
  const run = spawnSync(
    process.execPath,
    [join(import.meta.dirname, 'check-report.ts'), '--json', ...selection],
    { cwd, env, encoding: 'utf8' },
  )
  if (run.error) throw run.error
  if (!run.stdout) return 'inconclusive'
  const report: CheckReport = JSON.parse(run.stdout)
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
    report.revision !== revision ||
    run.status !== (report.status === 'passed' ? 0 : 1)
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
  if (run.status !== 1 || !run.stdout) return 'inconclusive'
  return JSON.parse(run.stdout).classification as string
}

function verify(base: string, head: string) {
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
  git('init', '--quiet', '--bare', format)
  git('fetch', '--quiet', '--no-tags', resolve('.'), base, head)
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
    const merge = spawnSync('git', ['merge-tree', '--write-tree', base, head], {
      cwd: root,
      env,
      encoding: 'utf8',
    })
    if (merge.status === 1) {
      detail = merge.stdout.trim()
      return 'conflict'
    }
    if (merge.status !== 0)
      throw (
        merge.error ?? Error(merge.stderr || 'Cannot compute integration tree')
      )
    tree = merge.stdout.trim()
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
    const status = check(role, id)
    if (status === 'infrastructure_error' || status === 'inconclusive')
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
try {
  classification = verify(base, head)
} catch (error) {
  classification = 'infrastructure_error'
  // Only a temporary failure to start a process before checks began is safe.
  const fault = error as NodeJS.ErrnoException
  retryable =
    fault.code === 'EAGAIN' &&
    fault.syscall?.startsWith('spawnSync ') === true &&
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
  retryable,
  selection,
}
if (values.json) console.log(JSON.stringify(result))
else {
  console.log(
    `${classification}\nBase: ${base}\nHead: ${head}\nIntegration tree: ${tree ?? 'unavailable'}`,
  )
  if (detail) console.log(detail)
  if (retryable) console.log('Safe to retry')
  for (const [role, row] of Object.entries(reports))
    console.log(
      `${role} ${row.status} at ${row.revision}: ${row.observed}\nReproduce: ${row.reproducer}\nEvidence: ${row.evidence ?? 'unavailable'}\n${row.tail ?? ''}`,
    )
}
process.exitCode = classification === 'passed' ? 0 : 1
