import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { basename } from 'node:path/posix'

const observer = 'scripts/verification-inputs.ts'
const roots = [
  '.github/',
  '.agents/',
  '.claude/',
  '.nigel/',
  'evaluations/',
  'scripts/',
  'docs/agents/',
  'patches/',
  'packages/engine/test/',
  'packages/engine/bin/',
]
const names = new Set([
  'AGENTS.md',
  'CLAUDE.md',
  'SKILL.md',
  'SECURITY.md',
  'CODEOWNERS',
  'action.yml',
  'action.yaml',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  '.npmrc',
  '.pnpmfile.cjs',
  '.pnpmfile.mjs',
  '.gitattributes',
  '.gitmodules',
  '.gitignore',
  '.ignore',
  'biome.json',
  'biome.jsonc',
  '.biome.json',
  '.biome.jsonc',
  'turbo.json',
  'turbo.jsonc',
  'tsconfig.json',
])
for (const extension of ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs']) {
  names.add(`vitest.config.${extension}`)
  names.add(`vite.config.${extension}`)
}

// Why: a hook can redirect Git to another checkout or supply missing objects.
const env = { ...process.env }
for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key]
env.GIT_NO_LAZY_FETCH = '1'

function git(args: string[], input?: string) {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    env,
    input,
    stdio: ['pipe', 'pipe', 'ignore'],
    maxBuffer: 4 * 1024 * 1024,
    timeout: 10000,
  })
}

function tree(id: string) {
  if (
    !/^[0-9a-f]{40}$/.test(id) ||
    git(['cat-file', '-t', id]).toString() !== 'commit\n'
  )
    throw new Error('Expected a local commit')
  const files = new Map<string, { mode: string; oid: string }>()
  const entries = new TextDecoder('utf8', { fatal: true })
    .decode(git(['ls-tree', '--full-tree', '-rz', id]))
    .split('\0')
  if (entries.pop() !== '') throw new Error('Incomplete tree')
  for (const entry of entries) {
    const tab = entry.indexOf('\t')
    const path = entry.slice(tab + 1)
    const [mode, , oid] = entry.slice(0, tab).split(' ')
    if (!mode || !oid || files.has(path) || path.length > 4096)
      throw new Error('Unsupported input')
    files.set(path, { mode, oid })
  }
  return files
}

export function inventory(paths: Set<string>) {
  const inputs = new Set<string>()
  // Why: ls-tree stops at a file or link replacing a directory. A rule on
  // either side identifies the parent that can hide it on the other side.
  function include(path: string) {
    if (paths.has(path)) inputs.add(path)
    for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1)) {
      const parent = path.slice(0, i)
      if (paths.has(parent)) inputs.add(parent)
    }
  }
  for (const root of roots) include(root)
  include('docs/design/implementation.md')
  include('docs/design/review-verdict.md')
  include('docs/internals/agent-access.md')
  include('docs/internals/effect.md')
  include('docs/internals/run-lifecycle.md')
  include('docs/internals/test-fixtures.md')
  include('docs/internals/transactions.md')
  include('docs/operations/attestation.example.json')
  include('docs/operations/attestation.md')
  include('docs/operations/ci.md')
  include('docs/operations/dependencies.md')
  include('docs/operations/local-restart.md')
  include('docs/operations/measurement.md')
  include('docs/operations/runner-timings.md')
  include('docs/operations/test-runs.md')
  include('docs/operations/upgrades.md')
  for (const path of paths) {
    if (
      path.split('/').includes('.greptile') ||
      names.has(basename(path)) ||
      roots.some((root) => path.startsWith(root))
    )
      include(path)
  }
  return [...inputs].sort()
}

function checkBlobs(ids: Set<string>) {
  // Why: ls-tree can name a missing blob even when both trees agree.
  const types = git(
    ['cat-file', '--batch-check=%(objecttype)'],
    [...ids].map((id) => `${id}\n`).join(''),
  )
  if (types.toString() !== 'blob\n'.repeat(ids.size))
    throw new Error('Incomplete inventory')
}

function compare(base: string, head: string) {
  const before = tree(base)
  const after = tree(head)
  const source = before.get(observer)
  if (
    !source ||
    !['100644', '100755'].includes(source.mode) ||
    !git(['cat-file', 'blob', source.oid]).equals(
      readFileSync(import.meta.filename),
    )
  )
    throw new Error('Run the observer from the base')

  const paths = inventory(new Set([...before.keys(), ...after.keys()]))
  const ids = new Set<string>()
  const changes = []
  for (const path of paths) {
    const old = before.get(path) ?? null
    const current = after.get(path) ?? null
    for (const file of [old, current]) {
      if (!file) continue
      if (!['100644', '100755', '120000'].includes(file.mode))
        throw new Error('Unsupported input mode')
      ids.add(file.oid)
    }
    if (old?.oid !== current?.oid || old?.mode !== current?.mode)
      changes.push({ path, old, new: current })
  }
  checkBlobs(ids)
  return { base, head, status: 'complete', changes }
}

if (import.meta.main)
  try {
    const [base, head] = process.argv.slice(2)
    if (!base || !head || process.argv.length !== 4)
      throw new Error('Expected base and head')
    console.log(JSON.stringify(compare(base, head)))
  } catch {
    console.log(JSON.stringify({ status: 'unknown' }))
    process.exitCode = 1
  }
