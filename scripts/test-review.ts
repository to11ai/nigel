import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'

const git = (...args: string[]) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
const base = git(
  'rev-parse',
  '--verify',
  '--end-of-options',
  `${process.argv[2] ?? 'origin/main'}^{tree}`,
).trim()
const diff = [
  'diff',
  '--no-renames',
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
]

for (const path of git(...diff, '--name-only', '-z', base, '--').split('\0')) {
  if (/\b(?:fixtures?|goldens?|__snapshots__|schemas)\b|\.snap$/i.test(path)) {
    console.log(
      `${path}: golden or fixture changed; explain the expected result`,
    )
  }
  if (!/(?:^|\/)(?:tests?\/|vitest\.config\.)|\.(?:test|spec)\./.test(path))
    continue
  if (path === 'packages/engine/test/guards/testing-baseline.json') {
    if (!existsSync(path)) continue
    const previous = new Set<string>(
      git('ls-tree', base, '--', path)
        ? JSON.parse(git('show', `${base}:${path}`))
        : [],
    )
    const current: string[] = JSON.parse(readFileSync(path, 'utf8'))
    const added = current.filter((site) => !previous.delete(site))
    if (added.length)
      console.log(
        `${path}: ${added.length} new or changed allowances require explicit approval`,
      )
    continue
  }
  const patch = git(...diff, '-U0', base, '--', `:(literal)${path}`)
  let before = 0
  let after = 0
  for (const line of patch.split('\n')) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line)
    if (hunk) {
      before = Number(hunk[1])
      after = Number(hunk[2])
      continue
    }
    if (!(before || after) || !/^[+-]/.test(line)) continue
    const removed = line.startsWith('-')
    const location = removed
      ? `${path}:${before++} (base)`
      : `${path}:${after++}`
    const warn = (message: string) => console.log(`${location}: ${message}`)
    if (removed && /^-\s*(?:\[.*\]|\{.*\}|['"`].*['"`]),\s*$/.test(line))
      warn('check for a removed table case')
    if (/^.\s*['"`]/.test(line)) continue
    // Consume the whole comment before treating apostrophes in it as quotes.
    const code = line.replace(/(\/\/.*)|`[^`]*`|'[^']*'|"[^"]*"/g, '$1')
    if (
      /\b(?:toMatchInlineSnapshot|toThrowErrorMatchingInlineSnapshot)\(/.test(
        line,
      )
    )
      warn('explain the inline golden change')
    if (removed && /\b(?:assert|expect)(?:\.|\s*\()/.test(line))
      warn('check removed or replaced')
    if (removed && /\b(?:it|test|describe)(?:\.\w+)*\s*\(/.test(line))
      warn('case removed or replaced')
    if (
      removed &&
      /\b(?:numRuns|cases|iterations|samples|runs|length|limit|count)\s*[:=]|<\s*\d|\.each\(|\bof\s*\[/i.test(
        line,
      )
    )
      warn('check for fewer generator cases')
    if (
      /\b(?:\w*timeout\w*|bound)\s*[:=(]|(?:^.\s*|\b(?:it|test)(?:\.\w+)*\(.*?,\s*|\},\s*)\d[\d_]*,?\s*\)?$/i.test(
        line,
      )
    )
      warn('check timeout or case bound')
    if (
      !removed &&
      /\.(?:skip|skipIf|todo|runIf)\b|\b(?:skip|todo)\s*:|\bx(?:it|test|describe)\(|\/\/\s*quarantine\b/i.test(
        code,
      )
    ) {
      warn('review skip or quarantine')
      const comment = code.match(/\/\/.*/)?.[0] ?? ''
      for (const field of ['owner', 'reason', 'exit condition']) {
        if (!new RegExp(`\\b${field}:\\s*[^;\\s]`, 'i').test(comment))
          warn(`missing ${field}`)
      }
    }
  }
}
