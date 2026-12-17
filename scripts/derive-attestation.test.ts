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

function sessions(highRisk = true) {
  const input = JSON.parse(JSON.stringify(evidence()))
  const batch = JSON.parse(input.file.findings)
  const families = highRisk ? ['claude', 'astra'] : ['claude']
  batch.current.route = {
    builder: 'astra',
    reviewer: 'claude',
    riskPaths: highRisk ? ['scripts/example.ts'] : [],
    reason: highRisk ? 'high risk' : 'model inversion',
    families,
  }
  batch.current.specialists = ['comment_review']
  input.trusted.current = structuredClone(batch.current)
  input.trusted.models = {}
  input.trusted.settings = {}
  input.execution.runs = []
  const reports = {
    ...batch.reports,
    comment_review: {
      ...batch.reports.standards_review,
      source: 'comment_review',
    },
  }
  batch.reports = {}
  batch.receipts = {}
  batch.checklist.skipped.splice(2, 1)
  for (const role of Object.keys(reports)) {
    const settings = {
      effort: 'high',
      maxPromptBytes: 524288,
      timeoutMs: 600000,
    }
    input.trusted.settings[role] = settings
    for (const family of families) {
      const id = `${family}:${role}`
      const actual =
        family === 'astra'
          ? 'gpt-6.3-astra'
          : role === 'comment_review'
            ? 'claude-sonnet-5-5'
            : model
      input.trusted.models[id] = actual
      const receipt = {
        model: actual,
        settings,
        status: 'complete',
        durationMs: 20,
        usage: null,
        promptVersion: base,
        settingsVersion: base,
        sourceAccess: { base, candidate: head },
        confirmedEffort: family === 'astra' ? 'high' : null,
      }
      const report = { ...reports[role], family }
      input.execution.runs.push({ id, available: true, ...receipt, report })
      batch.receipts[id] = receipt
      batch.reports[id] = report
    }
  }
  batch.checklist.reviews = Object.keys(batch.reports)
  return {
    input,
    batch,
    derive: () => {
      input.file.findings = JSON.stringify(batch)
      input.confirmation.confirmed = createHash('sha256')
        .update(input.file.findings)
        .digest('hex')
      return deriveAttestation(JSON.stringify(input))
    },
  }
}

test('qualified sessions keep every actual model in verdict order', () => {
  const { input, derive } = sessions()
  input.execution.runs.reverse()
  const record = derive()
  assert.ok(record)
  assert.equal(record.version, 2)
  assert.deepEqual(
    record.reviewers.map(({ id, model }) => [id, model]),
    [
      ['claude:standards_review', model],
      ['astra:standards_review', 'gpt-6.3-astra'],
      ['claude:requirements_review', model],
      ['astra:requirements_review', 'gpt-6.3-astra'],
      ['claude:comment_review', 'claude-sonnet-5-5'],
      ['astra:comment_review', 'gpt-6.3-astra'],
    ],
  )
  assert.ok(!record.checks.some((check) => check.id === 'comment_review'))
  assert.doesNotMatch(
    JSON.stringify(record),
    /private|scripts\/example|durationMs|usage/,
  )
  assert.equal(sessions(false).derive()?.reviewers.length, 3)
})

test('a fresh digest cannot hide missing, swapped or stale family evidence', () => {
  for (const change of [
    'missing',
    'duplicate',
    'removed',
    'swapped',
    'route',
    'family',
    'extra',
    'settings',
    'model',
    'effort',
    'candidate',
    'time',
    'version',
    'receipt',
    'prompt',
  ]) {
    const { input, batch, derive } = sessions()
    const runs = input.execution.runs
    const run = runs[1]
    const receipt = batch.receipts[run.id]
    if (change === 'missing') delete batch.receipts[run.id]
    if (change === 'duplicate') runs[0] = run
    if (change === 'removed') run.available = false
    if (change === 'swapped') [runs[0].id, run.id] = [run.id, runs[0].id]
    if (change === 'route') batch.current.route.riskPaths = ['untrusted']
    if (change === 'family')
      batch.current.route.families = input.trusted.current.route.families = [
        'claude',
      ]
    if (change === 'extra') batch.receipts.other = receipt
    if (change === 'settings')
      run.settings = receipt.settings = { ...run.settings, effort: 'medium' }
    if (change === 'model') run.model = receipt.model = model
    if (change === 'effort')
      run.confirmedEffort = receipt.confirmedEffort = null
    if (change === 'candidate')
      run.sourceAccess = receipt.sourceAccess = { base, candidate: base }
    if (change === 'time') run.durationMs = receipt.durationMs = 600001
    if (change === 'version')
      run.settingsVersion = receipt.settingsVersion = head
    if (change === 'receipt') receipt.durationMs = 42
    if (change === 'prompt') run.promptVersion = receipt.promptVersion = head
    assert.equal(derive(), undefined, change)
  }
})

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
