import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'

const build = {
  entry: 1,
  round: 2,
  head: 'a'.repeat(40),
  base: 'b'.repeat(40),
  approval: 'plan-1',
  mergeBase: 'd'.repeat(40),
  promptVersion: 'b'.repeat(40),
}
const answerHead = 'c'.repeat(40)
const location = { path: 'worker.ts', side: 'old', line: 7 }
const current = {
  ...build,
  changedLines: [location],
  requirements: ['retry'],
  securityRequired: true,
  specialists: [],
}
const finding = {
  id: 'retry',
  severity: 'high',
  route: 'correct',
  location,
  failure: 'A late retry runs a completed job twice',
  evidence: 'The unchanged caller in queue.ts:14 retries on timeout',
  suggestion: 'Check completion under lock',
}
const report = { version: 2, ...build, status: 'complete' }
const reports = {
  standards_review: {
    ...report,
    source: 'standards_review',
    findings: [{ ...finding, extra: 'private notes' }],
  },
  requirements_review: {
    ...report,
    source: 'requirements_review',
    coverage: [{ id: 'retry', status: 'unmet', finding: 'retry' }],
    findings: [{ ...finding, severity: 'critical', evidence: 'duplicate job' }],
  },
  security: { ...report, source: 'security', findings: [] },
}
const fix = {
  id: 'retry',
  disposition: 'fixed',
  correction: 'skip completed jobs',
  verification: 'retry.test.ts passes',
}
const standards = { ...fix, source: 'standards_review' }
const requirements = { ...fix, source: 'requirements_review' }
const answers = {
  version: 2,
  ...build,
  answerHead,
  items: [requirements, { ...standards, extra: 'private' }],
}
const input = { current, reports, answerHead, answers }

function run(data: unknown, ...args: string[]) {
  const result = spawnSync(
    process.execPath,
    ['scripts/review-answers.ts', ...args],
    {
      encoding: 'utf8',
      env: {},
      input: JSON.stringify(data),
    },
  )
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

test('one correction answers two sources without mixing their evidence or metadata', () => {
  assert.deepEqual(run(input), { status: 'complete' })
  for (const source of [
    'standards_review',
    'requirements_review',
    'security',
  ] as const) {
    const expected =
      source === 'requirements_review'
        ? reports.requirements_review.findings[0]
        : finding
    assert.deepEqual(run(input, source), {
      version: 2,
      ...build,
      answerHead,
      source,
      findings: source === 'security' ? [] : [{ ...expected, answer: fix }],
    })
  }
})

test('a selected specialist receives only its own answered findings', () => {
  const source = 'integrity_review'
  const selected = {
    ...input,
    current: { ...current, specialists: [source] },
    reports: {
      ...reports,
      [source]: {
        ...report,
        source,
        findings: [{ ...finding, location: { ...location, notes: 'private' } }],
      },
    },
  }
  assert.deepEqual(run(selected), { status: 'ask' })
  const answered = {
    ...selected,
    answers: { ...answers, items: [...answers.items, { ...fix, source }] },
  }
  assert.deepEqual(run(answered, source), {
    version: 2,
    ...build,
    answerHead,
    source,
    findings: [{ ...finding, answer: fix }],
  })
  assert.deepEqual(run({ ...answered, current }, source), { status: 'ask' })
})

test('invalid answers never produce even a partial handoff', () => {
  for (const change of [
    { version: 1 },
    { promptVersion: build.head },
    { mergeBase: build.base },
    { round: 1 },
    { head: answerHead },
    { answerHead: build.head },
    { items: [standards] },
    { items: [standards, standards] },
    ...[
      { id: 'other' },
      { source: 'security' },
      { verification: ' ' },
      { correction: '\0' },
      { disposition: 'ignored' },
    ].map((change) => ({ items: [standards, { ...requirements, ...change }] })),
  ]) {
    const bad = { ...input, answers: { ...answers, ...change } }
    assert.deepEqual(
      run(bad, 'standards_review'),
      { status: 'ask' },
      JSON.stringify(change),
    )
  }
  assert.deepEqual(
    run(
      { ...input, current: { ...current, securityRequired: false } },
      'security',
    ),
    { status: 'ask' },
  )
})

test('a dispute returns to its author and only that reviewer can settle it', () => {
  const dispute = {
    source: 'requirements_review',
    id: 'retry',
    disposition: 'not_applicable',
    evidence: 'the transaction rolls back',
  }
  const data = {
    ...input,
    answers: { ...answers, items: [standards, dispute] },
  }
  assert.deepEqual(run(data), {
    status: 'review',
    sources: ['requirements_review'],
  })
  assert.deepEqual(run(data, 'requirements_review').findings[0].answer, {
    id: 'retry',
    disposition: 'not_applicable',
    evidence: dispute.evidence,
  })
  const reply = {
    ...build,
    source: dispute.source,
    id: 'retry',
    decision: 'accepted',
    answerHead,
    evidence: dispute.evidence,
  }
  assert.deepEqual(run({ ...data, replies: [reply] }), { status: 'complete' })
  for (const change of [
    { source: 'standards_review' },
    { decision: 'unresolved' },
    { promptVersion: undefined },
    { round: 1 },
    { answerHead: build.head },
    { evidence: 'other' },
  ]) {
    assert.deepEqual(run({ ...data, replies: [{ ...reply, ...change }] }), {
      status: 'ask',
    })
  }
  assert.deepEqual(
    run({
      ...input,
      answers: { ...answers, items: [standards, { ...dispute, evidence: '' }] },
    }),
    { status: 'ask' },
  )
})

test('nonblocking feedback needs a tracked, allowed disposition but no new commit', () => {
  const item = {
    source: 'security',
    id: 'retry',
    disposition: 'follow_up',
    reference: 'follow-up-7',
  }
  const followUps = [
    { source: item.source, id: item.id, reference: item.reference },
  ]
  const data = {
    current,
    answerHead: build.head,
    followUps,
    answers: { ...answers, answerHead: build.head, items: [item] },
    reports: {
      standards_review: { ...reports.standards_review, findings: [] },
      requirements_review: {
        ...reports.requirements_review,
        findings: [],
        coverage: [{ id: 'retry', status: 'met', evidence: 'retry.test.ts' }],
      },
      security: {
        ...reports.security,
        findings: [{ ...finding, severity: 'medium' }],
      },
    },
  }
  assert.deepEqual(run(data), { status: 'complete' })
  assert.deepEqual(run(data, 'security').findings[0].answer, {
    id: 'retry',
    disposition: 'follow_up',
    reference: 'follow-up-7',
  })
  assert.deepEqual(run({ ...data, answers: { ...data.answers, items: [] } }), {
    status: 'ask',
  })
  assert.deepEqual(run({ ...data, followUps: [] }), { status: 'ask' })
  assert.deepEqual(
    run({ ...data, followUps: [{ ...item, reference: 'other' }] }),
    { status: 'ask' },
  )
  assert.deepEqual(
    run({
      ...data,
      reports: {
        ...data.reports,
        security: { ...reports.security, findings: [finding] },
      },
    }),
    { status: 'ask' },
  )
})
