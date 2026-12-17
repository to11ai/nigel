import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual as same } from 'node:util'
import { recordProblem } from './attestation.ts'
import { checklistFor } from './factory-checklist.ts'
import { object, review, reviewBuild, selected } from './review.ts'

function compact(raw: string) {
  try {
    const value: unknown = JSON.parse(raw)
    if (object(value) && JSON.stringify(value) === raw) return value
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
}

function matchesReceipt(
  run: Record<string, unknown>,
  confirmed: unknown,
  settings: unknown,
  current: Record<string, unknown>,
) {
  const { available, id, report, ...receipt } = run
  if (!object(report) || !object(settings) || typeof report.source !== 'string')
    return false
  const limits = settings[report.source]
  return (
    object(limits) &&
    (limits.effort === 'medium' || limits.effort === 'high') &&
    typeof limits.maxPromptBytes === 'number' &&
    Number.isSafeInteger(limits.maxPromptBytes) &&
    limits.maxPromptBytes > 0 &&
    typeof limits.timeoutMs === 'number' &&
    Number.isSafeInteger(limits.timeoutMs) &&
    limits.timeoutMs > 0 &&
    limits.timeoutMs <= 2147483647 &&
    same(receipt, confirmed) &&
    same(receipt.settings, limits) &&
    receipt.promptVersion === current.base &&
    receipt.settingsVersion === current.base &&
    same(receipt.sourceAccess, {
      base: current.base,
      candidate: current.head,
    }) &&
    receipt.confirmedEffort ===
      (report.family === 'astra' ? limits.effort : null) &&
    typeof receipt.durationMs === 'number' &&
    Number.isSafeInteger(receipt.durationMs) &&
    receipt.durationMs >= 0 &&
    receipt.durationMs <= limits.timeoutMs
  )
}

export function deriveAttestation(raw: string) {
  const input = compact(raw.trim())
  if (!input) return
  const { trusted, execution, confirmation, file } = input
  if (
    !object(trusted) ||
    !object(execution) ||
    !object(confirmation) ||
    !object(file)
  )
    return
  const { identity, rules, plan, decision, current, evaluateSkills, models } =
    trusted
  if (
    !object(identity) ||
    !object(current) ||
    !object(decision) ||
    !object(models) ||
    typeof evaluateSkills !== 'boolean' ||
    typeof plan !== 'number' ||
    !Number.isSafeInteger(plan) ||
    plan < 0 ||
    typeof decision.visit !== 'number' ||
    !Number.isSafeInteger(decision.visit) ||
    decision.visit < 1 ||
    decision.gate !== (plan ? 'deviations' : 'confirm_without_plan')
  )
    return
  for (const source of [execution, confirmation]) {
    if (
      source.available !== true ||
      !same(source.identity, identity) ||
      !same(source.rules, rules) ||
      source.plan !== plan ||
      !same(source.decision, decision)
    )
      return
  }
  if (
    execution.ready !== true ||
    confirmation.approved !== true ||
    file.available !== true ||
    file.stage !== 'review_verdict' ||
    typeof file.findings !== 'string' ||
    confirmation.confirmed !==
      createHash('sha256').update(file.findings).digest('hex')
  )
    return

  const batch = compact(file.findings)
  const route = current.route
  if (
    !batch ||
    Object.keys(batch).length !== (route ? 5 : 4) ||
    !same(batch.current, current) ||
    !object(batch.reports) ||
    !same(batch.proposed, [])
  )
    return
  const { repository, target, pr, tree, ...build } = identity
  if (!same(build, reviewBuild(current)) || typeof tree !== 'string') return
  const { verdict, sources, findings } = review(batch)
  // Why: a passing verdict alone can still leave findings at the confirmation gate.
  if (verdict !== 'pass' || findings?.length !== 0 || !sources) return
  const roles = selected(current)
  if (!roles) return
  const receipts = batch.receipts
  if (
    route &&
    (!object(receipts) || Object.keys(receipts).length !== sources.length)
  )
    return
  const { check, evaluation, runs } = execution
  if (
    check !== 'passed' ||
    !object(evaluation) ||
    !same(evaluation, trusted.evaluation) ||
    !Array.isArray(runs)
  )
    return
  // Why: selection and skips belong to roles, but completion belongs to sessions.
  const checklist = checklistFor(roles, 0, evaluateSkills, {
    TREE: tree,
    CHECK: check,
    PLAN: String(plan),
    EVALUATION:
      typeof evaluation.status === 'string' ? evaluation.status : undefined,
    EVALUATION_REASON:
      typeof evaluation.reason === 'string' ? evaluation.reason : undefined,
    EVALUATION_ID:
      typeof evaluation.id === 'string' ? evaluation.id : undefined,
  })
  if (
    !checklist ||
    !same(checklist.evaluation, evaluation) ||
    !same(batch.checklist, { ...checklist, reviews: sources })
  )
    return

  if (
    runs.length !== sources.length ||
    Object.keys(batch.reports).length !== sources.length ||
    Object.keys(models).length !== sources.length
  )
    return
  const reviewers = []
  for (const id of sources) {
    const run: unknown = runs.find(
      (item) =>
        object(item) &&
        object(item.report) &&
        (route ? item.id : item.report.source) === id,
    )
    if (
      !object(run) ||
      run.available !== true ||
      run.status !== 'complete' ||
      !same(run.report, batch.reports[id]) ||
      run.model !== models[id] ||
      (object(receipts) &&
        !matchesReceipt(run, receipts[id], trusted.settings, current))
    )
      return
    reviewers.push({ id, model: run.model, findings: [] })
  }
  const { base, head, entry, round, approval } = build
  const skip = (id: string) => ({ id, status: 'skip', reason: 'not_selected' })
  const record = {
    ...(object(route)
      ? { version: 2, families: route.families }
      : { version: 1 }),
    result: 'pass',
    repository,
    target,
    pr,
    base,
    head,
    tree,
    entry,
    round,
    approval,
    requirements: current.requirements,
    rules,
    checks: [
      { id: 'suite', status: 'pass' },
      evaluateSkills ? { id: 'skills', status: 'pass' } : skip('skills'),
      ...checklist.skipped.map(({ source }) => skip(source)),
    ],
    reviewers,
    decision: {
      id: decision.id,
      actor: decision.actor,
      head,
      entry,
      round,
      plan: plan ? 'confirmed_with_plan' : 'confirmed_without_plan',
    },
  }
  if (!recordProblem(record)) return record
}

if (import.meta.main) {
  const record = deriveAttestation(readFileSync(0, 'utf8'))
  console.log(JSON.stringify(record ?? { status: 'incomplete' }))
  if (!record) process.exitCode = 1
}
