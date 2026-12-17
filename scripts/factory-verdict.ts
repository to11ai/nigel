import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { checklistFor } from './factory-checklist.ts'
import { changedLines, measure, patch, requireBaseScript } from './measure.ts'
import {
  checkReport,
  object,
  requiredReviews,
  review,
  reviewRoute,
  specialistSources,
} from './review.ts'
import { checkAnswers } from './review-answers.ts'
import { modelFor, reviewRules, riskPathsFor } from './review-source.ts'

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
requireBaseScript(
  base,
  join(import.meta.dirname, 'review-answers.ts'),
  'scripts/review-answers.ts',
)
const inputs: { path: string; stage: string; available: boolean }[] =
  JSON.parse(readFileSync(catalogue, 'utf8'))

function json(path: string) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    if (
      !(error instanceof SyntaxError) &&
      (error as NodeJS.ErrnoException).code !== 'ENOENT'
    )
      throw error
  }
}

const read = (producer: string, path: string) => {
  const input = inputs.find((file) => file.path === path)
  if (input?.available && input.stage === producer)
    return json(join(files, path))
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
  const role = name === 'security' ? name : `${name}_review`
  const source = `claude:${role}`
  const input = previous()
  let handoff = checkAnswers(input, source)
  // Why: an Astra-only finding brings the stage back without exposing Astra's answer.
  if (input && !input.current.route?.families?.includes('claude')) {
    const { build, sources } = review(input)
    if (build && sources.includes(`astra:${role}`) && checkAnswers(input))
      handoff = { version: 2, ...build, answerHead: head, source, findings: [] }
  }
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
  if (measured.report.security && !securityRequired) return
  const root = process.argv[2]
  if (!root || !/^[\w-]+$/.test(approval)) return
  const evidence = json(join(root, `${approval}.json`))
  if (!object(evidence?.sessions)) return
  let riskPaths = riskPathsFor(measured.report.files)
  const input = RETURNING === 'true' ? previous() : undefined
  // Why: removing a triggering path can itself be the proposed correction.
  const specialists = [...measured.report.specialists]
  if (input) {
    const { findings } = review(input)
    if (!findings || !input.current.route) return
    if (!riskPaths.length) riskPaths = input.current.route.riskPaths
    for (const { source } of findings) {
      const role = source.split(':')[1]
      if (role === 'security' && !securityRequired) return
      if (
        role &&
        specialistSources.includes(role) &&
        !specialists.includes(role)
      )
        specialists.push(role)
    }
  }
  const retainBoth = input?.current.route.families.length === 2
  const route = reviewRoute(
    {
      builder: evidence.builder,
      reviewer: evidence.reviewer,
      riskPaths,
    },
    securityRequired,
    retainBoth,
  )
  if (!route) return
  const current = {
    route,
    retainBoth,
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
  const receipts: Record<string, unknown> = {}
  const replies = []
  const roles = requiredReviews(specialists, securityRequired)
  const { settings } = reviewRules(base, roles)
  for (const role of roles) {
    const native = read(role, `${role.replace('_review', '')}.json`)
    if (!object(native) || 'family' in native) return
    // Why: a same-family stage cannot clear inversion or silently lose a finding.
    if (!route.families.includes('claude')) {
      const checked = checkReport(current, role, native)
      if (
        typeof checked === 'string' ||
        checked.length ||
        native.replies !== undefined
      )
        return
    }
    for (const family of route.families) {
      const source = `${family}:${role}`
      const session = evidence.sessions[source]
      const limits = settings[role]
      if (
        !limits ||
        session?.status !== 'complete' ||
        session.promptVersion !== base ||
        session.settingsVersion !== base ||
        !isDeepStrictEqual(session.settings, limits) ||
        !isDeepStrictEqual(session.sourceAccess, { base, candidate: head }) ||
        session.model !== modelFor(family, role) ||
        session.confirmedEffort !==
          (family === 'astra' ? limits.effort : null) ||
        !Number.isSafeInteger(session.durationMs) ||
        session.durationMs < 0 ||
        session.durationMs > limits.timeoutMs
      )
        return
      const { report, ...receipt } = session
      if (
        family === 'claude' &&
        !isDeepStrictEqual(report, { ...native, family })
      )
        return
      receipts[source] = receipt
      reports[source] = report
      if (report?.replies === undefined) continue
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
  const sources = [...new Set(findings.map((f) => f.source.split(':')[1]))]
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
    JSON.stringify({ checklist, current, reports, receipts, proposed }),
  )
  return { verdict, counts, sources }
}

if (stage === 'review_verdict') {
  const result = await verdictForBuild()
  if (result?.counts) console.log(JSON.stringify(result))
  else {
    writeFileSync('findings.json', '{}')
    // Why: an incomplete round has no handoffs, but Claude alone cannot clear Security.
    console.log(
      JSON.stringify({
        verdict: 'ask',
        sources: [],
        reason: result?.reason,
        securityPending: SECURITY_REQUIRED === 'true',
      }),
    )
  }
} else console.log(JSON.stringify(prepare(stage.slice('prepare_'.length))))
