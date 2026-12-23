import assert from 'node:assert/strict'
import { lstatSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { scenarios } from '../packages/engine/test/e2e/scenarios.ts'
import { engine, graph } from './affected-graph.ts'
import { checkout } from './checkout.ts'
import { type DatabaseCase, databaseTiers } from './database-inventory.ts'
import { impact } from './extended.ts'

function reviewedFiles(base: string, tests: string[]) {
  const inventory = JSON.parse(readFileSync(0, 'utf8'))
  assert(inventory.revision === base && inventory.database?.complete === true)
  assert(
    Array.isArray(inventory.cases) &&
      new Set(inventory.cases).size === inventory.cases.length,
  )
  const projects = new Map<string, string>()
  const database: DatabaseCase[] = []
  for (const id of inventory.cases) {
    assert(typeof id === 'string')
    const match = /^(pure|database): (test\/.+?\.test\.ts) > (.+)$/s.exec(id)
    if (!match) continue
    const [, projectName, file, name] = match
    assert(projectName && file && name)
    assert(!projects.has(file) || projects.get(file) === projectName)
    projects.set(file, projectName)
    if (projectName === 'database')
      database.push({ projectName, file: resolve(engine, file), name })
  }
  assert.deepEqual([...projects.keys()].sort(), tests)
  const { files, review } = databaseTiers(database)
  assert(review?.complete)
  return files
}

const { git, env } = checkout()
env.GIT_NO_REPLACE_OBJECTS = '1'
env.GIT_NO_LAZY_FETCH = '1'
const { BASE: base, HEAD_SHA: head, GITHUB_EVENT_NAME: event } = env
const [commit, tree, first, second, extra] = git(
  'show',
  '-s',
  '--format=%H %T %P',
  'HEAD',
)
  .trim()
  .split(' ')
assert(commit && tree && base && head && /^[a-f0-9]{40}$/.test(base))
assert.equal(commit, env.GITHUB_SHA)
assert.equal(tree, env.TREE)
assert.equal(env.GITHUB_RUN_ATTEMPT, '1')
assert.equal(git('rev-parse', '--show-toplevel'), `${process.cwd()}\n`)
assert.equal(git('status', '--porcelain', '--untracked-files=all'), '')
assert.equal(git('cat-file', '-t', base).trim(), 'commit')
if (event === 'pull_request') {
  assert.equal(first, base)
  assert.equal(second, head)
  assert(!extra)
  assert.equal(git('cat-file', '-t', head).trim(), 'commit')
  assert(env.FORCED === 'true' || env.FORCED === 'false')
} else {
  assert.equal(event, 'push')
  assert.equal(head, commit)
}
const forced = env.FORCED === 'true'
const diff = git(
  'diff',
  '--no-renames',
  '--name-status',
  '-z',
  base,
  commit,
  '--',
)
  .split('\0')
  .slice(0, -1)
const changed = diff.filter((_, i) => i % 2 === 1)
// Why only these documents: the guards read them. Other files can feed
// tests outside the graph, such as the design table read by store/defaults.
const edits = changed.filter(
  (path) => !['README.md', 'AGENTS.md', 'SECURITY.md'].includes(path),
)
const files = git('ls-tree', '-r', '--name-only', '-z', commit, '--', engine)
  .split('\0')
  .map((file) => file.slice(engine.length + 1))
  .filter((file) => /^(src|test)\/.*\.(ts|mjs)$/s.test(file))
// Why pin the reviewed Git blobs: these loaders resolve installed packages.
// A local load added on an earlier base would be invisible in this diff.
const externalLoaders = new Map([
  ['src/cli/up.ts', '497b7902510c5b6cab52cee490cea51e8f0f2f9f'],
  ['src/harness/claude-code.ts', 'e0b74342128d828650c3ca861ecfd9e9117a12a7'],
  [
    'src/local/postgres-installation.ts',
    '785f217f804ace9065620d004bc1b1a560dd1c95',
  ],
  ['test/helpers/collect.ts', '24237e2aed4b4fe11226358e7b81019c3029a0bc'],
  ['test/store/database.test.ts', 'fe6eb313b2807ec7b2b30fb749df87f9f6c55671'],
])
const uncertain: string[] = []
const { tests, paths, broaden, callers } = graph(edits, files, (file) => {
  const path = `${engine}/${file}`
  if (!lstatSync(path).isFile()) {
    uncertain.push(`Not a regular file: ${file}`)
    return ''
  }
  const text = readFileSync(path, 'utf8')
  if (
    (/\bcreateRequire\b/.test(text) &&
      externalLoaders.get(file) !==
        git('rev-parse', `${commit}:${path}`).trim()) ||
    /\brequire\s*\((?!\s*['"][^'"]+['"]\s*\))|\bimport\.meta\.glob\b|\b(?:import|require)\s*\/[*/]/.test(
      text,
    )
  )
    uncertain.push(`Unresolved dynamic dependency: ${file}`)
  return text
})
broaden.push(...uncertain)
assert(tests.length, 'No engine tests in this integration')
if (event === 'push') broaden.push('Main push')
if (!changed.length) broaden.push('Empty diff')
if (changed.some((path) => path.includes('\uFFFD')))
  broaden.push('Unknown path encoding')
if (diff.some((status, i) => i % 2 === 0 && status !== 'A' && status !== 'M'))
  broaden.push('Deletion, rename or type change')
if (
  edits.some(
    (path) => path.startsWith(`${engine}/test/`) && !path.endsWith('.test.ts'),
  )
)
  broaden.push('Shared test support')
let tiers: ReturnType<typeof reviewedFiles> | undefined
try {
  tiers = reviewedFiles(base, tests)
} catch {
  broaden.push('Missing, stale or incomplete base inventory')
}
// Why: Vitest runs these for the database project without an import from
// each test file, so a path into setup affects every database test.
const globalSetup = callers.includes('test/setup/database.ts')
const databaseSetup = globalSetup || callers.includes('test/setup/timing.ts')
const selected: string[] = []
const excluded: string[] = []
const reasons: Record<string, string> = {}
for (const file of tests) {
  const tier = tiers?.get(file)
  if (broaden.length) reasons[file] = 'full'
  else if (file.startsWith('test/guards/')) reasons[file] = 'guard'
  else if (tier === 'mandatory' || tier === 'scheduled')
    reasons[file] = tier === 'scheduled' ? 'media' : tier
  else if (paths[file]) reasons[file] = 'affected'
  else if (databaseSetup && tier === 'affected')
    reasons[file] = 'database setup'
  else {
    reasons[file] = 'no import path'
    excluded.push(file)
    continue
  }
  selected.push(file)
}
assert(selected.length, 'No selected engine tests')
console.log(
  JSON.stringify({
    advisory: true,
    required: 'pnpm check',
    event,
    commit,
    tree,
    base,
    head,
    forced,
    attempt: env.GITHUB_RUN_ATTEMPT,
    changed,
    paths,
    broaden,
    selected,
    excluded,
    reasons,
    mandatory: ['static', 'repository', 'smoke', 'crash'],
    extended:
      broaden.length || globalSetup
        ? {
            names: [...scenarios.keys()],
            reason: broaden.length ? 'full selection' : 'database setup',
          }
        : impact(changed, forced),
    early: excluded.length ? 'run subset' : 'defer to full projects',
  }),
)
