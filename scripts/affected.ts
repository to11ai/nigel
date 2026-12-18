import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { affected, engine } from './affected-graph.ts'
import { checkout } from './checkout.ts'

const [base, mode] = process.argv.slice(2)
if (
  !base ||
  base.startsWith('-') ||
  (mode && mode !== '--compare' && mode !== '--early') ||
  process.argv.length > 4
)
  throw new Error('Usage: pnpm test:affected BASE [--compare|--early]')

const { git, env } = checkout()
const tree = git(
  'rev-parse',
  '--verify',
  '--end-of-options',
  `${base}^{tree}`,
).trim()
const changed = [
  ...git('diff', '--no-renames', '--name-only', '-z', tree, '--').split('\0'),
  ...git('ls-files', '--others', '--exclude-standard', '-z').split('\0'),
]
  .filter(Boolean)
  .sort()
const { tests, paths, broaden, selected } = affected(changed)
const report = {
  base,
  tree,
  changed,
  paths,
  guards: 'Include test/guards for every edit because they read files directly',
  broaden,
  selected,
  totalFiles: tests.length,
  empty: !selected.length,
  required: 'pnpm check',
}

function run(expected: string[], output: string, filters: string[]) {
  const reporter = resolve(
    import.meta.dirname,
    '../packages/engine/test/helpers/affected-reporter.ts',
  )
  const start = performance.now()
  const result = spawnSync(
    process.execPath,
    [
      'node_modules/vitest/vitest.mjs',
      'run',
      '--no-cache',
      '--reporter=default',
      `--reporter=${reporter}`,
      ...filters,
    ],
    {
      cwd: engine,
      stdio: ['ignore', 2, 2],
      env: { ...env, NIGEL_AFFECTED_RESULTS: resolve(output) },
    },
  )
  const ms = Math.round(performance.now() - start)
  const data: {
    ran: string[]
    excluded: string[]
    failures: string[]
    incomplete: boolean
  } = existsSync(output)
    ? JSON.parse(readFileSync(output, 'utf8'))
    : { ran: [], excluded: [], failures: [], incomplete: true }
  const files = new Set(data.ran.map((id) => id.split('#')[0]))
  const missing = expected.filter((file) => !files.has(file))
  const incomplete =
    data.incomplete ||
    missing.length > 0 ||
    files.size !== expected.length ||
    result.status !== (data.failures.length ? 1 : 0)
  return {
    ms,
    status: result.status,
    cases: data.ran.length,
    excluded: data.excluded,
    incomplete,
    missing,
    failures: data.failures,
    output,
  }
}

function runSelection() {
  mkdirSync('.amp/out', { recursive: true })
  const folder = mkdtempSync('.amp/out/affected-')
  const selectedRun = report.empty
    ? null
    : run(selected, `${folder}/selected.json`, selected)
  return { folder, selectedRun }
}

if (mode === '--early') {
  const counts = { selected: selected.length, total: tests.length }
  if (report.empty || selected.length === tests.length) {
    console.log(
      JSON.stringify({
        ...counts,
        result: report.empty ? 'empty' : 'covered by full projects',
      }),
    )
    if (report.empty) process.exitCode = 1
  } else {
    const { selectedRun } = runSelection()
    const result =
      !selectedRun || selectedRun.incomplete
        ? 'incomplete'
        : selectedRun.status === 0
          ? 'passed'
          : 'failed'
    console.log(JSON.stringify({ ...counts, result }))
    if (result !== 'passed') process.exitCode = 1
  }
} else if (mode === '--compare') {
  const { folder, selectedRun } = runSelection()
  const completeRun = run(tests, `${folder}/complete.json`, [])
  const misses = completeRun.failures.filter(
    (id) => !selectedRun?.failures.includes(id),
  )
  const savedMs =
    selectedRun && !selectedRun.incomplete && !completeRun.incomplete
      ? completeRun.ms - selectedRun.ms
      : null
  console.log(
    JSON.stringify(
      { ...report, selectedRun, completeRun, misses, savedMs },
      null,
      2,
    ),
  )
  if (savedMs === null || selectedRun?.status !== 0 || completeRun.status !== 0)
    process.exitCode = 1
} else {
  console.log(JSON.stringify(report, null, 2))
  if (report.empty) process.exitCode = 1
}
