import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
} from 'node:fs'
import { posix, resolve, sep } from 'node:path'
import { importsOf } from '../packages/engine/test/guards/source.ts'

const engine = 'packages/engine'
const [base, mode] = process.argv.slice(2)
if (
  !base ||
  base.startsWith('-') ||
  (mode && mode !== '--compare') ||
  process.argv.length > 4
)
  throw new Error('Usage: pnpm test:affected BASE [--compare]')

const env = { ...process.env }
function git(...args: string[]) {
  return execFileSync('git', args, { encoding: 'utf8', env })
}
// Why: a hook can point Git at another checkout while Vitest reads this one.
const local = new Set(git('rev-parse', '--local-env-vars').split(/\r?\n/))
for (const key of Object.keys(env))
  if (local.has(key.toUpperCase())) delete env[key]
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
const files = new Set(
  globSync(['src/**/*.ts', 'test/**/*.ts', 'src/**/*.mjs'], {
    cwd: engine,
  }).map((file) => file.split(sep).join('/')),
)
const tests = [...files]
  .filter((file) => file.startsWith('test/') && file.endsWith('.test.ts'))
  .sort()
const broaden: string[] = []
const reverse = new Map<string, string[]>()
for (const file of files) {
  const text = readFileSync(`${engine}/${file}`, 'utf8')
  if (
    changed.length &&
    !file.startsWith('test/guards/') &&
    /\bimport\s*\((?!\s*['"][^'"]+['"]\s*\))/.test(text)
  )
    broaden.push(`Unresolved dynamic import: ${file}`)
  for (const { specifier } of importsOf(text)) {
    if (!specifier.startsWith('.')) continue
    const dependency = posix.join(posix.dirname(file), specifier)
    const users = reverse.get(dependency) ?? []
    users.push(file)
    reverse.set(dependency, users)
  }
}

const paths: Record<string, string[]> = {}
for (const edit of changed) {
  const start = edit.slice(engine.length + 1)
  if (
    !edit.startsWith(`${engine}/`) ||
    !files.has(start) ||
    start.startsWith('test/setup/') ||
    start.startsWith('test/fixtures/') ||
    start.startsWith('src/store/migrations/')
  ) {
    broaden.push(`Shared, missing or unknown input: ${edit}`)
    continue
  }
  const seen = new Map([[start, [start]]])
  for (const [file, path] of seen) {
    for (const user of reverse.get(file) ?? []) {
      if (!seen.has(user)) seen.set(user, [...path, user])
    }
  }
  const affected = tests.filter((test) => seen.has(test))
  if (!affected.length) broaden.push(`No importing test: ${edit}`)
  for (const test of affected) paths[test] ??= seen.get(test) ?? []
}
// Guards read files directly, including modules they never import.
const selected = tests.filter(
  (test) =>
    broaden.length ||
    paths[test] ||
    (changed.length && test.startsWith('test/guards/')),
)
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

if (mode === '--compare') {
  mkdirSync('.amp/out', { recursive: true })
  const folder = mkdtempSync('.amp/out/affected-')
  const selectedRun = report.empty
    ? null
    : run(selected, `${folder}/selected.json`, selected)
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
