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

function matchingRule(path: string, rules: string[]) {
  return rules.find((rule) =>
    rule.endsWith('/') ? path.startsWith(rule) : path === rule,
  )
}

// Why: Git samples only the beginning of a blob for zero bytes. Scan both sides
// before accepting a small change or sending a patch. The batch headers and separators contain no zero bytes.
async function containsZero(
  blobs: { path: string | undefined; id: string }[],
  exclude = new Set<string>(),
) {
  const ids = new Set<string>()
  for (const { path, id } of blobs)
    if (path === undefined || !exclude.has(path)) ids.add(id)
  if (!ids.size) return false
  const child = spawn('git', ['--no-replace-objects', 'cat-file', '--batch'])
  const closed = once(child, 'close')
  child.stdin.end(`${[...ids].join('\n')}\n`)
  let found = false
  for await (const chunk of child.stdout) {
    if (chunk.includes(0)) found = true
  }
  if ((await closed)[0] !== 0) throw new Error('Cannot read changed blobs')
  return found
}

export function baseText(base: string, path: string) {
  return git('cat-file', 'blob', `${base}:${path}`)
}

export function requireBaseScript(base: string, file: string, path: string) {
  if (baseText(base, path) !== readFileSync(file, 'utf8'))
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
  const { blobs, matches, ...report } = await changes(mergeBase, head, rules)
  return { report: { base, head, mergeBase, ...report }, blobs, matches }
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

export async function patch(
  { report, blobs }: Awaited<ReturnType<typeof measure>>,
  supplemental?: { exclude: string[] },
) {
  const { mergeBase, head, small } = report
  const exclude = new Set(supplemental?.exclude)
  if (
    report.files.some(
      (file) =>
        file.additions === null && (file.pathHex || !exclude.has(file.path)),
    ) ||
    (!small && (await containsZero(blobs, exclude)))
  )
    throw new Error('Binary change')
  const bytes = execFileSync(
    'git',
    [
      ...diff(mergeBase),
      '--patch',
      ...(supplemental ? ['--full-index'] : []),
      '--no-color',
      '--submodule=short',
      mergeBase,
      head,
      '--',
      ...[...exclude].map((path) => `:(top,exclude,literal)${path}`),
    ],
    { env, maxBuffer: 16 * 1024 * 1024 },
  )
  return new TextDecoder('utf8', { fatal: true }).decode(bytes)
}

// Why: Git quotes patch paths. The same ordered, no-renames diff supplies
// raw names, with one name for both headers of a file type change.
export function changedLines(change: string, files: { path: string }[]) {
  const ranges: { path: string; side: string; line: number; end: number }[] = []
  let file = -1
  let header = ''
  let old = 0
  let next = 0
  let inHunk = false
  for (const [row] of change.matchAll(/[^\n]*\n/g)) {
    if (row.startsWith('diff --git ')) {
      if (row !== header) file++
      header = row
      inHunk = false
      continue
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row)
    if (hunk) {
      old = Number(hunk[1])
      next = Number(hunk[2])
      inHunk = true
    } else if (inHunk && (row[0] === ' ' || row === '\n')) {
      old++
      next++
    } else if (inHunk && (row[0] === '-' || row[0] === '+')) {
      const path = files[file]?.path
      if (!path) throw new Error('Missing measured path')
      const side = row[0] === '-' ? 'old' : 'new'
      const line = side === 'old' ? old++ : next++
      const last = ranges.at(-1)
      if (last?.path === path && last.side === side && last.end + 1 === line)
        last.end = line
      else ranges.push({ path, side, line, end: line })
    }
  }
  if (file + 1 !== files.length)
    throw new Error('Patch differs from measurement')
  return ranges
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
  const blobs = []
  let additions = 0
  let deletions = 0
  const files = []
  const sensitive = []
  const records = diffRecords(mergeBase, head)
  for await (const row of records) {
    // Each raw mode record has one path without rename detection. The numstat records repeat it.
    if (row.indexOf(':') === 0) {
      const record = row.toString('ascii')
      if (!/^:(000000|100644|100755) (000000|100644|100755) /.test(record))
        regular = false
      const name = await records.next()
      if (name.done) throw new Error('Missing raw diff path')
      const path = isUtf8(name.value) ? name.value.toString('utf8') : undefined
      // Why: an excluded file and a reviewed file can share the same blob.
      for (const id of record.split(' ').slice(2, 4)) {
        if (!/^0+$/.test(id)) blobs.push({ path, id })
      }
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
    const unsafe = path
      .split(/[\\/]/)
      .some(
        (part) =>
          !part ||
          part === '.' ||
          part === '..' ||
          part.toLowerCase() === '.git',
      )
    const rule = unsafe
      ? 'unsafe path component'
      : rules.sensitiveNames.includes(basename(path))
        ? basename(path)
        : matchingRule(path, rules.sensitivePaths)
    if (rule) sensitive.push({ path, rule })
    const file = {
      path,
      pathHex,
      additions: added === '-' ? null : Number(added),
      deletions: deleted === '-' ? null : Number(deleted),
      security: !!rule,
    }
    additions += file.additions ?? 0
    deletions += file.deletions ?? 0
    files.push(file)
  }
  const security = sensitive.length > 0
  const paths = files.map((file) => file.path)
  function hits(...patterns: RegExp[]) {
    return paths.flatMap((path) => {
      const rule = patterns.find((pattern) => pattern.test(path))
      return rule ? [{ path, rule: rule.toString() }] : []
    })
  }
  const guidance = /(^|\/)(AGENTS|CLAUDE|SKILL)\.md$/
  const evaluation =
    /^(\.agents\/skills|\.claude\/skills|\.nigel\/(agents|skills)|evaluations|scripts\/review-prompts)\//
  const evaluateSkills = paths.some(
    (path) => guidance.test(path) || evaluation.test(path),
  )
  const ci = /^\.github\/(workflows|actions)\//
  const matches = {
    adversarial_review: hits(
      /^packages\/engine\/src\/(definition|engine|store|runs|runner|harness|sandbox)\//,
      /^(docs\/(user|operations)|examples)\/.*\.mdx?$/is,
      /^docs\/(video-converter|content-factory)\.mdx?$/i,
    ),
    ux_review: hits(/^packages\/engine\/(src\/(cli|api|local)|bin)\//),
    comment_review: hits(
      /\.mdx?$/i,
      /^(packages\/engine\/(src|test|bin)|scripts)\/.*\.(ts|tsx|mjs)$/s,
    ),
    ci_security_review: hits(ci),
    integrity_review: hits(
      ci,
      guidance,
      evaluation,
      /(^|\/)\.greptile(\/|$)/,
      /^(\.nigel|scripts|docs\/agents)\//,
    ),
  }
  const specialists = Object.entries(matches)
    .filter(([, paths]) => paths.length)
    .map(([source]) => source)
  const small =
    files.length > 0 &&
    regular &&
    !security &&
    additions + deletions <= rules.limit &&
    files.every(
      (file) =>
        !file.pathHex &&
        file.additions !== null &&
        matchingRule(file.path, rules.allowed),
    ) &&
    !(await containsZero(blobs))
  return {
    blobs,
    matches: { ...matches, security: sensitive },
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
  const measured = await measure(base, head)
  const patchAvailable = await patch(measured).then(
    () => true,
    () => false,
  )
  console.log(JSON.stringify({ ...measured.report, patchAvailable }))
}
