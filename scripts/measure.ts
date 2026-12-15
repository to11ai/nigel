import { isUtf8 } from 'node:buffer'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { basename } from 'node:path/posix'

const gitOptions = [
  '--no-replace-objects',
  '-c',
  'core.attributesFile=/dev/null',
  '-c',
  'core.bigFileThreshold=512m',
]
const env = { ...process.env, GIT_ATTR_NOSYSTEM: '1' }

function git(...args: string[]) {
  const bytes = execFileSync('git', [...gitOptions, ...args], { env })
  return new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes)
}

function matches(path: string, rules: string[]) {
  return rules.some((rule) =>
    rule.endsWith('/') ? path.startsWith(rule) : path === rule,
  )
}

// Why: Git samples only the beginning of a blob for zero bytes. Scan both sides
// before accepting a small change or sending a patch. The batch headers and separators contain no zero bytes.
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

export function requireBaseScript(base: string, file: string, path: string) {
  if (git('cat-file', 'blob', `${base}:${path}`) !== readFileSync(file, 'utf8'))
    throw new Error(`Run ${path} from the recorded base`)
}

export async function measure(base: string, head: string) {
  for (const id of [base, head]) {
    if (
      !/^[a-f0-9]{40}$/.test(id) ||
      git('cat-file', '-t', id).trim() !== 'commit'
    )
      throw new Error('Expected a full commit id')
  }
  requireBaseScript(base, import.meta.filename, 'scripts/measure.ts')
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
  const { blobs, ...report } = await changes(mergeBase, head, rules)
  return { report: { base, head, mergeBase, ...report }, blobs }
}

function diff(mergeBase: string) {
  return [
    ...gitOptions,
    `--attr-source=${mergeBase}`,
    'diff',
    '--diff-algorithm=myers',
    '--no-renames',
    '--no-ext-diff',
    '--no-textconv',
    '--no-relative',
    '--ignore-submodules=none',
  ]
}

export async function patch({
  report,
  blobs,
}: Awaited<ReturnType<typeof measure>>) {
  const { mergeBase, head, small } = report
  if (!small && (await containsZero(blobs))) throw new Error('Binary change')
  const bytes = execFileSync(
    'git',
    [
      ...diff(mergeBase),
      '--patch',
      '--no-color',
      '--submodule=short',
      mergeBase,
      head,
      '--',
    ],
    { env, maxBuffer: 16 * 1024 * 1024 },
  )
  return new TextDecoder('utf8', { fatal: true }).decode(bytes)
}

async function* diffRecords(mergeBase: string, head: string) {
  const child = spawn(
    'git',
    [
      ...diff(mergeBase),
      '--raw',
      '--no-abbrev',
      '--numstat',
      '-z',
      mergeBase,
      head,
      '--',
    ],
    { env, stdio: ['ignore', 'pipe', 'inherit'] },
  )
  const closed = once(child, 'close')
  let pending: Buffer = Buffer.alloc(0)
  for await (const chunk of child.stdout) {
    const bytes = pending.length
      ? Buffer.concat([pending, chunk])
      : (chunk as Buffer)
    let start = 0
    for (
      let end = bytes.indexOf(0);
      end !== -1;
      end = bytes.indexOf(0, start)
    ) {
      yield bytes.subarray(start, end)
      start = end + 1
    }
    pending = bytes.subarray(start)
  }
  if ((await closed)[0] !== 0 || pending.length)
    throw new Error('Incomplete Git diff')
}

async function changes(
  mergeBase: string,
  head: string,
  rules: {
    limit: number
    allowed: string[]
    sensitiveNames: string[]
    sensitivePaths: string[]
  },
) {
  let regular = true
  const blobs = new Set<string>()
  let additions = 0
  let deletions = 0
  const files = []
  const records = diffRecords(mergeBase, head)
  for await (const row of records) {
    // Each raw mode record has one path without rename detection. The numstat records repeat it.
    if (row.indexOf(':') === 0) {
      const record = row.toString('ascii')
      if (!/^:(000000|100644|100755) (000000|100644|100755) /.test(record))
        regular = false
      for (const id of record.split(' ').slice(2, 4)) {
        if (!/^0+$/.test(id)) blobs.add(id)
      }
      if ((await records.next()).done) throw new Error('Missing raw diff path')
      continue
    }
    const first = row.indexOf('\t')
    const second = row.indexOf('\t', first + 1)
    if (first < 1 || second <= first + 1)
      throw new Error('Invalid Git line counts')
    const added = row.toString('ascii', 0, first)
    const deleted = row.toString('ascii', first + 1, second)
    const name = row.subarray(second + 1)
    const path = name.toString('utf8')
    const pathHex = isUtf8(name) ? undefined : name.toString('hex')
    const security =
      path
        .split(/[\\/]/)
        .some(
          (part) =>
            !part ||
            part === '.' ||
            part === '..' ||
            part.toLowerCase() === '.git',
        ) ||
      rules.sensitiveNames.includes(basename(path)) ||
      matches(path, rules.sensitivePaths)
    const file = {
      path,
      pathHex,
      additions: added === '-' ? null : Number(added),
      deletions: deleted === '-' ? null : Number(deleted),
      security,
    }
    additions += file.additions ?? 0
    deletions += file.deletions ?? 0
    files.push(file)
  }
  const security = files.some((file) => file.security)
  const paths = files.map((file) => file.path)
  const touches = (pattern: RegExp) => paths.some((path) => pattern.test(path))
  const guidance = touches(/(^|\/)(AGENTS|CLAUDE|SKILL)\.md$/)
  const evaluateSkills =
    guidance ||
    touches(
      /^(\.agents\/skills|\.claude\/skills|\.nigel\/(agents|skills)|evaluations)\//,
    )
  const ci = touches(/^\.github\/(workflows|actions)\//)
  const specialists = []
  if (
    touches(
      /^packages\/engine\/src\/(definition|engine|store|runs|runner|harness|sandbox)\//,
    )
  )
    specialists.push('adversarial_review')
  if (touches(/^packages\/engine\/(src\/(cli|api|local)|bin)\//))
    specialists.push('ux_review')
  if (
    guidance ||
    touches(/^(packages\/engine\/(src|test|bin)|scripts)\/.*\.(ts|tsx|mjs)$/s)
  )
    specialists.push('comment_review')
  if (ci) specialists.push('ci_security_review')
  if (ci || evaluateSkills || touches(/^(\.nigel|scripts|docs\/agents)\//))
    specialists.push('integrity_review')
  const small =
    files.length > 0 &&
    regular &&
    !security &&
    additions + deletions <= rules.limit &&
    files.every(
      (file) =>
        !file.pathHex &&
        file.additions !== null &&
        matches(file.path, rules.allowed),
    ) &&
    !(await containsZero(blobs))
  return {
    blobs,
    additions,
    deletions,
    small,
    security,
    specialists,
    evaluateSkills,
    files,
  }
}

if (import.meta.main) {
  const [base, head] = process.argv.slice(2)
  if (!base || !head) throw new Error('Expected base and head')
  console.log(JSON.stringify((await measure(base, head)).report))
}
