import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual as same } from 'node:util'
import { recordProblem } from './attestation.ts'
import { checklistFor } from './factory-checklist.ts'
import { object, review, reviewBuild } from './review.ts'

function compact(raw: string) {
  try {
    const value: unknown = JSON.parse(raw)
    if (object(value) && JSON.stringify(value) === raw) return value
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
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
  if (
    !batch ||
    Object.keys(batch).length !== 4 ||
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
  const { check, evaluation, runs } = execution
  if (
    check !== 'passed' ||
    !object(evaluation) ||
    !same(evaluation, trusted.evaluation) ||
    !Array.isArray(runs)
  )
    return
  const checklist = checklistFor(sources, 0, evaluateSkills, {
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
    !same(batch.checklist, checklist)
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
        object(item) && object(item.report) && item.report.source === id,
    )
    if (
      !object(run) ||
      run.available !== true ||
      run.status !== 'complete' ||
      !same(run.report, batch.reports[id]) ||
      run.model !== models[id]
    )
      return
    reviewers.push({ id, model: run.model, findings: [] })
  }
  const { base, head, entry, round, approval } = build
  const skip = (id: string) => ({ id, status: 'skip', reason: 'not_selected' })
  const record = {
    version: 1,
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
