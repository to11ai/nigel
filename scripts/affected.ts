import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { affected, engine } from './affected-graph.ts'
import { checkout } from './checkout.ts'
import { inventory } from './ci-trials.ts'
import { type DatabaseCase, databaseTiers } from './database-inventory.ts'

const [base, mode] = process.argv.slice(2)
const tiers = mode === '--database-tiers'
if (
  !base ||
  base.startsWith('-') ||
  (mode && mode !== '--compare' && mode !== '--early' && !tiers) ||
  process.argv.length > 4
)
  throw new Error(
    'Usage: pnpm test:affected BASE [--compare|--early|--database-tiers]',
  )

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
      env: {
        ...env,
        NIGEL_AFFECTED_RESULTS: resolve(output),
        NIGEL_AFFECTED_TIERS: tiers ? '1' : '0',
      },
    },
  )
  const ms = Math.round(performance.now() - start)
  const data: {
    ran: string[]
    excluded: string[]
    failures: string[]
    incomplete: boolean
    database?: DatabaseCase[]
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
    ran: data.ran,
    database: data.database ?? [],
    summary: {
      ms,
      status: result.status,
      cases: data.ran.length,
      excluded: data.excluded,
      incomplete,
      missing,
      failures: data.failures,
      output,
    },
  }
}

function resultsFolder() {
  mkdirSync('.amp/out', { recursive: true })
  return mkdtempSync('.amp/out/affected-')
}

function runSelection() {
  const folder = resultsFolder()
  const selectedRun = report.empty
    ? null
    : run(selected, `${folder}/selected.json`, selected).summary
  return { folder, selectedRun }
}

if (tiers) {
  const folder = resultsFolder()
  const full = run(tests, `${folder}/complete.json`, [])
  const completeRun = full.summary
  const { files, review } = databaseTiers(full.database)
  if (report.empty) broaden.push('No affected selection')
  for (const edit of changed)
    if (edit.startsWith(`${engine}/test/`) && !edit.endsWith('.test.ts'))
      broaden.push(`Shared test support: ${edit}`)
  if (!review?.complete || completeRun.incomplete)
    broaden.push('Incomplete full run or database inventory')
  const reasons: Record<string, string> = {}
  const deferred = new Set<string>()
  for (const file of tests) {
    const tier = files.get(file)
    if (broaden.length) reasons[file] = 'full'
    else if (tier === 'scheduled' || (tier === 'affected' && !paths[file])) {
      reasons[file] = tier === 'scheduled' ? tier : 'no import path'
      deferred.add(file)
    } else reasons[file] = tier ?? 'pure'
  }
  const keep = tests.filter((file) => !deferred.has(file))
  const candidate = run(
    keep,
    `${folder}/selected.json`,
    deferred.size ? keep : [],
  )
  const selectedRun = candidate.summary
  const expected = new Set<string>()
  const omitted: string[] = []
  for (const id of full.ran) {
    if (deferred.has(id.split('#')[0] ?? '')) omitted.push(id)
    else expected.add(id)
  }
  const differences = inventory(expected, candidate.ran)
  const misses = completeRun.failures.filter(
    (id) => !selectedRun.failures.includes(id),
  )
  const incomplete =
    report.empty ||
    !review?.complete ||
    completeRun.incomplete ||
    selectedRun.incomplete ||
    expected.size + omitted.length !== full.ran.length ||
    Object.values(differences).some((ids) => ids.length)
  const result = misses.length
    ? 'rejected'
    : incomplete
      ? 'inconclusive'
      : completeRun.status || selectedRun.status
        ? 'failed'
        : 'observed'
  console.log(
    JSON.stringify(
      {
        ...report,
        selected: keep,
        reasons,
        deferred: [...deferred],
        omitted,
        review,
        completeRun,
        selectedRun,
        differences,
        misses,
        result,
        incomplete,
        savedMs: incomplete ? null : completeRun.ms - selectedRun.ms,
        workMs: completeRun.ms + selectedRun.ms,
      },
      null,
      2,
    ),
  )
  if (result !== 'observed') process.exitCode = 1
} else if (mode === '--early') {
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
  const completeRun = run(tests, `${folder}/complete.json`, []).summary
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
