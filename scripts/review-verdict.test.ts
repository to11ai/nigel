import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const build = {
  entry: 2,
  round: 3,
  head: 'a'.repeat(40),
  base: 'b'.repeat(40),
  approval: 'spec-4',
  mergeBase: 'c'.repeat(40),
  promptVersion: 'b'.repeat(40),
}
const report = { version: 2, ...build, status: 'complete', findings: [] }
const standards_review = { ...report, source: 'standards_review' }
const requirements_review = {
  ...report,
  source: 'requirements_review',
  coverage: [{ id: 'R1', status: 'met', evidence: 'retry.test.ts:12' }],
}
const security = { ...report, source: 'security' }
const location = { path: 'worker.ts', side: 'old', line: 7 }
const current = {
  ...build,
  changedLines: [location],
  requirements: ['R1'],
  securityRequired: false,
  specialists: [],
}
const finding = {
  id: 'retry',
  severity: 'high',
  route: 'correct',
  location,
  failure: 'A retry after completion dispatches the job twice',
  suggestion: 'Restore the completion guard',
  evidence: 'worker.ts:7 retries a completed job',
}

function run(reports: unknown, expected: unknown = current) {
  const result = spawnSync(process.execPath, ['scripts/review-verdict.ts'], {
    encoding: 'utf8',
    env: {},
    input: JSON.stringify({ current: expected, reports }),
  })
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

test('a deletion needs a changed line, concrete case and remedy even with supporting evidence', () => {
  const source = 'adversarial_review'
  const expected = { ...current, specialists: [source] }
  const judge = (change: object) =>
    run(
      {
        standards_review,
        requirements_review,
        [source]: { ...report, source, ...change },
      },
      expected,
    )
  assert.equal(judge({ findings: [], reads: 0 }).verdict, 'pass')
  assert.equal(judge({ findings: [finding] }).verdict, 'correct')
  for (const change of [
    { location: undefined },
    { location: { ...location, side: 'new' } },
    { location: { ...location, line: 8 } },
    { location: { ...location, path: 'caller.ts' } },
    { failure: ' ' },
    { suggestion: undefined },
    { evidence: '' },
  ])
    assert.equal(
      judge({ findings: [{ ...finding, ...change }], reads: 500 }).verdict,
      'ask',
    )
  for (const change of [
    { promptVersion: undefined },
    { promptVersion: build.head },
    { mergeBase: build.base },
    { version: 1 },
  ])
    assert.equal(judge(change).verdict, 'ask')
})

test('only current, selected specialist reports count and selection cannot be missing', () => {
  const reports = { standards_review, requirements_review }
  const source = 'adversarial_review'
  const expected = { ...current, specialists: [source] }
  const flagged = {
    ...reports,
    [source]: { ...report, source, findings: [finding] },
  }
  assert.equal(run(reports, expected).verdict, 'ask')
  assert.equal(run(flagged, expected).verdict, 'correct')
  assert.equal(run(flagged).verdict, 'pass')
  for (const change of [
    { round: 2 },
    { status: 'incomplete' },
    { source: 'security' },
  ]) {
    const invalid = { ...reports, [source]: { ...report, source, ...change } }
    assert.equal(run(invalid, expected).verdict, 'ask')
    assert.equal(run(invalid).verdict, 'pass')
  }
  for (const specialists of [undefined, [source, source], ['unrecognized']])
    assert.equal(run(flagged, { ...current, specialists }).verdict, 'ask')
})

test('all specialists are additional to mandatory and risk-based reviews', () => {
  const specialists = [
    'adversarial_review',
    'ux_review',
    'comment_review',
    'ci_security_review',
    'integrity_review',
  ]
  const expected = { ...current, specialists, securityRequired: true }
  const reports = {
    standards_review,
    requirements_review,
    security,
    ...Object.fromEntries(
      specialists.map((source) => [source, { ...report, source }]),
    ),
  }
  assert.equal(run(reports, expected).verdict, 'pass')
  for (const source of Object.keys(reports))
    assert.equal(
      run({ ...reports, [source]: undefined }, expected).verdict,
      'ask',
      source,
    )
})

test('votes cannot waive distinct blockers or count a skipped security review', () => {
  assert.deepEqual(
    run({
      standards_review: {
        ...standards_review,
        vote: 'approve',
        findings: [finding],
      },
      requirements_review: {
        ...requirements_review,
        recommendation: 'pass',
        findings: [{ ...finding, severity: 'critical' }],
      },
      security: {
        ...security,
        round: 2,
        findings: [{ ...finding, route: 'ask' }],
      },
    }),
    { verdict: 'correct', counts: { critical: 1, high: 1, medium: 0, low: 0 } },
  )
})

test('only blockers determine routing, with ask before replan before correct', () => {
  const warnings = [
    { ...finding, severity: 'medium', route: 'ask' },
    { ...finding, id: 'docs', severity: 'low' },
  ]
  const reports = {
    standards_review: { ...standards_review, findings: warnings },
    requirements_review,
  }
  assert.deepEqual(run(reports), {
    verdict: 'pass',
    counts: { critical: 0, high: 0, medium: 1, low: 1 },
  })
  for (const route of ['replan', 'ask']) {
    const findings = [{ ...finding, id: 'scope', route }, finding]
    if (route === 'ask')
      findings.push({ ...finding, id: 'plan', route: 'replan' })
    assert.equal(
      run(
        { ...reports, security: { ...security, findings } },
        { ...current, securityRequired: true },
      ).verdict,
      route,
    )
  }
})

test('required reports must be complete and bound to this exact build and approval', () => {
  const required = { ...current, securityRequired: true }
  for (const change of [
    { round: 2 },
    { entry: 1 },
    { head: build.base },
    { base: build.head },
    { approval: 'spec-3' },
    { version: 1 },
    { source: 'standards_review' },
    { status: 'unavailable' },
    { findings: null },
    { findings: [finding, finding] },
    { findings: [{ ...finding, evidence: ' ' }] },
    { findings: [{ ...finding, severity: 'info' }] },
    { findings: [{ ...finding, route: 'pass' }] },
  ]) {
    const result = run(
      {
        standards_review: { ...standards_review, findings: [finding] },
        requirements_review,
        security: { ...security, ...change },
      },
      required,
    )
    assert.equal(result.verdict, 'ask', JSON.stringify(change))
    assert.match(result.reason, /security/)
  }
  for (const reports of [
    { standards_review, requirements_review },
    { requirements_review, security },
    { standards_review, security },
  ]) {
    assert.equal(run(reports, required).verdict, 'ask')
  }
  for (const change of [
    { securityRequired: undefined },
    { entry: 0 },
    { round: 1.5 },
    { base: 'main' },
    { head: '' },
    { approval: null },
  ]) {
    const invalid = { ...current, ...change }
    assert.equal(
      run(
        {
          standards_review: { ...standards_review, ...change },
          requirements_review: { ...requirements_review, ...change },
        },
        invalid,
      ).verdict,
      'ask',
    )
  }
})

test('every approved criterion needs evidence, authorized deferral or a local blocker', () => {
  const met = { id: 'R1', status: 'met', evidence: 'retry.test.ts:12' }
  const unmet = { id: 'R1', status: 'unmet', finding: 'retry' }
  const deferred = {
    id: 'R2',
    status: 'deferred',
    authority: 'decision-6',
    owner: 'alice',
  }
  const expected = {
    ...current,
    requirements: ['R1', 'R2'],
    deferrals: [deferred],
  }
  for (const coverage of [
    undefined,
    [],
    [met],
    [met, met],
    [met, { ...deferred, id: 'R3' }],
    [met, { ...deferred, authority: 'other' }],
    [met, { ...deferred, owner: '' }],
    [{ ...met, evidence: ' ' }, deferred],
    [{ ...met, status: 'unverified' }, deferred],
    [unmet, deferred],
  ]) {
    assert.equal(
      run(
        {
          standards_review: { ...standards_review, findings: [finding] },
          requirements_review: { ...requirements_review, coverage },
        },
        expected,
      ).verdict,
      'ask',
      JSON.stringify({ coverage }),
    )
  }
  const review = { ...requirements_review, coverage: [unmet, deferred] }
  for (const severity of ['high', 'medium']) {
    const result = run(
      {
        standards_review,
        requirements_review: {
          ...review,
          findings: [{ ...finding, severity }],
        },
      },
      expected,
    )
    assert.equal(result.verdict, severity === 'high' ? 'correct' : 'ask')
  }
  const reports = {
    standards_review,
    requirements_review: { ...review, coverage: [met, deferred] },
  }
  assert.equal(run(reports, expected).verdict, 'pass')
  assert.equal(run(reports, { ...expected, deferrals: [] }).verdict, 'ask')
  for (const requirements of [[], ['R1', 'R1'], undefined]) {
    assert.equal(
      run(
        { standards_review, requirements_review },
        { ...current, requirements },
      ).verdict,
      'ask',
    )
  }
})

test('the action file matches the local verdict even for malformed JSON', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'verdict-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const file = join(dir, 'result.json')
  const result = spawnSync(process.execPath, ['scripts/review-verdict.ts'], {
    input: '{',
    encoding: 'utf8',
    env: { NIGEL_RESULT_FILE: file },
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).verdict, 'ask')
  assert.deepEqual(
    JSON.parse(readFileSync(file, 'utf8')),
    JSON.parse(result.stdout),
  )
})
