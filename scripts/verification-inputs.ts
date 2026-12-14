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
  'biome.json',
  'biome.jsonc',
  '.biome.json',
  '.biome.jsonc',
  'turbo.json',
  'turbo.jsonc',
  'tsconfig.json',
  'vitest.config.ts',
])

function git(args: string[], input?: string) {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
    input,
    stdio: ['pipe', 'pipe', 'ignore'],
    maxBuffer: 4 * 1024 * 1024,
    timeout: 10000,
  })
}

function inventory(id: string) {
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
    // Why: ls-tree stops at a link in place of a directory, including a parent of a root.
    if (
      !roots.some(
        (root) => path.startsWith(root) || root.startsWith(`${path}/`),
      ) &&
      !names.has(basename(path)) &&
      path !== 'docs/design/review-verdict.md'
    )
      continue
    const [mode, type, oid] = entry.slice(0, tab).split(' ')
    if (!mode || !oid || type !== 'blob' || files.has(path))
      throw new Error('Unsupported input')
    files.set(path, { mode, oid })
  }
  // Why: ls-tree can name a missing blob even when both trees agree.
  const ids = [...files.values()].map((file) => file.oid)
  const types = git(
    ['cat-file', '--batch-check=%(objecttype)'],
    ids.map((id) => `${id}\n`).join(''),
  )
  if (types.toString() !== 'blob\n'.repeat(ids.length))
    throw new Error('Incomplete inventory')
  return files
}

function compare(base: string, head: string) {
  const before = inventory(base)
  const after = inventory(head)
  const source = before.get(observer)
  if (
    source?.mode !== '100644' ||
    !git(['cat-file', 'blob', source.oid]).equals(
      readFileSync(import.meta.filename),
    )
  )
    throw new Error('Run the observer from the base')

  const paths = new Set([...before.keys(), ...after.keys()])
  const changes = []
  for (const path of [...paths].sort()) {
    const old = before.get(path) ?? null
    const current = after.get(path) ?? null
    if (old?.oid !== current?.oid || old?.mode !== current?.mode)
      changes.push({ path, old, new: current })
  }
  return { base, head, status: 'complete', changes }
}

try {
  const [base, head] = process.argv.slice(2)
  if (!base || !head || process.argv.length !== 4)
    throw new Error('Expected base and head')
  console.log(JSON.stringify(compare(base, head)))
} catch {
  console.log(JSON.stringify({ status: 'unknown' }))
  process.exitCode = 1
}
