import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { checklistFor } from './factory-checklist.ts'
import { changedLines, measure, patch, requireBaseScript } from './measure.ts'
import { object, requiredReviews, review, specialistSources } from './review.ts'
import { checkAnswers } from './review-answers.ts'

const {
  NIGEL_STAGE: stage,
  NIGEL_FILES: files,
  NIGEL_FILE_CATALOGUE: catalogue,
  NIGEL_TASK_ID: approval,
  BASE_COMMIT: base,
  HEAD_COMMIT: head,
  BUILD_ENTRY,
  BUILD_ROUND,
  MERGE_BASE,
  REQUIREMENTS,
  SECURITY_REQUIRED,
  RETURNING,
} = process.env
if (!stage || !files || !catalogue || !approval || !base || !head)
  throw Error('Missing review inputs')
requireBaseScript(base, import.meta.filename, 'scripts/factory-verdict.ts')
const inputs: { path: string; stage: string; available: boolean }[] =
  JSON.parse(readFileSync(catalogue, 'utf8'))

const read = (producer: string, path: string) => {
  const input = inputs.find((file) => file.path === path)
  if (!input?.available || input.stage !== producer) return
  try {
    return JSON.parse(readFileSync(join(files, path), 'utf8'))
  } catch (error) {
    if (
      !(error instanceof SyntaxError) &&
      (error as NodeJS.ErrnoException).code !== 'ENOENT'
    )
      throw error
  }
}

function previous() {
  const batch = read('review_verdict', 'findings.json')
  if (batch?.current?.approval !== approval) return
  const answers = read('answer', 'answers.json')
  return {
    current: batch.current,
    reports: batch.reports,
    followUps:
      process.env.FOLLOW_UPS_CONFIRMED === 'true' ? batch.proposed : [],
    answers,
    answerHead: head,
  }
}

function prepare(name: string) {
  const source = name === 'security' ? name : `${name}_review`
  const handoff = checkAnswers(previous(), source)
  writeFileSync(`${name}-handoff.json`, JSON.stringify(handoff ?? {}))
  return {
    valid: !!handoff && 'source' in handoff && handoff.source === source,
    visit: Number(process.env.VISIT),
  }
}

const verdictForBuild = async () => {
  const measured = await measure(base, head)
  if (measured.report.mergeBase !== MERGE_BASE)
    throw Error('Merge base changed')
  const securityRequired = SECURITY_REQUIRED === 'true'
  const input = RETURNING === 'true' ? previous() : undefined
  // Why: removing a triggering path can itself be the proposed correction.
  const specialists = [...measured.report.specialists]
  if (input) {
    const { findings } = review(input)
    if (!findings) return
    for (const { source } of findings)
      if (specialistSources.includes(source) && !specialists.includes(source))
        specialists.push(source)
  }
  const current = {
    approval,
    base,
    head,
    mergeBase: MERGE_BASE,
    promptVersion: base,
    entry: Number(BUILD_ENTRY),
    round: Number(BUILD_ROUND),
    changedLines: changedLines(await patch(measured), measured.report.files),
    securityRequired,
    specialists,
    requirements: REQUIREMENTS?.startsWith('requirements:')
      ? REQUIREMENTS.slice('requirements:'.length).split(',')
      : [],
  }
  const reports: Record<string, unknown> = {}
  const replies = []
  for (const source of requiredReviews(specialists, securityRequired)) {
    const report = read(source, `${source.replace('_review', '')}.json`)
    reports[source] = report
    if (report?.replies !== undefined) {
      if (!Array.isArray(report.replies)) return
      for (const reply of report.replies) {
        if (!object(reply) || reply.source !== source) return
        replies.push(reply)
      }
    }
  }
  if (RETURNING === 'true') {
    if (!input || checkAnswers({ ...input, replies })?.status !== 'complete')
      return
    if (
      input.current.head === head &&
      input.answers.items.some(
        (item: { disposition: string }) => item.disposition === 'fixed',
      )
    )
      return
  } else if (replies.length) return
  const {
    verdict,
    counts,
    findings,
    reason,
    sources: reviews,
  } = review({ current, reports })
  if (!findings) return { verdict, reason, sources: [] }
  const sources = [...new Set(findings.map((f) => f.source))]
  const proposed = findings
    .filter((f) => f.severity === 'medium' || f.severity === 'low')
    .map(({ source, id }) => ({
      source,
      id,
      reference: `${approval}/${BUILD_ENTRY}/${BUILD_ROUND}/${source}/${id}`,
    }))
  const checklist = checklistFor(
    reviews,
    findings.length,
    measured.report.evaluateSkills,
  )
  if (!checklist) return
  writeFileSync(
    'findings.json',
    JSON.stringify({ checklist, current, reports, proposed }),
  )
  return { verdict, counts, sources }
}

if (stage === 'review_verdict') {
  const result = await verdictForBuild()
  if (!result?.counts) writeFileSync('findings.json', '{}')
  console.log(JSON.stringify(result ?? { verdict: 'ask', sources: [] }))
} else console.log(JSON.stringify(prepare(stage.slice('prepare_'.length))))
