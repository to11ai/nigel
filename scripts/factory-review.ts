import { isUtf8 } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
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

if (process.env.HANDOFF === 'false') {
  const files = process.env.NIGEL_FILES
  if (!source || !files) throw Error('Missing review workspace')
  // Why: optional selectors restore the last file even when preparation skipped.
  rmSync(join(files, `${source.replace('_review', '')}-handoff.json`), {
    force: true,
  })
} else if (process.env.HANDOFF === 'true') {
  const { NIGEL_FILES: files, NIGEL_FILE_CATALOGUE: metadata } = process.env
  if (!source || !files || !metadata) throw Error('Missing handoff inputs')
  const name = source.replace('_review', '')
  const path = `${name}-handoff.json`
  const catalogue = JSON.parse(readFileSync(metadata, 'utf8'))
  const input = catalogue.find((file: { path: string }) => file.path === path)
  if (!input?.available || input.stage !== `prepare_${name}`)
    throw Error('Missing handoff')
  const data = readFileSync(join(files, path), 'utf8')
  const handoff = JSON.parse(data)
  if (
    handoff.source !== source ||
    handoff.answerHead !== head ||
    handoff.approval !== approval
  )
    throw Error('Wrong handoff')
  write('handoff.json', data)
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
if (process.env.PATCH_AVAILABLE === 'false')
  write('patch-unavailable.txt', 'No complete text patch. Report incomplete.')
else write('change.patch', await patch(measured))

// Why: the pinned harness offers Read but no file listing or text search.
const names = execFileSync('git', ['grep', '--cached', '-Ilz', '.', '--'])
const paths: string[] = []
const references = new Map<string, string[]>()
let aliases = 0
let start = 0
while (start < names.length) {
  const end = names.indexOf(0, start)
  if (end === -1) throw Error('Unterminated Git path')
  const name = names.subarray(start, end)
  start = end + 1
  const valid = isUtf8(name)
  const path = valid ? `base/${name}` : `source-${aliases++}.txt`
  if (!valid) copyFileSync(name, join(workspace, path))
  const quoted = JSON.stringify(path)
  paths.push(valid ? quoted : `${quoted}\t${name.toString('hex')}`)
  const words = readFileSync(name, 'utf8').match(/[A-Za-z_$][\w$]*/g)
  for (const word of new Set(words)) {
    const prefix = word.slice(0, 2).toLowerCase()
    const rows = references.get(prefix) ?? []
    rows.push(`${word}\t${quoted}`)
    references.set(prefix, rows)
  }
}
write('paths.txt', paths.join('\n'))
mkdirSync(join(workspace, 'references'))
for (const [prefix, rows] of references)
  write(`references/${prefix}.txt`, rows.sort().join('\n'))
