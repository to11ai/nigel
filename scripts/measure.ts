import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { basename } from 'node:path/posix'

function git(...args: string[]) {
  const bytes = execFileSync(
    'git',
    ['--no-replace-objects', '-c', 'core.attributesFile=/dev/null', ...args],
    { env: { ...process.env, GIT_ATTR_NOSYSTEM: '1' } },
  )
  return new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes)
}

function matches(path: string, rules: string[]) {
  return rules.some((rule) =>
    rule.endsWith('/') ? path.startsWith(rule) : path === rule,
  )
}

// Why: Git samples only the beginning of a blob for zero bytes. Scan both sides
// before accepting a small change. The batch headers and separators contain no zero bytes.
async function containsZero(blobs: Set<string>) {
  const child = spawn('git', ['--no-replace-objects', 'cat-file', '--batch'])
  const closed = once(child, 'close')
  child.stdin.end(`${[...blobs].join('\n')}\n`)
  let found = false
  for await (const chunk of child.stdout) {
    if (chunk.includes(0)) found = true
  }
  if ((await closed)[0] !== 0) throw new Error('Cannot read changed blobs')
  return found
}

async function measure(base: string, head: string) {
  for (const id of [base, head]) {
    if (
      !/^[a-f0-9]{40}$/.test(id) ||
      git('cat-file', '-t', id).trim() !== 'commit'
    )
      throw new Error('Expected a full commit id')
  }
  if (
    git('cat-file', 'blob', `${base}:scripts/measure.ts`) !==
    readFileSync(import.meta.filename, 'utf8')
  )
    throw new Error('Run scripts/measure.ts from the recorded base')
  const rules = JSON.parse(
    git('cat-file', 'blob', `${base}:scripts/measure.json`),
  )
  if (
    !Number.isSafeInteger(rules.limit) ||
    rules.limit < 0 ||
    ![rules.allowed, rules.sensitivePaths, rules.sensitiveNames].every(
      (list) =>
        Array.isArray(list) &&
        list.length &&
        list.every((rule) => typeof rule === 'string' && rule.length),
    )
  )
    throw new Error('Invalid measurement rules')
  const mergeBase = git('merge-base', '--all', base, head).trim()
  if (mergeBase.includes('\n')) throw new Error('Multiple merge bases')
  const diff = git(
    `--attr-source=${mergeBase}`,
    'diff',
    '--raw',
    '--no-abbrev',
    '--numstat',
    '-z',
    '--diff-algorithm=myers',
    '--no-renames',
    '--no-ext-diff',
    '--no-textconv',
    '--no-relative',
    '--ignore-submodules=none',
    mergeBase,
    head,
    '--',
  )
  // Git writes all mode records before the line counts. Each raw record has one path without rename detection.
  const rows = diff.split('\0').slice(0, -1)
  let i = 0
  let regular = true
  const blobs = new Set<string>()
  while (rows[i]?.startsWith(':')) {
    const record = rows[i] ?? ''
    if (!/^:(000000|100644|100755) (000000|100644|100755) /.test(record))
      regular = false
    for (const id of record.split(' ').slice(2, 4)) {
      if (!/^0+$/.test(id)) blobs.add(id)
    }
    i += 2
  }
  let additions = 0
  let deletions = 0
  const files = rows.slice(i).map((row) => {
    const [added, deleted, ...name] = row.split('\t')
    const path = name.join('\t')
    const security =
      rules.sensitiveNames.includes(basename(path)) ||
      matches(path, rules.sensitivePaths)
    if (added === '-')
      return { path, additions: null, deletions: null, security }
    additions += Number(added)
    deletions += Number(deleted)
    return {
      path,
      additions: Number(added),
      deletions: Number(deleted),
      security,
    }
  })
  const security = files.some((file) => file.security)
  const small =
    files.length > 0 &&
    regular &&
    !security &&
    additions + deletions <= rules.limit &&
    files.every(
      (file) => file.additions !== null && matches(file.path, rules.allowed),
    ) &&
    !(await containsZero(blobs))
  return { base, head, mergeBase, additions, deletions, small, security, files }
}

const [base, head] = process.argv.slice(2)
if (!base || !head) throw new Error('Expected base and head')
console.log(JSON.stringify(await measure(base, head)))
