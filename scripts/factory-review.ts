import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { measure, patch, requireBaseScript } from './measure.ts'
import { reviewRules, reviewSource, riskPathsFor } from './review-source.ts'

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
    handoff.source !== `claude:${source}` ||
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
if (source && process.env.HANDOFF !== undefined) {
  const { templates, settings } = reviewRules(base, [source])
  write(
    'brief.json',
    JSON.stringify({
      promptVersion: base,
      settingsVersion: base,
      settings: settings[source],
      shared: templates.get('shared'),
      role: templates.get(source),
      specialists: measured.report.specialists,
      security: measured.report.security,
      riskPaths: riskPathsFor(measured.report.files),
    }),
  )
}

if (process.env.PATCH_AVAILABLE === 'false') {
  write('patch-unavailable.txt', 'No complete text patch. Report incomplete.')
  process.exit(0)
}
write('change.patch', await patch(measured))

// Why: the pinned harness offers Read but no file listing or text search.
const view = reviewSource(
  base,
  head,
  mergeBase,
  measured.report.files.map((file) => file.path),
  true,
)
write('context.json', JSON.stringify(view.context))
mkdirSync(join(workspace, 'source'))
const paths: string[] = []
const references = new Map<string, string[]>()
for (const tree of ['base', 'candidate'] as const) {
  for (const [path, body] of [
    ...view.files[tree],
    ...(view.binary?.[tree] ?? []),
  ]) {
    // Why: checking out candidate paths could install project instructions or hooks.
    const file = `source/${paths.length}.txt`
    write(file, body)
    const name = path.startsWith('\0') ? { pathHex: path.slice(1) } : { path }
    const encoding = view.binary?.[tree].has(path) ? 'hex' : undefined
    paths.push(JSON.stringify({ tree, ...name, file, encoding }))
    if (encoding) continue
    const words = body.match(/[A-Za-z_$][\w$]*/g)
    for (const word of new Set(words)) {
      const prefix = word.slice(0, 2).toLowerCase()
      const rows = references.get(prefix) ?? []
      rows.push(`${word}\t${file}`)
      references.set(prefix, rows)
    }
  }
}
write('paths.txt', paths.join('\n'))
mkdirSync(join(workspace, 'references'))
for (const [prefix, rows] of references)
  write(`references/${prefix}.txt`, rows.sort().join('\n'))
