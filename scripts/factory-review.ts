import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { measure, patch, requireBaseScript } from './measure.ts'

const {
  BASE_COMMIT: base,
  HEAD_COMMIT: head,
  MERGE_BASE: mergeBase,
  BUILD_ENTRY,
  BUILD_ROUND,
  NIGEL_TASK_ID: approval,
  NIGEL_STAGE: source,
} = process.env
if (!base || !head) throw Error('Expected a base and head')
const workspace = process.cwd()
process.chdir('base')
requireBaseScript(base, import.meta.filename, 'scripts/factory-review.ts')
const measured = await measure(base, head)
if (measured.report.mergeBase !== mergeBase) throw Error('Merge base changed')

function write(path: string, text: string) {
  writeFileSync(join(workspace, path), text, { flag: 'wx' })
}

write(
  'identity.json',
  JSON.stringify({
    version: 2,
    source,
    approval,
    base,
    head,
    mergeBase,
    promptVersion: base,
    entry: Number(BUILD_ENTRY),
    round: Number(BUILD_ROUND),
  }),
)
const change = await patch(measured).catch(() => undefined)
if (change === undefined)
  write('patch-unavailable.txt', 'No complete text patch. Report incomplete.')
else write('change.patch', change)

// Why: the pinned harness offers Read but no file listing or text search.
const paths = execFileSync('git', ['grep', '--cached', '-Ilz', '.', '--'], {
  encoding: 'utf8',
})
  .split('\0')
  .filter(Boolean)
write('paths.txt', paths.join('\n'))
const references = new Map<string, string[]>()
for (const path of paths) {
  const words = readFileSync(path, 'utf8').match(/[A-Za-z_$][\w$]*/g)
  for (const word of new Set(words)) {
    const prefix = word.slice(0, 2).toLowerCase()
    const rows = references.get(prefix) ?? []
    rows.push(`${word}\t${path}`)
    references.set(prefix, rows)
  }
}
mkdirSync(join(workspace, 'references'))
for (const [prefix, rows] of references)
  write(`references/${prefix}.txt`, rows.sort().join('\n'))
