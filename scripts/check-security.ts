import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { changedLines, measure, patch, requireBaseScript } from './measure.ts'
import { checkReport } from './review.ts'

const {
  BASE_COMMIT: base,
  HEAD_COMMIT: head,
  MERGE_BASE: mergeBase,
  BUILD_ENTRY,
  BUILD_ROUND,
  NIGEL_TASK_ID: approval,
  NIGEL_FILES: files,
  NIGEL_FILE_CATALOGUE: catalogue,
} = process.env
if (!base || !head || !files || !approval || !catalogue)
  throw Error('Missing review inputs')
requireBaseScript(base, import.meta.filename, 'scripts/check-security.ts')
const measured = await measure(base, head)
if (measured.report.mergeBase !== mergeBase) throw Error('Merge base changed')
const current = {
  base,
  head,
  mergeBase,
  approval,
  promptVersion: base,
  entry: Number(BUILD_ENTRY),
  round: Number(BUILD_ROUND),
  changedLines: changedLines(await patch(measured), measured.report.files),
}
const inputs: { path: string; stage: string; available: boolean }[] =
  JSON.parse(readFileSync(catalogue, 'utf8'))
const file = inputs.find(({ path }) => path === 'security.json')
let report: unknown
try {
  if (file?.stage === 'security' && file.available)
    report = JSON.parse(readFileSync(join(files, file.path), 'utf8'))
} catch (error) {
  if (
    !(error instanceof SyntaxError) &&
    (error as NodeJS.ErrnoException).code !== 'ENOENT'
  )
    throw error
}
const findings = checkReport(current, 'security', report)
const valid = Array.isArray(findings)
console.log(
  JSON.stringify({
    valid,
    pending: !valid || findings.length > 0,
    review: Number(process.env.REVIEW),
  }),
)
