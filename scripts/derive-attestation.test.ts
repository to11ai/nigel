import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { readAttestation } from './attestation.ts'
import { deriveAttestation } from './derive-attestation.ts'

const base = 'a'.repeat(40)
const head = 'b'.repeat(40)
const tree = 'c'.repeat(40)
const build = {
  entry: 2,
  round: 3,
  approval: 'tsk_01m904g9m0fparxt416r4hcvvb',
  base,
  head,
  mergeBase: base,
  promptVersion: base,
}
const skipped = [
  'adversarial_review',
  'ux_review',
  'comment_review',
  'ci_security_review',
  'integrity_review',
  'security',
]
const rules = [{ id: 'policy', sha256: 'd'.repeat(64) }]
const model = 'claude-opus-5-5'
const identity = {
  repository: 'acme/api',
  target: 'main',
  pr: 17,
  tree,
  ...build,
}
const requirements = ['constraint-2']
const evaluation = {
  status: 'skipped',
  reason: 'No guidance or skill evaluation inputs changed',
}

function evidence(plan = 0) {
  const current = {
    ...build,
    requirements,
    securityRequired: false,
    specialists: [],
    changedLines: [],
  }
  const report = { ...build, version: 2, status: 'complete', findings: [] }
  const reports = {
    standards_review: { ...report, source: 'standards_review' },
    requirements_review: {
      ...report,
      source: 'requirements_review',
      coverage: [
        { id: 'constraint-2', status: 'met', evidence: 'private transcript' },
      ],
    },
  }
  const checklist = {
    tree,
    check: 'passed',
    plan,
    evaluation,
    reviews: Object.keys(reports),
    skipped: skipped.map((source) => ({
      source,
      reason: 'No matching change or pending finding',
    })),
    outstanding: 0,
  }
  const findings = JSON.stringify({ checklist, current, reports, proposed: [] })
  const decision = {
    id: 'confirmation-8',
    actor: 'actor-7',
    gate: plan ? 'deviations' : 'confirm_without_plan',
    visit: 4,
  }
  const scope = { identity, rules, plan, decision }
  return {
    trusted: {
      ...scope,
      current,
      evaluateSkills: false,
      evaluation,
      models: { standards_review: model, requirements_review: model },
    },
    execution: {
      ...scope,
      available: true,
      ready: true,
      check: 'passed',
      evaluation,
      runs: Object.values(reports)
        .reverse()
        .map((report) => ({
          available: true,
          status: 'complete',
          model,
          report,
        })),
    },
    confirmation: {
      ...scope,
      available: true,
      approved: true,
      confirmed: createHash('sha256').update(findings).digest('hex'),
    },
    file: { stage: 'review_verdict', available: true, findings },
  }
}

function run(input: string) {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    ['scripts/derive-attestation.ts'],
    { input, encoding: 'utf8' },
  )
  assert.equal(stderr, '')
  assert.doesNotMatch(stdout, /private/)
  return { status, stdout }
}

test('the confirmed final round replays in checklist order and passes the independent reader', () => {
  const input = evidence()
  const result = run(JSON.stringify(input))
  assert.equal(result.status, 0)
  input.execution.runs.reverse()
  assert.deepEqual(run(JSON.stringify(input)), result)
  const expected = {
    repository: 'acme/api',
    target: 'main',
    pr: 17,
    base,
    head,
    tree,
    approval: build.approval,
    requirements,
    entry: 2,
    round: 3,
    rules,
    checks: [
      { id: 'suite', status: 'pass' },
      ...['skills', ...skipped].map((id) => ({
        id,
        status: 'skip',
        reason: 'not_selected',
      })),
    ],
    reviewers: ['standards_review', 'requirements_review'].map((id) => ({
      id,
      model,
      findings: [],
    })),
    decision: {
      id: 'confirmation-8',
      actor: 'actor-7',
      head,
      entry: 2,
      round: 3,
      plan: 'confirmed_without_plan',
    },
  }
  assert.equal(
    readAttestation(
      JSON.stringify({ expected, record: JSON.parse(result.stdout) }),
    ).structure,
    'valid',
  )
})

test('a removed run cannot be recovered from the confirmed copy', () => {
  const input = evidence(2)
  assert.equal(
    deriveAttestation(JSON.stringify(input))?.decision.plan,
    'confirmed_with_plan',
  )
  const [runToRemove] = input.execution.runs
  assert.ok(runToRemove)
  runToRemove.available = false
  assert.deepEqual(run(JSON.stringify(input)), {
    status: 1,
    stdout: '{"status":"incomplete"}\n',
  })
})

test('selected checks and specialist runs replace their skips', () => {
  const input = JSON.parse(JSON.stringify(evidence(2)))
  const batch = JSON.parse(input.file.findings)
  input.trusted.evaluateSkills = true
  input.trusted.evaluation =
    input.execution.evaluation =
    batch.checklist.evaluation =
      { status: 'complete', id: 'e'.repeat(64) }
  const source = 'comment_review'
  const model = 'claude-sonnet-5-5'
  input.trusted.current.specialists = batch.current.specialists = [source]
  input.trusted.models[source] = model
  batch.checklist.reviews.push(source)
  batch.checklist.skipped.splice(2, 1)
  const report = { ...batch.reports.standards_review, source }
  batch.reports[source] = report
  input.execution.runs.unshift({
    available: true,
    status: 'complete',
    model,
    report,
  })
  input.file.findings = JSON.stringify(batch)
  input.confirmation.confirmed = createHash('sha256')
    .update(input.file.findings)
    .digest('hex')
  const result = deriveAttestation(JSON.stringify(input))
  assert.ok(result)
  assert.deepEqual(result.reviewers.at(-1), { id: source, model, findings: [] })
  assert.deepEqual(result.checks[1], { id: 'skills', status: 'pass' })
  assert.ok(!result.checks.some((check) => check.id === source))
})

test('matching private copies cannot change trusted selection, skip reasons or coverage', () => {
  for (const change of [
    'skip',
    'coverage',
    'finding',
    'selected',
    'extra',
    'receipts',
  ]) {
    const input = JSON.parse(JSON.stringify(evidence()))
    const batch = JSON.parse(input.file.findings)
    if (change === 'receipts')
      batch.receipts = { standards_review: { model: 'other' } }
    if (change === 'skip')
      input.execution.evaluation.reason = batch.checklist.evaluation.reason =
        'private bypass'
    if (change === 'coverage') batch.reports.requirements_review.coverage = []
    if (change === 'selected') batch.checklist.skipped.pop()
    if (change === 'extra')
      batch.reports.security = batch.reports.standards_review
    if (change === 'finding') {
      const location = { path: 'index.ts', side: 'new', line: 1 }
      input.trusted.current.changedLines = batch.current.changedLines = [
        location,
      ]
      batch.reports.standards_review.findings = [
        {
          location,
          id: 'late',
          severity: 'low',
          route: 'correct',
          evidence: 'private',
          failure: 'private',
          suggestion: 'private',
        },
      ]
    }
    for (const run of input.execution.runs)
      run.report = batch.reports[run.report.source]
    input.file.findings = JSON.stringify(batch)
    input.confirmation.confirmed = createHash('sha256')
      .update(input.file.findings)
      .digest('hex')
    assert.equal(deriveAttestation(JSON.stringify(input)), undefined, change)
  }
})

test('refuse missing or stale evidence without echoing input', () => {
  const raw = JSON.stringify(evidence())
  for (const [path, value] of Object.entries({
    'execution.identity.repository': 'other/api',
    'confirmation.identity.pr': 18,
    'execution.identity.target': 'other',
    'execution.identity.base': head,
    'confirmation.identity.head': base,
    'execution.identity.tree': base,
    'confirmation.identity.entry': 3,
    'execution.identity.round': 4,
    'trusted.current.requirements': ['other'],
    'confirmation.decision.visit': 3,
    'confirmation.decision.actor': 'other',
    'confirmation.approved': false,
    'confirmation.confirmed': 'e'.repeat(64),
    'confirmation.available': false,
    'execution.ready': false,
    'execution.check': 'failed',
    'execution.rules.0.sha256': 'e'.repeat(64),
    'trusted.rules': [],
    'execution.runs.0.model': 'private',
    'execution.runs.1.status': 'incomplete',
    'execution.runs.0.report.round': 2,
    'execution.runs': [],
    'file.stage': 'implement',
    'file.available': false,
    'file.findings': undefined,
  })) {
    const input = JSON.parse(raw)
    const keys = path.split('.')
    const last = keys.pop()
    assert.ok(last)
    keys.reduce((row, key) => row[key], input)[last] = value
    assert.equal(deriveAttestation(JSON.stringify(input)), undefined, path)
  }
  assert.equal(
    deriveAttestation(
      raw.replace('"ready":true', '"ready":false,"ready":true'),
    ),
    undefined,
  )
  assert.deepEqual(run('private'), {
    status: 1,
    stdout: '{"status":"incomplete"}\n',
  })
})
