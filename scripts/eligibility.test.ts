import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { resolve } from 'node:path'
import { type TestContext, test } from 'node:test'
import { fakeDestination } from './fixtures/fake-destination.ts'
import { noHarness } from './fixtures/no-harness.ts'
import {
  approved,
  attempt,
  check,
  connection,
  evidence,
  issue,
  merge,
  page,
  proposal,
  revision,
  url,
} from './fixtures/proposal.ts'
import { decide } from './merge-decision.ts'

test('the separate merger recovers a lost squash response without a second write', (t) => {
  const host = fakeDestination()
  t.after(host.close)
  assert.equal(host.observe(), 'would-merge')
  assert.equal(host.merge('interrupt'), 'interrupted')
  const landed = host.tip()
  assert.notEqual(landed, host.revision.head)
  assert.notEqual(landed, host.revision.base)
  assert.notEqual(landed, host.revision.merge)
  const recovered = host.reconcile()
  assert.equal(recovered.report.landed, landed)
  assert.equal(recovered.verification.result.verified, true)
  assert.deepEqual(host.merge(), recovered)
  assert.equal(host.writes(), 1)
})

test('a fresh prediction for another tree cannot authorize the original operation', (t) => {
  const host = fakeDestination()
  t.after(host.close)
  assert.equal(host.observe(), 'would-merge')
  host.pr.potentialMergeCommit.tree.oid = revision.tree
  host.results.revision.tree = revision.tree
  assert.equal(host.observe(), 'would-merge')
  assert.equal(host.merge(), 'refused')
  assert.equal(host.tip(), host.revision.base)
})

test('the separate merger refuses an unguarded destination or changes since observation', (t) => {
  const host = fakeDestination()
  t.after(host.close)
  assert.equal(host.observe(), 'would-merge')
  const { pr, results } = host
  host.guarded = false
  assert.equal(host.merge(), 'refused')
  host.guarded = true
  const objection = {
    ...approved,
    url: `${url}#pullrequestreview-2`,
    author: { __typename: 'User', id: 'bob' },
    commit: { oid: host.revision.head },
    state: 'CHANGES_REQUESTED',
  }
  for (const change of [
    { labels: connection({ name: 'hold' }) },
    { reviews: connection(...pr.reviews.nodes, objection) },
    { isDraft: true },
    { headRefOid: revision.head },
    {
      potentialMergeCommit: {
        ...pr.potentialMergeCommit,
        tree: { oid: revision.tree },
      },
    },
  ]) {
    const before = { ...pr }
    Object.assign(pr, change)
    assert.equal(host.merge(), 'refused', JSON.stringify(change))
    Object.assign(pr, before)
  }
  for (const key of [
    'checks',
    'confirmations',
    'dependencies',
    'reviews',
  ] as const) {
    results[key] = 'failed'
    assert.equal(host.merge(), 'refused', key)
    results[key] = 'passed'
  }
  assert.equal(host.observe(), 'would-merge')
  assert.equal(host.tip(), host.revision.base)
  host.advanceBase()
  const moved = host.tip()
  assert.notEqual(moved, host.revision.base)
  assert.equal(host.merge(), 'refused')
  assert.equal(host.tip(), moved)
  assert.equal(host.writes(), 0)
})

test('a complete decision never transfers merge authority to the caller', () => {
  const current = { revision, reasons: [], authority: 'denied' } as const
  assert.equal(decide(current, evidence).status, 'eligible')
  assert.equal(decide(current, evidence).authority, 'denied')
  for (const field of Object.keys(revision)) {
    const moved = { ...revision, [field]: 'e'.repeat(40) }
    const result = decide({ ...current, revision: moved }, evidence)
    assert.equal(result.status, 'unknown')
    assert.match(JSON.stringify(result.reasons), new RegExp(field))
  }
  assert.equal(decide(current).status, 'unknown')
  assert.equal(
    decide(current, { ...evidence, dependencies: 'unknown' }).status,
    'unknown',
  )
  const invalid = { ...revision, tree: 'not-a-tree' }
  assert.equal(
    decide(
      { ...current, revision: invalid },
      { ...evidence, revision: invalid },
    ).status,
    'unknown',
  )
  assert.equal(
    decide(
      { ...current, revision: { ...revision, head: 'e'.repeat(40) } },
      { ...evidence, checks: 'failed' },
    ).status,
    'unknown',
  )
  assert.equal(
    decide(current, { ...evidence, confirmations: 'failed' }).status,
    'blocked',
  )
  assert.equal(
    decide(
      {
        ...current,
        reasons: [{ status: 'blocked', reason: 'objection', url }],
      },
      evidence,
    ).status,
    'blocked',
  )
})

test('factory publication recovers one verified request and only presents fresh evidence to a person', (t) => {
  mkdirSync('.amp/in/orb-backup', { recursive: true })
  const root = mkdtempSync(resolve('.amp/in/orb-backup/request-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const task = 'tsk_01m904g9m0fparxt416r4hcvvb'
  const path = resolve(root, `${task}.json`)
  const handoff = {
    repository: 'acme/api',
    ticket: 2,
    parent: 1,
    changesDesign: false,
    entry: 1,
    round: 1,
    approvals: { noPlan: 0, deviations: 0, withoutPlan: 1 },
    body: '## Summary\nCloses #2. Part of #1.\n## Evidence\nBefore: Error.\nAfter: Success.\n## Merge Danger\nDoor: two-way\nBlast Radius: README',
    head: revision.head,
    base: revision.base,
    tree: revision.tree,
  }
  const save = (data: unknown) => writeFileSync(path, JSON.stringify(data))
  const read = () => JSON.parse(readFileSync(path, 'utf8'))
  const build = {
    entry: 1,
    round: 1,
    approval: task,
    base: revision.base,
    head: revision.head,
    mergeBase: revision.base,
    promptVersion: revision.base,
  }
  const report = {
    ...build,
    family: 'astra',
    version: 2,
    status: 'complete',
    findings: [],
  }
  const receipt = { model: 'gpt-6.3-astra', durationMs: 100, usage: null }
  const batch = {
    checklist: {
      tree: revision.tree,
      check: 'passed',
      evaluation: { status: 'skipped', reason: 'No guidance changed' },
      plan: 0,
      reviews: ['astra:standards_review', 'astra:requirements_review'],
      skipped: [
        'adversarial_review',
        'ux_review',
        'comment_review',
        'ci_security_review',
        'integrity_review',
        'security',
      ].map((source) => ({
        source,
        reason: 'No matching change or pending finding',
      })),
      outstanding: 0,
    },
    current: {
      ...build,
      route: {
        builder: 'claude',
        reviewer: 'astra',
        families: ['astra'],
        reason: 'model inversion',
        riskPaths: [],
      },
      securityRequired: false,
      specialists: [],
      requirements: ['fix'],
      changedLines: [],
    },
    receipts: {
      'astra:standards_review': receipt,
      'astra:requirements_review': receipt,
    },
    reports: {
      'astra:standards_review': { ...report, source: 'standards_review' },
      'astra:requirements_review': {
        ...report,
        source: 'requirements_review',
        coverage: [{ id: 'fix', status: 'met', evidence: 'Fixed' }],
      },
    },
  }
  const catalogue = resolve(root, 'catalogue.json')
  writeFileSync(
    catalogue,
    JSON.stringify([
      { stage: 'review_verdict', path: 'findings.json', available: true },
    ]),
  )
  writeFileSync(resolve(root, 'findings.json'), JSON.stringify(batch))
  const confirmed = createHash('sha256')
    .update(JSON.stringify(batch))
    .digest('hex')
  save({
    handoff: { ...handoff, confirmed },
    head: revision.head,
    pulls: [],
    number: 7,
  })
  const bin = noHarness(t)
  writeFileSync(
    resolve(bin, 'gh'),
    '#!/bin/sh\nexec /bin/cat "$PATH/response"\n',
    { mode: 0o755 },
  )
  function run(stage: string, overrides: NodeJS.ProcessEnv = {}) {
    const result = spawnSync(
      process.execPath,
      ['scripts/factory-request.ts', root],
      {
        encoding: 'utf8',
        env: {
          PATH: bin,
          NIGEL_TASK_ID: task,
          NIGEL_STAGE: stage,
          NIGEL_RUN_ID: 'run1',
          NIGEL_ATTEMPT: 'attempt1',
          NIGEL_FILES: root,
          NIGEL_FILE_CATALOGUE: catalogue,
          READY: 'true',
          BASE_COMMIT: revision.base,
          HEAD_COMMIT: revision.head,
          TREE: revision.tree,
          BUILD_ENTRY: '1',
          BUILD_ROUND: '1',
          NO_PLAN: '0',
          DEVIATIONS: '0',
          WITHOUT_PLAN: '1',
          PLAN: '0',
          REQUIREMENTS: 'requirements:fix',
          CHECK: 'passed',
          EVALUATION: 'skipped',
          EVALUATION_REASON: 'No guidance changed',
          EVALUATE_SKILLS: 'false',
          REQUEST: url,
          NUMBER: '7',
          TICKET: '2',
          PARENT: '1',
          ...overrides,
        },
      },
    )
    assert.ok(result.stdout, result.stderr)
    return JSON.parse(result.stdout)
  }
  for (const overrides of [
    { READY: 'false' },
    { EVALUATE_SKILLS: 'true' },
    { EVALUATION_REASON: 'Different evidence' },
    { REQUIREMENTS: 'requirements:other' },
    { WITHOUT_PLAN: '0' },
    { PLAN: '1' },
    { HEAD_COMMIT: revision.base },
    { BASE_COMMIT: revision.tree },
    { DEVIATIONS: '1' },
    { NO_PLAN: '1' },
    { BUILD_ROUND: '2' },
    { TREE: revision.base },
  ]) {
    assert.equal(run('pull_request', overrides).status, 'needs_decision')
    assert.deepEqual(read().pulls, [])
  }
  for (const checklist of [
    { ...batch.checklist, tree: revision.head },
    { ...batch.checklist, check: 'incomplete' },
    { ...batch.checklist, evaluation: { status: 'skipped' } },
    { ...batch.checklist, outstanding: 1 },
    { ...batch.checklist, skipped: [] },
    { ...batch.checklist, reviews: ['requirements_review'] },
  ]) {
    const changed = JSON.stringify({ ...batch, checklist })
    writeFileSync(resolve(root, 'findings.json'), changed)
    const original = read()
    save({
      ...original,
      handoff: {
        ...handoff,
        confirmed: createHash('sha256').update(changed).digest('hex'),
      },
    })
    assert.equal(run('pull_request').status, 'needs_decision')
    assert.deepEqual(read().pulls, [])
    save(original)
  }
  writeFileSync(
    resolve(root, 'findings.json'),
    JSON.stringify({ ...batch, receipts: {} }),
  )
  assert.equal(run('pull_request').status, 'needs_decision')
  assert.deepEqual(read().pulls, [])
  writeFileSync(resolve(root, 'findings.json'), JSON.stringify(batch, null, 2))
  assert.equal(run('pull_request').status, 'needs_decision')
  writeFileSync(resolve(root, 'findings.json'), JSON.stringify(batch))
  assert.equal(run('pull_request').url, url)
  const state = read()
  assert.match(
    state.pulls[0].body,
    /astra:standards_review, astra:requirements_review/,
  )
  assert.ok(state.pulls[0].body.includes(revision.tree))
  state.pulls[0].body += '\nHuman notes'
  state.handoff.body += '\nMore context'
  save(state)
  assert.equal(run('pull_request').url, url)
  assert.equal(read().pulls.length, 1)
  assert.match(read().pulls[0].body, /More context[\s\S]*Human notes$/)
  const approval = {
    author: { __typename: 'User', id: 'alice' },
    commit: { oid: revision.head },
    state: 'APPROVED',
    url: `${url}#review`,
    submittedAt: revision.updatedAt,
  }
  const current = page({
    reviewDecision: 'APPROVED',
    reviews: connection(approval),
    closingIssuesReferences: connection({
      ...issue,
      parent: { ...issue, url: 'https://github.com/acme/api/issues/1' },
    }),
  })
  current.data.repository.viewerPermission = 'READ'
  const snapshot = {
    ...read(),
    page: current,
    evidence,
    run: 'run1',
    attempt: 'attempt1',
  }
  function check(data = snapshot) {
    save(data)
    const result = run('eligibility')
    assert.deepEqual(read(), data)
    return result
  }
  function compare(data: typeof snapshot, expected: string) {
    const local = structuredClone(data.page)
    local.data.repository.viewerPermission = 'ADMIN'
    writeFileSync(resolve(bin, 'response'), JSON.stringify(local))
    const file = resolve(root, 'evidence.json')
    const bytes = JSON.stringify(data.evidence)
    writeFileSync(file, bytes)
    const result = spawnSync(
      process.execPath,
      [
        'scripts/eligibility.ts',
        '7',
        '--json',
        '--evidence',
        file,
        '--trusted-sha256',
        createHash('sha256').update(bytes).digest('hex'),
      ],
      { encoding: 'utf8', env: { PATH: bin } },
    )
    const contributor = JSON.parse(result.stdout)
    const factory = check(data)
    assert.equal(contributor.status, expected)
    assert.equal(result.status, expected === 'eligible' ? 0 : 1)
    assert.equal(factory.status, contributor.status)
    for (const decision of [factory, contributor])
      assert.deepEqual(decision.revision, revision)
    assert.equal(contributor.authority, 'unknown')
    assert.equal(factory.authority, 'denied')
  }
  compare(snapshot, 'eligible')
  const extra = structuredClone(snapshot)
  const rollup =
    extra.page.data.repository.pullRequest.headRef.target.statusCheckRollup
  const lint = { context: 'lint', state: 'FAILURE', isRequired: true }
  rollup.contexts = connection(lint, ...rollup.contexts.nodes)
  compare(extra, 'blocked')
  lint.isRequired = false
  compare(extra, 'eligible')
  const failed = structuredClone(snapshot)
  const contexts =
    failed.page.data.repository.pullRequest.headRef.target.statusCheckRollup
      .contexts
  contexts.nodes[0].conclusion = 'FAILURE'
  contexts.nodes[0].checkSuite.checkRuns.nodes[0].conclusion = 'FAILURE'
  compare(failed, 'blocked')
  contexts.nodes = []
  contexts.totalCount = 0
  compare(failed, 'unknown')
  const stale = structuredClone(snapshot)
  stale.evidence.revision.tree = 'e'.repeat(40)
  compare(stale, 'unknown')
  const noDecision = structuredClone(snapshot)
  const request = noDecision.page.data.repository.pullRequest
  request.reviewDecision = null
  assert.equal(check(noDecision).status, 'eligible')
  request.reviews = connection()
  assert.equal(check(noDecision).status, 'unknown')
  request.reviews = connection(approval)
  request.reviewDecision = 'CHANGES_REQUESTED'
  assert.equal(check(noDecision).status, 'blocked')
  for (const field of ['closingIssuesReferences', 'reviews']) {
    for (const value of [null, connection(null)]) {
      const partial = structuredClone(snapshot)
      partial.page.data.repository.pullRequest[field] = value
      const result = check(partial)
      assert.equal(result.status, 'unknown')
      assert.deepEqual(result.revision, revision)
      assert.match(
        JSON.stringify(result.reasons),
        /Incomplete (closing issues|reviews)/,
      )
    }
  }
  const edited = structuredClone(snapshot)
  edited.pulls[0].body = 'Replaced the summary'
  assert.equal(check(edited).status, 'unknown')
  save(snapshot)
  assert.equal(run('eligibility', { BUILD_ROUND: '2' }).status, 'unknown')
  assert.equal(run('eligibility', { NIGEL_RUN_ID: 'run2' }).status, 'unknown')
  assert.equal(
    run('eligibility', { NIGEL_ATTEMPT: 'attempt2' }).status,
    'unknown',
  )
  for (const missing of [
    'checks',
    'dependencies',
    'reviews',
    'confirmations',
  ]) {
    const incomplete = structuredClone(snapshot)
    delete incomplete.evidence[missing]
    assert.equal(check(incomplete).status, 'unknown')
  }
  const privileged = structuredClone(snapshot)
  privileged.page.data.repository.viewerPermission = 'ADMIN'
  assert.equal(check(privileged).status, 'unknown')
  const noApproval = structuredClone(snapshot)
  noApproval.page.data.repository.pullRequest.reviews = connection()
  assert.equal(check(noApproval).status, 'unknown')
  for (const field of ['base', 'head', 'tree']) {
    const moved = structuredClone(snapshot)
    const oid = 'e'.repeat(40)
    const pr = moved.page.data.repository.pullRequest
    if (field === 'tree') pr.potentialMergeCommit.tree.oid = oid
    else if (field === 'head') pr.headRefOid = pr.headRef.target.oid = oid
    else pr.baseRefOid = pr.baseRef.target.oid = oid
    pr.potentialMergeCommit.parents = connection(
      { oid: pr.baseRefOid },
      { oid: pr.headRefOid },
    )
    moved.evidence.revision[field] = oid
    assert.notEqual(check(moved).status, 'eligible')
  }
  const objection = structuredClone(snapshot)
  objection.page.data.repository.pullRequest.reviews = connection(
    approval,
    {
      ...approval,
      state: 'CHANGES_REQUESTED',
      author: { __typename: 'User', id: 'bob' },
    },
    {
      ...approval,
      state: 'COMMENTED',
      author: { __typename: 'Bot', id: 'agent' },
    },
  )
  compare(objection, 'blocked')
  const closed = structuredClone(snapshot)
  closed.pulls[0].state = 'closed'
  save(closed)
  assert.equal(run('pull_request').status, 'needs_decision')
  assert.deepEqual(read(), closed)

  const advanced = structuredClone(snapshot)
  const base = 'e'.repeat(40)
  const tree = 'f'.repeat(40)
  const pr = advanced.page.data.repository.pullRequest
  pr.baseRefOid = pr.baseRef.target.oid = base
  pr.potentialMergeCommit = {
    oid: '1'.repeat(40),
    tree: { oid: tree },
    parents: connection({ oid: base }, { oid: revision.head }),
  }
  assert.equal(check(advanced).status, 'unknown')
  Object.assign(advanced.handoff, { base, tree, entry: 2 })
  save(advanced)
  const pins = {
    BASE_COMMIT: base,
    TREE: tree,
    BUILD_ENTRY: '2',
    WITHOUT_PLAN: '2',
  }
  assert.equal(run('pull_request', pins).status, 'needs_decision')
  assert.deepEqual(read(), advanced)
  for (const identity of [batch.current, ...Object.values(batch.reports)]) {
    Object.assign(identity, { entry: 2, base, promptVersion: base })
  }
  batch.checklist.tree = tree
  writeFileSync(resolve(root, 'findings.json'), JSON.stringify(batch))
  assert.equal(run('pull_request', pins).status, 'needs_decision')
  advanced.handoff.approvals.withoutPlan = 2
  advanced.handoff.confirmed = createHash('sha256')
    .update(JSON.stringify(batch))
    .digest('hex')
  save(advanced)
  assert.equal(run('pull_request', pins).url, url)
  const recovered = read()
  assert.equal(recovered.pulls.length, 1)
  assert.equal(recovered.pulls[0].number, 7)
  assert.ok(
    recovered.pulls[0].body.includes(
      `against ${base}. Integration tree: ${tree}`,
    ),
  )
  assert.match(recovered.pulls[0].body, /Human notes$/)
  assert.equal(run('eligibility', pins).status, 'unknown')
  recovered.evidence.revision = {
    ...revision,
    base,
    tree,
    merge: pr.potentialMergeCommit.oid,
  }
  recovered.run = 'run2'
  save(recovered)
  const renewed = run('eligibility', { ...pins, NIGEL_RUN_ID: 'run2' })
  assert.equal(renewed.status, 'eligible')
  assert.equal(renewed.authority, 'denied')
})

function predict(input: string) {
  const run = spawnSync(
    process.execPath,
    [
      '--permission',
      '--allow-fs-read=scripts',
      'scripts/observe-merge.ts',
      '7',
    ],
    { input, encoding: 'utf8', env: { PATH: '' } },
  )
  assert.equal(run.status, 0, run.stderr)
  assert.doesNotMatch(
    run.stdout.slice(0, -1),
    /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u,
  )
  return JSON.parse(run.stdout)
}

test('offline merge observation escapes terminal controls without changing the failure reason', () => {
  const name = 'lint\u202e\u2066\u009b\u2028\u2029🔍'
  const failed = { ...attempt, id: 'lint', name, conclusion: 'FAILURE' }
  const page = proposal(
    {},
    connection(check, {
      ...check,
      ...failed,
      checkSuite: { checkRuns: connection(failed) },
    }),
  )
  const report = predict(JSON.stringify({ page, evidence }))
  assert.equal(report.status, 'blocked')
  assert.equal(report.reasons[0].reason, `Required check ${name}: FAILURE`)
})

test('offline merge observation names the exact integration without granting authority', () => {
  const report = predict(JSON.stringify({ page: proposal(), evidence }))
  assert.deepEqual(report, {
    status: 'would-merge',
    authority: 'denied',
    revision,
    reasons: [],
  })
})

test('offline merge observation rejects a merge that names itself as a parent', () => {
  for (const oid of [revision.base, revision.head]) {
    const page = proposal({ potentialMergeCommit: { ...merge, oid } })
    const report = predict(
      JSON.stringify({
        page,
        evidence: { ...evidence, revision: { ...revision, merge: oid } },
      }),
    )
    assert.equal(report.status, 'unknown')
    assert.match(JSON.stringify(report.reasons), /object identity/i)
  }
})

test('offline merge observation requires main even when another branch is the default', () => {
  const page = proposal({ baseRefName: 'release' })
  page.data.repository.defaultBranchRef.name = 'release'
  const result = predict(
    JSON.stringify({
      page,
      evidence: { ...evidence, revision: { ...revision, branch: 'release' } },
    }),
  )
  assert.equal(result.status, 'blocked')
  assert.match(JSON.stringify(result.reasons), /Target is not main/)
})

test('offline merge observation needs a distinct review to withdraw an objection', () => {
  const objection = {
    ...approved,
    state: 'CHANGES_REQUESTED',
    submittedAt: '2026-12-12T23:59:59Z',
  }
  function report(url: string, submittedAt = approved.submittedAt) {
    const page = proposal({
      reviews: connection(objection, { ...approved, url, submittedAt }),
    })
    return predict(JSON.stringify({ page, evidence }))
  }
  assert.equal(report(`${url}#pullrequestreview-2`).status, 'would-merge')
  assert.equal(
    report(`${url}#pullrequestreview-2`, '2026-12-13T00:00:01Z').status,
    'unknown',
  )
  assert.equal(report(url).status, 'unknown')
  assert.equal(report(`${url}#`).status, 'unknown')
  const duplicate = report(objection.url)
  assert.equal(duplicate.status, 'unknown')
  assert.match(JSON.stringify(duplicate.reasons), /review identity/i)
  assert.equal(report(objection.url, objection.submittedAt).status, 'unknown')
  const other = { ...approved, author: { __typename: 'User', id: 'bob' } }
  const separate = { ...objection, url: `${url}#pullrequestreview-2` }
  for (const ambiguous of [
    other,
    { ...approved, commit: { oid: revision.base } },
    { ...approved, submittedAt: objection.submittedAt },
  ]) {
    for (const pair of [
      [approved, ambiguous],
      [ambiguous, approved],
    ]) {
      const disputed = proposal({ reviews: connection(separate, ...pair) })
      assert.equal(
        predict(JSON.stringify({ page: disputed, evidence })).status,
        'blocked',
      )
      const renewed = proposal({
        reviews: connection(separate, ...pair, {
          ...approved,
          url: `${url}#pullrequestreview-3`,
        }),
      })
      assert.equal(
        predict(JSON.stringify({ page: renewed, evidence })).status,
        'unknown',
      )
    }
  }
  for (const pair of [
    [objection, other],
    [other, objection],
    [objection, approved],
  ]) {
    const conflicting = proposal({ reviews: connection(...pair) })
    assert.equal(
      predict(JSON.stringify({ page: conflicting, evidence })).status,
      'unknown',
    )
    const independent = proposal({
      reviews: connection(...pair, separate),
    })
    assert.equal(
      predict(JSON.stringify({ page: independent, evidence })).status,
      'blocked',
    )
  }
  assert.equal(report(`${objection.url} `).status, 'unknown')
  assert.equal(
    report('https://github.com/acme/api/pull/8#pullrequestreview-2').status,
    'unknown',
  )
  const author = { __typename: 'User', id: ' ' }
  const page = proposal({
    reviews: connection(
      approved,
      { ...objection, author, url: `${url}#pullrequestreview-2` },
      { ...approved, author, url: `${url}#pullrequestreview-3` },
    ),
  })
  assert.equal(predict(JSON.stringify({ page, evidence })).status, 'blocked')
})

test('offline merge observation distinguishes an unknown PR state from closure', () => {
  for (const [change, expected] of [
    [{ state: undefined }, 'unknown'],
    [{ state: 'OTHER' }, 'unknown'],
    [{ isDraft: 'false' }, 'unknown'],
    [{ state: 'CLOSED' }, 'blocked'],
    [{ state: 'MERGED' }, 'blocked'],
    [{ state: null, labels: connection({ name: 'hold' }) }, 'blocked'],
  ] as const) {
    const page = proposal(change)
    assert.equal(predict(JSON.stringify({ page, evidence })).status, expected)
  }
})

test('offline merge observation needs distinct labels to rule out a hold', () => {
  for (const [names, expected] of [
    [['bug', 'docs'], 'would-merge'],
    [['bug', 'bug'], 'unknown'],
    [['bug', 'BUG'], 'unknown'],
    [['bug', ' '], 'unknown'],
    [['hold', 'HOLD'], 'blocked'],
  ] as const) {
    const page = proposal({
      labels: connection(...names.map((name) => ({ name }))),
    })
    assert.equal(predict(JSON.stringify({ page, evidence })).status, expected)
  }
})

test('offline merge observation retains blockers despite four reported passes', () => {
  const held = proposal(
    { labels: connection({ name: 'hold' }) },
    connection({ ...check, name: { toString: null } }),
  )
  const result = predict(JSON.stringify({ page: held, evidence }))
  assert.equal(result.status, 'blocked')
  assert.deepEqual(result.revision, revision)
  assert.match(JSON.stringify(result.reasons), /hold/i)
  for (const [change, reason] of [
    [{ headRepository: { nameWithOwner: 'other/api' } }, /fork/i],
    [{ labels: connection({ name: 'Hold' }) }, /hold/i],
    [{ labels: connection({ name: 'Hold' }), baseRefName: {} }, /hold/i],
    [
      {
        labels: connection({ name: 'Hold' }),
        reviews: connection(
          { ...approved, state: 'CHANGES_REQUESTED' },
          {
            ...approved,
            url: `${url}#pullrequestreview-2`,
            submittedAt: { toString: null },
          },
        ),
      },
      /hold/i,
    ],
    [
      {
        labels: connection({ name: 'Hold' }),
        reviews: { totalCount: 1, nodes: {} },
      },
      /hold/i,
    ],
    [{ isDraft: true }, /Draft/],
    [
      {
        reviews: connection(approved, {
          ...approved,
          url: `${url}#pullrequestreview-2`,
          state: 'CHANGES_REQUESTED',
        }),
      },
      /objection/,
    ],
    [
      {
        closingIssuesReferences: connection({
          ...issue,
          blockedBy: connection({
            url: 'https://github.com/acme/api/issues/1',
            state: 'OPEN',
          }),
        }),
      },
      /Open blocker/,
    ],
  ] as const) {
    const report = predict(JSON.stringify({ page: proposal(change), evidence }))
    assert.equal(report.status, 'blocked')
    assert.match(JSON.stringify(report.reasons), reason)
  }
  const failed = { ...attempt, id: 'old', conclusion: 'FAILURE' }
  const checks = connection({
    ...check,
    checkSuite: { checkRuns: connection(failed, attempt) },
  })
  const report = predict(
    JSON.stringify({ page: proposal({}, checks), evidence }),
  )
  assert.equal(report.status, 'blocked')
  assert.match(JSON.stringify(report.reasons), /also recorded FAILURE/)
})

const lintJob = { ...attempt, id: 'lint', name: 'lint', url: `${url}/checks/3` }

test('offline merge observation retains a required failure without an attempt ID', () => {
  const failed = {
    name: 'check',
    conclusion: 'FAILURE',
    url: `${url}/checks/1`,
  }
  const checks = connection({
    ...check,
    checkSuite: { checkRuns: connection(failed, attempt) },
  })
  const report = predict(
    JSON.stringify({ page: proposal({}, checks), evidence }),
  )
  assert.equal(report.status, 'blocked')
  assert.match(JSON.stringify(report.reasons), /also recorded FAILURE/)
})

test('offline merge observation counts distinct review threads on this PR', () => {
  function replay(link: string, isResolved = true) {
    const reviewThreads = connection(
      {
        isResolved: true,
        comments: { nodes: [{ url: `${url}#discussion_r1` }] },
      },
      { isResolved, comments: { nodes: [{ url: link }] } },
    )
    return predict(
      JSON.stringify({ page: proposal({ reviewThreads }), evidence }),
    ).status
  }
  assert.equal(replay(`${url}#discussion_r2`), 'would-merge')
  assert.equal(replay(`${url}#discussion_r1`), 'unknown')
  assert.equal(replay(`${url}0#discussion_r2`), 'unknown')
  assert.equal(replay(`${url}#discussion_r1`, false), 'blocked')
})

test('offline merge observation reconciles closing issues and shared parents', () => {
  const parent = { ...issue, url: `${issue.url}1` }
  const first = { ...issue, parent }
  const second = { ...first, url: `${issue.url}2` }
  const dependency = { url: `${issue.url}3`, state: 'CLOSED' }
  function replay(...issues: unknown[]) {
    const page = proposal({ closingIssuesReferences: connection(...issues) })
    return predict(JSON.stringify({ page, evidence })).status
  }
  assert.equal(replay(first, second), 'would-merge')
  assert.equal(replay(first, issue), 'unknown')
  assert.equal(
    replay({ ...issue, blockedBy: connection(dependency, dependency) }),
    'unknown',
  )
  for (const state of ['CLOSED', 'OPEN']) {
    const blockedBy = connection({ ...dependency, state })
    assert.equal(
      replay(first, { ...second, parent: { ...parent, blockedBy } }),
      state === 'OPEN' ? 'blocked' : 'unknown',
    )
  }
})

test('offline merge observation rejects conflicting conclusions for the same attempt', () => {
  const failed = { ...attempt, conclusion: 'FAILURE' }
  const checks = connection({
    ...check,
    checkSuite: { checkRuns: connection(failed, attempt) },
  })
  const report = predict(
    JSON.stringify({ page: proposal({}, checks), evidence }),
  )
  assert.equal(report.status, 'unknown')
  assert.match(JSON.stringify(report.reasons), /current attempt/)
  function acrossSuites(other: typeof attempt, shared = false) {
    const first = shared
      ? { ...check, checkSuite: { checkRuns: connection(attempt, lintJob) } }
      : check
    const contexts = connection(first, {
      ...check,
      ...lintJob,
      checkSuite: { checkRuns: connection(lintJob, other) },
    })
    return predict(JSON.stringify({ page: proposal({}, contexts), evidence }))
  }
  assert.equal(acrossSuites(attempt, true).status, 'would-merge')
  assert.equal(acrossSuites(attempt).status, 'unknown')
  assert.equal(acrossSuites(failed, true).status, 'unknown')
  assert.equal(acrossSuites(failed).status, 'unknown')
  assert.equal(
    acrossSuites({ ...failed, id: 'old', url: `${url}/checks/1` }).status,
    'unknown',
  )
})

test('offline merge observation validates optional suites that can report required jobs', () => {
  function report(checkRuns: ReturnType<typeof connection>) {
    const contexts = connection(check, {
      ...check,
      ...lintJob,
      isRequired: false,
      checkSuite: { checkRuns },
    })
    return predict(JSON.stringify({ page: proposal({}, contexts), evidence }))
  }
  assert.equal(report(connection(lintJob)).status, 'would-merge')
  for (const [status, conclusion, expected] of [
    ['COMPLETED', null, 'unknown'],
    ['COMPLETED', undefined, 'unknown'],
    ['COMPLETED', '', 'unknown'],
    ['COMPLETED', 1, 'unknown'],
    ['COMPLETED', 'BOGUS', 'unknown'],
    ['BOGUS', null, 'unknown'],
    ['IN_PROGRESS', 'SUCCESS', 'unknown'],
    ['IN_PROGRESS', null, 'would-merge'],
  ] as const) {
    const job = { ...lintJob, conclusion }
    const contexts = connection(check, {
      ...check,
      ...job,
      status,
      isRequired: false,
      checkSuite: { checkRuns: connection(job) },
    })
    const page = proposal({}, contexts)
    assert.equal(predict(JSON.stringify({ page, evidence })).status, expected)
  }
  assert.equal(report({ nodes: [lintJob], totalCount: 101 }).status, 'unknown')
  for (const name of [' ', {}]) {
    const old = { ...attempt, id: 'old', name, conclusion: 'FAILURE' }
    assert.equal(report(connection(lintJob, old)).status, 'unknown')
  }
  assert.equal(
    report(connection(lintJob, { ...attempt, id: ' ', conclusion: 'FAILURE' }))
      .status,
    'unknown',
  )
})

test('an optional failure is not a retry of a required status or job with the same name', () => {
  const failed = {
    ...attempt,
    id: 'optional',
    name: 'lint',
    conclusion: 'FAILURE',
    url: `${url}/checks/3`,
  }
  const optional = {
    ...check,
    ...failed,
    isRequired: false,
    checkSuite: { checkRuns: connection(failed) },
  }
  const passed = {
    ...attempt,
    id: 'required',
    name: 'lint',
    url: `${url}/checks/4`,
  }
  for (const required of [
    { context: 'lint', isRequired: true, state: 'SUCCESS' },
    { ...check, ...passed, checkSuite: { checkRuns: connection(passed) } },
    {
      ...check,
      ...passed,
      checkSuite: { checkRuns: connection(passed, failed) },
    },
  ]) {
    const shared =
      'checkSuite' in required && required.checkSuite.checkRuns.totalCount === 2
    const other = shared
      ? { ...optional, checkSuite: required.checkSuite }
      : optional
    const page = proposal({}, connection(check, required, other))
    assert.equal(
      predict(JSON.stringify({ page, evidence })).status,
      'would-merge',
    )
  }
  const retry = {
    ...check,
    ...passed,
    checkSuite: { checkRuns: connection(passed, failed) },
  }
  const page = proposal({}, connection(check, retry))
  assert.equal(predict(JSON.stringify({ page, evidence })).status, 'blocked')
  const shared = { ...optional, checkSuite: retry.checkSuite }
  const sibling = { ...passed, id: 'sibling', name: 'preview' }
  const complete = connection(passed, failed, sibling)
  const requiredJob = { ...retry, checkSuite: { checkRuns: complete } }
  const optionalJob = { ...shared, checkSuite: { checkRuns: complete } }
  for (const checkRuns of [connection(sibling), complete]) {
    const preview = { ...optional, ...sibling, checkSuite: { checkRuns } }
    for (const jobs of [
      [requiredJob, optionalJob, preview],
      [requiredJob, preview, optionalJob],
      [optionalJob, requiredJob, preview],
      [optionalJob, preview, requiredJob],
      [preview, requiredJob, optionalJob],
      [preview, optionalJob, requiredJob],
    ]) {
      const page = proposal({}, connection(check, ...jobs))
      assert.equal(
        predict(JSON.stringify({ page, evidence })).status,
        checkRuns === complete ? 'would-merge' : 'blocked',
      )
    }
  }
  for (const checkRuns of [
    connection(passed, failed, { ...sibling, conclusion: undefined }),
    connection(passed, failed, { ...sibling, conclusion: 'BOGUS' }),
    connection(passed, failed, sibling, sibling),
    { ...complete, totalCount: 4 },
  ]) {
    const required = { ...retry, checkSuite: { checkRuns } }
    const other = { ...shared, checkSuite: { checkRuns: complete } }
    for (const jobs of [
      [required, other],
      [other, required],
    ]) {
      const page = proposal({}, connection(check, ...jobs))
      assert.equal(
        predict(JSON.stringify({ page, evidence })).status,
        'blocked',
      )
    }
  }
  for (const other of [
    { ...sibling, id: 'different' },
    { ...sibling, conclusion: 'FAILURE' },
  ]) {
    const first = {
      ...retry,
      checkSuite: { checkRuns: connection(passed, failed, sibling) },
    }
    const second = {
      ...shared,
      checkSuite: { checkRuns: connection(passed, failed, other) },
    }
    for (const jobs of [
      [first, second],
      [second, first],
    ]) {
      const page = proposal({}, connection(check, ...jobs))
      assert.equal(
        predict(JSON.stringify({ page, evidence })).status,
        'blocked',
      )
    }
  }
  const reversed = {
    ...shared,
    checkSuite: { checkRuns: connection(failed, passed) },
  }
  for (const jobs of [
    [retry, reversed],
    [reversed, retry],
  ]) {
    const page = proposal({}, connection(check, ...jobs))
    assert.equal(
      predict(JSON.stringify({ page, evidence })).status,
      'would-merge',
    )
  }
  for (const conflict of [
    { ...shared, name: 'other' },
    { ...shared, conclusion: 'SUCCESS' },
    { ...shared, status: 'IN_PROGRESS' },
    { ...shared, checkSuite: null },
    optional,
    {
      ...shared,
      checkSuite: { checkRuns: connection(failed, { ...passed, id: 'other' }) },
    },
  ]) {
    for (const jobs of [
      [retry, conflict],
      [conflict, retry],
    ]) {
      const page = proposal({}, connection(check, ...jobs))
      const report = predict(JSON.stringify({ page, evidence }))
      assert.equal(report.status, 'blocked')
      assert.match(JSON.stringify(report.reasons), /also recorded FAILURE/)
    }
  }
})

test('offline merge observation retains required failures without usable rollup names', () => {
  const old = { ...lintJob, id: 'old', conclusion: 'FAILURE' }
  const retry = {
    ...check,
    id: lintJob.id,
    checkSuite: { checkRuns: connection(old, lintJob) },
  }
  for (const name of [undefined, ' ', { toString: null }]) {
    for (const item of [
      { ...retry, name, checkSuite: null, conclusion: 'FAILURE' },
      { ...retry, name },
      { context: name, state: 'FAILURE', isRequired: true },
    ]) {
      const page = proposal({}, connection(check, item))
      const report = predict(JSON.stringify({ page, evidence }))
      assert.equal(report.status, 'blocked')
      assert.match(JSON.stringify(report.reasons), /FAILURE/)
    }
  }
})

test('offline merge observation treats a recovered check name as mandatory', () => {
  const failed = { ...attempt, conclusion: 'FAILURE' }
  for (const isRequired of [false, undefined]) {
    for (const runs of [
      [failed],
      [attempt, { ...failed, id: 'old' }],
    ] as const) {
      const job = {
        ...check,
        name: undefined,
        isRequired,
        conclusion: runs[0].conclusion,
        checkSuite: { checkRuns: connection(...runs) },
      }
      const page = proposal({}, connection(job))
      assert.equal(
        predict(JSON.stringify({ page, evidence })).status,
        'blocked',
      )
      const optional = {
        ...job,
        id: 'lint',
        checkSuite: {
          checkRuns: connection(
            ...runs.map((run) => ({
              ...run,
              name: 'lint',
              id: run.id === attempt.id ? 'lint' : run.id,
            })),
          ),
        },
      }
      const control = proposal({}, connection(check, optional))
      assert.equal(
        predict(JSON.stringify({ page: control, evidence })).status,
        'unknown',
      )
    }
  }
})

test('offline merge observation rejects a job mixed with a status context', () => {
  const mixed = { ...check, context: 'lint', state: 'FAILURE' }
  const page = proposal({}, connection(mixed))
  assert.equal(predict(JSON.stringify({ page, evidence })).status, 'unknown')
})

test('offline merge observation rejects contradictory requirements on one rollup job', () => {
  const contexts = connection(check, { ...check, isRequired: false })
  const page = proposal({}, contexts)
  assert.equal(predict(JSON.stringify({ page, evidence })).status, 'unknown')
  const lint = { context: 'lint', isRequired: true, state: 'SUCCESS' }
  const conflict = { context: 'lint', isRequired: false, state: 'FAILURE' }
  for (const [statuses, expected] of [
    [[lint], 'would-merge'],
    [[lint, conflict], 'unknown'],
    [[conflict, lint], 'unknown'],
  ] as const) {
    const page = proposal({}, connection(check, ...statuses))
    assert.equal(predict(JSON.stringify({ page, evidence })).status, expected)
  }
})

test('offline merge observation needs an identified user on the current head', () => {
  for (const review of [
    { ...approved, submittedAt: '2026-02-30T00:00:00Z' },
    { ...approved, submittedAt: '' },
    { ...approved, author: { __typename: 'User', id: {} } },
    { ...approved, author: { __typename: 'Bot', id: 'agent' } },
    { ...approved, commit: { oid: revision.base } },
  ]) {
    const page = proposal({ reviews: connection(review) })
    assert.equal(predict(JSON.stringify({ page, evidence })).status, 'unknown')
  }
})

test('offline merge observation keeps only current failures despite extra evidence or revision keys', () => {
  const page = proposal()
  for (const extra of [
    { ...evidence, unexpected: true },
    { ...evidence, revision: { ...revision, unexpected: true } },
  ]) {
    assert.equal(
      predict(JSON.stringify({ page, evidence: extra })).status,
      'unknown',
    )
    const failed = { ...extra, checks: 'failed' }
    const report = predict(JSON.stringify({ page, evidence: failed }))
    assert.equal(report.status, 'blocked')
    assert.match(JSON.stringify(report.reasons), /checks: failed/)
    const stale = {
      ...failed,
      revision: { ...extra.revision, head: 'e'.repeat(40) },
    }
    assert.equal(
      predict(JSON.stringify({ page, evidence: stale })).status,
      'unknown',
    )
  }
})

test('offline merge observation keeps a current failure despite a missing review result', () => {
  const partial = { ...evidence, checks: 'failed', reviews: undefined }
  const page = proposal()
  for (const reviews of [undefined, null, 'invalid', {}]) {
    const report = predict(
      JSON.stringify({ page, evidence: { ...partial, reviews } }),
    )
    assert.equal(report.status, 'blocked')
    assert.match(JSON.stringify(report.reasons), /checks: failed/)
  }
  const stale = { ...partial, revision: { ...revision, head: 'e'.repeat(40) } }
  assert.equal(
    predict(JSON.stringify({ page, evidence: stale })).status,
    'unknown',
  )
})

test('offline merge observation requires independent, current evidence and a read-only observer', () => {
  const admin = proposal()
  admin.data.repository.viewerPermission = 'ADMIN'
  for (const [snapshot, reason] of [
    [proposal({ baseRefName: undefined }), /branch/],
    [admin, /authority/],
    [proposal({ headRepository: null }), /repository/],
    [proposal({ headRepository: { nameWithOwner: {} } }), /repository/],
    [proposal({ headRepository: { nameWithOwner: 'acme' } }), /repository/],
    [proposal({ reviews: connection() }), /approval/],
    [proposal({ reviewRequests: connection({}) }), /invitation/],
    [proposal({}, connection()), /Missing required check/],
  ] as const) {
    const report = predict(JSON.stringify({ page: snapshot, evidence }))
    assert.equal(report.status, 'unknown')
    assert.match(JSON.stringify(report.reasons), reason)
  }
  for (const field of ['head', 'base', 'tree', 'url', 'updatedAt']) {
    const stale = {
      ...evidence,
      revision: { ...revision, [field]: 'e'.repeat(40) },
    }
    const report = predict(
      JSON.stringify({ page: proposal(), evidence: stale }),
    )
    assert.equal(report.status, 'unknown')
    assert.match(JSON.stringify(report.reasons), new RegExp(field))
  }
  const raw = JSON.stringify({ page: proposal(), evidence })
  assert.equal(
    predict(raw.replace('"checks":', '"checks":"failed","checks":')).status,
    'unknown',
  )
  assert.equal(predict(JSON.stringify({ page: proposal() })).status, 'unknown')
})

function replay(input: unknown, ...args: string[]) {
  return spawnSync(
    process.execPath,
    ['scripts/eligibility.ts', '7', '--replay', ...args],
    { input: JSON.stringify(input), encoding: 'utf8', env: { PATH: '' } },
  )
}

const eventPR = {
  number: 7,
  base: { ref: 'main', sha: revision.base },
  head: { sha: revision.head, repo: { full_name: 'fork/api' } },
}

function report(
  input: unknown,
  signal: Record<string, unknown> | null = {},
  trusted = revision.base,
  ghPath = '',
  cwd = process.cwd(),
  observer = resolve('scripts/observe.ts'),
) {
  mkdirSync('.amp/in/orb-backup', { recursive: true })
  const dir = mkdtempSync(resolve('.amp/in/orb-backup/report-'))
  try {
    const event = signal
      ? {
          workflow_run: {
            event: 'pull_request',
            path: '.github/workflows/signal.yml',
            repository: { full_name: 'acme/api' },
            head_sha: revision.head,
            pull_requests: [eventPR],
            ...signal,
          },
        }
      : { inputs: { pr: '7' } }
    writeFileSync(`${dir}/event`, JSON.stringify(event))
    const run = spawnSync(
      process.execPath,
      [observer, ...(input === undefined ? [] : ['--replay'])],
      {
        cwd,
        input: JSON.stringify(input),
        encoding: 'utf8',
        env: {
          PATH: ghPath,
          GITHUB_REPOSITORY: 'acme/api',
          TRUSTED_SHA: trusted,
          GITHUB_EVENT_NAME: signal ? 'workflow_run' : 'workflow_dispatch',
          GITHUB_EVENT_PATH: `${dir}/event`,
          GITHUB_OUTPUT: `${dir}/output`,
          GITHUB_STEP_SUMMARY: `${dir}/summary`,
        },
      },
    )
    assert.equal(run.status, 0, run.stderr)
    const output = readFileSync(`${dir}/output`, 'utf8')
    assert.match(output, /^report=.+\n$/)
    return {
      result: JSON.parse(output.slice(7)),
      summary: readFileSync(`${dir}/summary`, 'utf8'),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('Actions checks synthetic attestations without trusting a PR record', () => {
  const claim = readFileSync('docs/operations/attestation.example.json', 'utf8')
  const { result, summary } = report(page({ body: claim }))
  assert.equal(result.attestation, 'unverified')
  assert.equal(result.status, report(page()).result.status)
  const forged = report(page({ body: claim.replace('acme/api', 'acme/other') }))
  assert.deepEqual(forged.result.fixtures, result.fixtures)
  assert.deepEqual(result.fixtures, {
    status: 'matched',
    cases: {
      'untrusted origin': 'valid',
      'wrong repository': 'invalid',
      'moved base': 'invalid',
      'moved head': 'invalid',
      'wrong tree': 'invalid',
      'stale decision': 'invalid',
      'missing hash': 'invalid',
      'failed required check': 'invalid',
      'unjustified skip': 'invalid',
    },
  })
  assert.match(summary, /Live attestation: unverified/)
  assert.match(summary, /Attestation fixtures only.*matched/)
  assert.doesNotMatch(summary + JSON.stringify(result), /confirmation-8/)
})

test('fixture failures do not change live trust or eligibility', (t) => {
  const input = page()
  const baseline = report(input).result
  const root = mkdtempSync(resolve('.amp/in/orb-backup/fixtures-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  cpSync('scripts', `${root}/scripts`, { recursive: true })
  mkdirSync(`${root}/docs/operations`, { recursive: true })
  const file = 'docs/operations/attestation.example.json'
  const example = JSON.parse(readFileSync(file, 'utf8'))
  example.record.repository = 'acme/other'
  for (const status of ['incomplete', 'mismatch']) {
    if (status === 'mismatch')
      writeFileSync(`${root}/${file}`, JSON.stringify(example))
    const { result, summary } = report(
      input,
      {},
      revision.base,
      '',
      root,
      `${root}/scripts/observe.ts`,
    )
    assert.equal(result.fixtures.status, status)
    if (status === 'mismatch')
      assert.equal(result.fixtures.cases['untrusted origin'], 'mismatch')
    assert.ok(summary.includes(`Attestation fixtures only | ${status}`))
    assert.equal(result.attestation, 'unverified')
    assert.equal(result.observation, baseline.observation)
    assert.equal(result.status, baseline.status)
    assert.deepEqual(result.reasons, baseline.reasons)
  }
})

test('Actions previews the local reviews and separately lists verification changes', (t) => {
  mkdirSync('.amp/in/orb-backup', { recursive: true })
  const cwd = mkdtempSync(resolve('.amp/in/orb-backup/reviews-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  function git(...args: string[]) {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
    }).trim()
  }
  function commit() {
    git('add', '.')
    git('commit', '-qm', 'change')
    return git('rev-parse', 'HEAD')
  }
  git('init', '-q')
  git('config', 'user.name', 'Alice')
  git('config', 'user.email', 'alice@example.org')
  mkdirSync(`${cwd}/scripts`)
  for (const file of ['measure.ts', 'measure.json', 'verification-inputs.ts'])
    writeFileSync(`${cwd}/scripts/${file}`, readFileSync(`scripts/${file}`))
  mkdirSync(`${cwd}/.github/workflows`, { recursive: true })
  writeFileSync(`${cwd}/.github/workflows/check.yml`, 'private contents')
  const base = commit()
  writeFileSync(`${cwd}/README.md`, 'unrelated')
  const unrelated = commit()
  git('mv', '.github/workflows/check.yml', 'notes')
  const moved = commit()
  writeFileSync(`${cwd}/scripts/measure.json`, '{}')
  mkdirSync(`${cwd}/packages/engine/src/cli`, { recursive: true })
  writeFileSync(`${cwd}/packages/engine/src/cli/index.ts`, 'private contents')
  const combined = commit()
  git('checkout', '-q', base)
  function observation(head: string, tip = head) {
    return page({
      baseRefOid: base,
      headRefOid: head,
      baseRef: { target: { oid: base } },
      headRef: { target: { oid: tip } },
      potentialMergeCommit: null,
    })
  }
  function preview(head: string, tip = head) {
    return report(observation(head, tip), null, base, process.env.PATH, cwd)
  }
  for (const head of [unrelated, moved, combined]) {
    const { result, summary } = preview(head)
    const local = JSON.parse(
      execFileSync(process.execPath, ['scripts/measure.ts', base, head], {
        cwd,
        encoding: 'utf8',
      }),
    )
    const { reviews, inventory } = result
    assert.deepEqual(reviews.required, [
      'standards_review',
      'requirements_review',
      ...local.specialists,
      ...(local.security ? ['security'] : []),
    ])
    assert.equal(reviews.small, local.small)
    assert.equal(
      inventory.total,
      head === unrelated ? 0 : head === moved ? 1 : 2,
    )
    assert.match(summary, /No reviewers run/)
    assert.doesNotMatch(summary, /private contents/)
    if (head === unrelated) assert.match(summary, /Skipped.*ci_security_review/)
    else assert.match(summary, /deleted .github\/workflows\/check.yml/)
    if (head === combined)
      assert.match(summary, /modified scripts\/measure.json/)
  }
  for (const { result } of [preview(moved, combined), preview(revision.head)]) {
    assert.equal(result.reviews.status, 'incomplete')
    assert.equal(result.reviews.skipped, undefined)
  }
  git('update-ref', 'refs/pull/7/head', combined)
  git('clone', '-q', '--depth=1', `file://${cwd}`, 'trusted')
  writeFileSync(
    `${cwd}/gh`,
    `#!/bin/sh\nprintf '%s' '${JSON.stringify(observation(combined))}'\n`,
    { mode: 0o755 },
  )
  function live() {
    return report(
      undefined,
      null,
      base,
      `${cwd}:${process.env.PATH}`,
      `${cwd}/trusted`,
    ).result
  }
  assert.deepEqual(live().reviews, preview(combined).result.reviews)
  assert.equal(git('-C', 'trusted', 'rev-parse', 'HEAD'), base)
  git('update-ref', 'refs/pull/7/head', moved)
  assert.equal(live().reviews.status, 'incomplete')
})

const comparison = {
  base_commit: { sha: revision.base },
  commits: [{ sha: revision.head }],
}

test('Actions previews both sides of a move even without a closing issue', () => {
  const paths = ['scripts/ready.test.ts', '.agents/skills/implement/SKILL.md']
  const { result, summary } = report({
    ...page({ changedFiles: 1, closingIssuesReferences: connection() }),
    comparison: {
      ...comparison,
      files: [
        { status: 'renamed', previous_filename: paths[0], filename: paths[1] },
      ],
    },
  })
  assert.equal(result.observation, 'incomplete')
  assert.equal(result.evaluation.status, 'selected')
  assert.equal(result.evaluation.tier, 'focused')
  assert.deepEqual(result.evaluation.cases, ['build', 'test:ready'])
  assert.equal(result.evaluation.estimateMicros, 0)
  assert.match(summary, /focused.*build.*test:ready/)
  assert.match(summary, /No evaluations run/)
})

test('a swap or a recreated rename source keeps both evaluation cases', () => {
  const source = 'scripts/ready.ts'
  const target = 'scripts/measure.ts'
  for (const replacement of [
    { status: 'added', filename: source },
    { status: 'renamed', previous_filename: target, filename: source },
  ]) {
    const { result } = report({
      ...page({ changedFiles: 2 }),
      comparison: {
        ...comparison,
        files: [
          { status: 'renamed', previous_filename: source, filename: target },
          replacement,
        ],
      },
    })
    assert.equal(result.evaluation.tier, 'focused')
    assert.deepEqual(result.evaluation.cases, ['measure', 'ready'])
    assert.equal(result.evaluation.estimateMicros, 0)
  }
})

test('the preview agrees with the offline selector and never publishes patches or campaign data', () => {
  for (const filename of [
    'scripts/ready.test.ts',
    'scripts/ready.ts',
    'AGENTS.md',
    'README.md',
  ]) {
    const local = spawnSync(process.execPath, ['scripts/evaluations.ts'], {
      input: JSON.stringify({ revision: revision.head, paths: [filename] }),
      encoding: 'utf8',
      env: { PATH: '' },
    })
    assert.equal(local.status, 0)
    const { tier, cases, estimateMicros } = JSON.parse(local.stdout)
    const { result, summary } = report(
      {
        ...page({ changedFiles: 1 }),
        comparison: {
          ...comparison,
          files: [
            {
              status: 'removed',
              filename,
              patch: 'private',
              campaign: { model: 'private' },
            },
          ],
        },
      },
      null,
    )
    assert.equal(result.evaluation.tier, tier)
    assert.deepEqual(result.evaluation.cases, cases)
    assert.equal(result.evaluation.estimateMicros, estimateMicros)
    assert.ok(
      result.evaluation.reason && summary.includes(result.evaluation.reason),
    )
    assert.doesNotMatch(summary + JSON.stringify(result), /private/)
  }
})

test('partial, inconsistent or oversized selections leave the estimate unknown', () => {
  const file = { status: 'added', filename: 'README.md' }
  for (const change of [
    { files: [] },
    { commits: [{ sha: revision.base }] },
    { base_commit: { sha: revision.head } },
    { files: [{ ...file, status: 'renamed' }] },
    { files: [{ ...file, previous_filename: 'AGENTS.md' }] },
    {
      files: Array.from({ length: 21 }, (_, i) => ({
        ...file,
        filename: `scripts/${i}.test.ts`,
      })),
    },
    { files: [{ ...file, filename: '../AGENTS.md' }] },
    { files: [file, file] },
    { files: [{ ...file, filename: `scripts/${'x'.repeat(500)}.test.ts` }] },
  ]) {
    const { result, summary } = report({
      ...page({ changedFiles: change.files?.length || 1 }),
      comparison: { ...comparison, files: [file], ...change },
    })
    assert.equal(result.evaluation.status, 'incomplete')
    assert.equal(result.evaluation.estimateMicros, null)
    assert.match(summary, /Estimate unavailable/)
    assert.doesNotMatch(summary, /unrelated|xxxx/)
  }
})

test('a signal needs one PR association, never a title or a guessed number', () => {
  for (const signal of [
    { pull_requests: [] },
    { pull_requests: null },
    { pull_requests: [{ ...eventPR, number: 0 }] },
    { pull_requests: [{ ...eventPR, head: {} }] },
    { head_sha: null },
    { event: 'push' },
    { path: '.github/workflows/check.yml' },
    { repository: { full_name: 'other/api' } },
  ]) {
    const { result, summary } = report(page(), {
      ...signal,
      display_title: 'PR 7 private',
    })
    assert.equal(result.observation, 'missing')
    assert.equal(result.revision, null)
    assert.doesNotMatch(summary, /private|NaN/)
  }
  const ambiguous = report(page(), {
    pull_requests: [eventPR, { ...eventPR, number: 8 }],
  })
  assert.equal(ambiguous.result.observation, 'ambiguous')
  assert.equal(ambiguous.result.number, null)
  assert.match(ambiguous.summary, /manual refresh/i)
})

test('a fork gets the same advisory reasons as eligibility, even after a hold is removed', () => {
  const labels = [{ name: 'Hold' }]
  const held = report(page({ labels: connection(...labels) }))
  assert.equal(held.result.status, 'blocked')
  assert.match(held.summary, /PR on hold/)
  const { result, summary } = report(page())
  assert.equal(result.status, 'unknown')
  assert.equal(result.observation, 'observed')
  assert.deepEqual(result.revision, revision)
  assert.equal(result.repository, 'acme/api')
  assert.equal(result.number, 7)
  assert.ok(result.elapsedMs >= 0)
  assert.doesNotMatch(summary, /PR on hold|eligible/)
  for (const reason of JSON.parse(replay(page(), '--json').stdout).reasons) {
    assert.ok(summary.includes(reason.reason))
    assert.ok(result.reasons.includes(reason.reason))
  }
  for (const value of [
    'acme/api',
    '#7',
    'main',
    revision.base,
    revision.head,
    revision.tree,
    'unknown',
    `${result.elapsedMs} ms`,
  ])
    assert.ok(summary.includes(value), value)
})

test('refresh reads draft and objections, stale events never report a current decision', () => {
  const draft = page({
    isDraft: true,
    reviews: connection({
      state: 'CHANGES_REQUESTED',
      url: `${url}/reviews/1`,
    }),
  })
  const refresh = report(draft, null)
  assert.equal(refresh.result.status, 'blocked')
  assert.match(refresh.summary, /Draft PR/)
  assert.match(refresh.summary, /Reviewer objection needs withdrawal/)
  const notified = report(draft, { draft: false, conclusion: 'failure' })
  assert.deepEqual(notified.result.reasons, refresh.result.reasons)
  assert.match(notified.summary, /current.*not.*event/i)
  for (const stale of [
    report(page(), { head_sha: revision.base }),
    ...[
      { head: { ...eventPR.head, sha: revision.base } },
      { base: { ...eventPR.base, sha: revision.head } },
      { base: { ...eventPR.base, ref: 'other' } },
    ].map((fields) =>
      report(page(), { pull_requests: [{ ...eventPR, ...fields }] }),
    ),
    report(page(), null, revision.head),
  ]) {
    assert.equal(stale.result.observation, 'stale')
    assert.equal(stale.result.status, 'unknown')
    assert.match(stale.summary, /stale/)
  }
})

test('a refresh cannot update a lagging PR base or clear a hold', () => {
  const tip = 'e'.repeat(40)
  const labels = [{ name: 'hold' }]
  const lagging = page({
    baseRef: { target: { oid: tip } },
    mergeStateStatus: 'BEHIND',
    labels: connection(...labels),
  })
  for (const event of [null, {}]) {
    const { result, summary } = report(lagging, event, tip)
    assert.equal(result.observation, 'stale')
    assert.equal(result.status, 'blocked')
    assert.equal(result.revision.base, revision.base)
    assert.equal(result.revision.tree, '')
    assert.ok(result.reasons.includes('PR on hold'))
    assert.match(summary, /GitHub merge state: BEHIND/)
    assert.match(summary, /Update the PR branch/)
    assert.doesNotMatch(summary, /Refresh on main/)
  }
})

test('a moved tip or mismatched merge parents cannot attach a tree to the wrong revision', () => {
  const moved = { target: { oid: 'e'.repeat(40) } }
  for (const fields of [
    { baseRef: moved },
    { headRef: moved },
    {
      potentialMergeCommit: {
        ...merge,
        parents: connection(moved.target, { oid: revision.head }),
      },
    },
  ]) {
    const { result, summary } = report(page(fields))
    assert.equal(result.observation, 'stale')
    assert.equal(result.revision.tree, '')
    assert.ok(!summary.includes(revision.tree))
  }
})

test('a partial parent page hides the tree but preserves independent blockers', () => {
  const labels = [{ name: 'hold' }]
  const held = report(
    page({
      labels: connection(...labels),
      potentialMergeCommit: {
        ...merge,
        parents: { totalCount: 2, nodes: [{ oid: revision.base }] },
      },
    }),
  )
  assert.equal(held.result.observation, 'incomplete')
  assert.equal(held.result.status, 'blocked')
  assert.equal(held.result.revision.tree, '')
  assert.match(held.summary, /PR on hold/)
  const complete = report(page({ labels: connection(...labels) }))
  assert.equal(complete.result.observation, 'observed')
  assert.equal(complete.result.revision.tree, revision.tree)
  const released = report(page(), { labels })
  assert.equal(released.result.observation, 'observed')
  assert.doesNotMatch(released.summary, /PR on hold/)
})

for (const [fault, node] of [
  ['null node', null],
  ['missing name', {}],
] as const) {
  test(`incomplete labels (${fault}) keep the hold and revision`, () => {
    const hold = { name: 'hold' }
    const { result, summary } = report(page({ labels: connection(hold, node) }))
    assert.equal(result.observation, 'incomplete')
    assert.equal(result.status, 'blocked')
    assert.deepEqual(result.revision, revision)
    assert.ok(result.reasons.includes('PR on hold'))
    assert.match(summary, /PR on hold/)
    assert.match(summary, /Incomplete labels|Missing label name/)
  })
}

test('partial pages, missing revisions, unsupported targets and query failures stay distinct', () => {
  const partial = report(page({ labels: { nodes: [], totalCount: 2 } }))
  assert.match(partial.summary, /Incomplete labels/)
  assert.equal(partial.result.observation, 'incomplete')
  assert.equal(
    report(page({ updatedAt: null })).result.observation,
    'incomplete',
  )
  assert.equal(report(page({ labels: null })).result.observation, 'incomplete')
  assert.equal(
    report(page({ potentialMergeCommit: null })).result.observation,
    'incomplete',
  )
  assert.equal(
    report(page({ baseRefName: 'other' }), null).result.observation,
    'unsupported',
  )
  assert.equal(
    report({ data: { repository: null } }).result.observation,
    'missing',
  )
  assert.equal(report(undefined).result.observation, 'failed')
  assert.equal(report(page({ number: 8 })).result.observation, 'missing')
})

test('a nonzero gh exit preserves a hold only with an explicit partial response', () => {
  mkdirSync('.amp/in/orb-backup', { recursive: true })
  const dir = resolve(mkdtempSync('.amp/in/orb-backup/partial-'))
  try {
    const labels = [{ name: 'hold' }]
    const data = page({ labels: connection(...labels) })
    function failed(input: unknown) {
      writeFileSync(
        `${dir}/gh`,
        `#!/bin/sh\nprintf '%s' '${JSON.stringify(input)}'\nexit 1\n`,
        { mode: 0o755 },
      )
      return report(undefined, {}, revision.base, dir)
    }
    const partial = failed({ ...data, errors: [{ message: 'private' }] })
    assert.equal(partial.result.observation, 'incomplete')
    assert.equal(partial.result.status, 'blocked')
    assert.match(partial.summary, /PR on hold/)
    assert.doesNotMatch(partial.summary, /private/)
    assert.equal(failed(data).result.observation, 'failed')
    assert.equal(failed({ errors: [{}] }).result.observation, 'failed')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a retargeted PR cannot be refreshed into a supported target', () => {
  const { result, summary } = report(page({ baseRefName: 'release' }))
  assert.equal(result.observation, 'unsupported')
  assert.doesNotMatch(summary, /refresh/i)
})

test('the summary and single output bound hostile check names and exclude private text', () => {
  const contexts = connection(
    ...Array.from({ length: 100 }, (_, i) => ({
      context: `${i}\n\x60\x60\x60\n<img>\u202e${'x'.repeat(500)}private`,
      isRequired: true,
      state: 'FAILURE',
    })),
  )
  const { result, summary } = report(page({ body: 'private' }, contexts))
  assert.equal(result.status, 'blocked')
  assert.equal(result.reasons.length, 20)
  for (const reason of result.reasons) assert.ok(reason.length <= 180)
  assert.ok(result.omitted > 0)
  for (const text of [summary, JSON.stringify(result)]) {
    assert.ok(text.length < 6000)
    assert.match(text, /Required check 0.*: FAILURE/)
    assert.doesNotMatch(text, /<img>|\u202e|private/)
  }
  assert.equal(summary.match(/```/g)?.length, 2)
})

test('attention keeps verification, invitations and objections visible together and never completes a missing PR', (t) => {
  const pages = [
    {
      data: {
        repository: {
          nameWithOwner: 'acme/api',
          defaultBranchRef: { name: 'main' },
          issues: {
            ...connection(),
            pageInfo: { hasNextPage: false, endCursor: null },
          },
          pullRequests: connection(
            ...[7, 8].map((number) => ({
              number,
              repository: { nameWithOwner: 'acme/api' },
              baseRefName: 'main',
              headRef: { name: 'feature' },
              isCrossRepository: false,
              state: 'OPEN',
              body: '',
            })),
          ),
        },
      },
    },
  ]
  const objection = `${url}#pullrequestreview-1`
  const pulls = {
    7: page(
      {
        reviewRequests: { totalCount: 1 },
        reviews: connection({ state: 'CHANGES_REQUESTED', url: objection }),
      },
      connection({ ...check, conclusion: null, status: 'IN_PROGRESS' }),
    ),
  }
  const result = spawnSync(
    process.execPath,
    ['scripts/attention.ts', '--replay', '--json'],
    {
      encoding: 'utf8',
      input: JSON.stringify({ pages, pulls }),
      env: { PATH: '' },
    },
  )
  assert.equal(result.status, 0, result.stderr)
  const queue = JSON.parse(result.stdout)
  assert.match(JSON.stringify(queue.verification), /Incomplete check check/)
  assert.match(JSON.stringify(queue.review), /invitation/)
  assert.ok(queue.review.some((r: { url: string }) => r.url === objection))
  assert.match(JSON.stringify(queue.unknown), /pull\/8/)
  assert.deepEqual(queue.completed, [])

  const partial = { ...pulls[7], errors: [{ message: 'Partial response' }] }
  const offline = spawnSync(
    process.execPath,
    ['scripts/attention.ts', '--replay', '--json'],
    {
      encoding: 'utf8',
      input: JSON.stringify({ pages, pulls: { 7: partial } }),
      env: { PATH: '' },
    },
  )
  const incomplete = JSON.parse(offline.stdout)
  assert.match(JSON.stringify(incomplete.unknown), /Partial GitHub response/)
  assert.deepEqual(incomplete.verification, queue.verification)
  assert.match(JSON.stringify(incomplete.review), /invitation/)
  assert.ok(
    incomplete.review.some(
      (r: { url: string; status: string }) =>
        r.url === objection && r.status === 'unknown',
    ),
  )

  mkdirSync('.amp/in/orb-backup', { recursive: true })
  const dir = resolve(mkdtempSync('.amp/in/orb-backup/attention-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(`${dir}/issues`, JSON.stringify(pages[0]))
  writeFileSync(`${dir}/partial`, JSON.stringify(partial))
  writeFileSync(
    `${dir}/gh`,
    `#!/bin/sh
case "$*" in
  *first=true*) exec /bin/cat "$PATH/issues" ;;
  *number=7*) /bin/cat "$PATH/partial" ;;
esac
exit 1
`,
    { mode: 0o755 },
  )
  const live = spawnSync(process.execPath, ['scripts/attention.ts', '--json'], {
    encoding: 'utf8',
    env: { PATH: dir },
  })
  assert.equal(live.status, 0, live.stderr)
  assert.equal(live.stdout, offline.stdout)
})

test('clean GitHub observations alone cannot establish integration, confirmations or authority', () => {
  const result = replay(
    {
      ...page(),
      authority: 'allowed',
      evidence,
    },
    '--json',
  )
  assert.equal(result.status, 1)
  const report = JSON.parse(result.stdout)
  assert.equal(report.status, 'unknown')
  assert.deepEqual(report.revision, revision)
  assert.equal(report.authority, 'unknown')
  assert.match(result.stdout, /confirmations/)
  assert.match(result.stdout, /Integration checks/)
  const human = replay(page()).stdout
  for (const value of Object.values(revision)) assert.ok(human.includes(value))
  const rejected = JSON.parse(replay({ errors: [{}] }, '--json').stdout)
  assert.equal(rejected.reasons[0].status, 'unknown')
  assert.match(rejected.reasons[0].url, /merge-eligibility/)
  for (const key of ['baseRefOid', 'headRefOid']) {
    assert.match(
      replay(page({ [key]: 'e'.repeat(40) })).stdout,
      /stale.*parents/i,
    )
  }
  assert.match(
    replay(page({ reviews: { nodes: [], totalCount: 1 } })).stdout,
    /incomplete.*reviews/i,
  )
  assert.match(replay({ ...page(), errors: [{}] }).stdout, /unknown.*GitHub/i)
})

test('a resolved conversation and another reviewer cannot lift a change request', () => {
  const objection = {
    state: 'CHANGES_REQUESTED',
    author: { id: 'alice' },
    url: `${url}#pullrequestreview-1`,
  }
  const approval = {
    state: 'APPROVED',
    author: { id: 'agent' },
    url: `${url}#pullrequestreview-2`,
  }
  const input = page({
    reviewDecision: 'APPROVED',
    reviews: connection(objection, approval),
    reviewThreads: connection({ isResolved: true }),
  })
  const report = JSON.parse(replay(input, '--json').stdout)
  assert.equal(report.status, 'blocked')
  assert.equal(
    report.reasons.find((r: { status: string }) => r.status === 'blocked').url,
    objection.url,
  )
  assert.match(
    replay(input).stdout,
    /blocked: .*objection.*pullrequestreview-1/,
  )
  const reviews = { nodes: [objection], totalCount: 2 }
  assert.equal(
    JSON.parse(replay(page({ reviews }), '--json').stdout).status,
    'unknown',
  )
  assert.match(
    replay(page({ reviews, reviewDecision: 'CHANGES_REQUESTED' })).stdout,
    /^blocked: .*\n[\s\S]*Changes requested/,
  )
  assert.match(
    replay(
      page({
        reviewThreads: connection({
          isResolved: false,
          comments: { nodes: [{ url: `${url}#discussion_r1` }] },
        }),
      }),
    ).stdout,
    /blocked: .*unresolved.*discussion_r1/i,
  )
  assert.match(
    replay(page({ reviewDecision: 'REVIEW_REQUIRED' })).stdout,
    /blocked: .*requested review/i,
  )
})

test('unfinished runs and pending statuses do not prove failure', () => {
  for (const pending of [
    { ...check, status: 'IN_PROGRESS', conclusion: null },
    ...['PENDING', 'EXPECTED'].map((state) => ({
      isRequired: true,
      context: 'build',
      state,
    })),
  ]) {
    const report = JSON.parse(
      replay(
        page({ mergeStateStatus: 'BLOCKED' }, connection(check, pending)),
        '--json',
      ).stdout,
    )
    assert.equal(report.status, 'unknown')
    assert.match(JSON.stringify(report.reasons), /Incomplete check/)
    const failed = page(
      { mergeStateStatus: 'BLOCKED' },
      connection({ ...check, conclusion: 'FAILURE' }, pending),
    )
    assert.equal(JSON.parse(replay(failed, '--json').stdout).status, 'blocked')
  }
})

test('report contradictory checks and native blockers even when the merge state is clean', () => {
  const dependency = {
    state: 'OPEN',
    url: 'https://github.com/acme/api/issues/1',
  }
  const input = page(
    {
      closingIssuesReferences: connection({
        ...issue,
        blockedBy: connection(dependency),
      }),
    },
    connection(check, { ...check, conclusion: 'FAILURE' }),
  )
  const result = replay(input)
  assert.match(result.stdout, /blocked: .*issues\/1/)
  assert.match(result.stdout, /blocked: .*check.*FAILURE.*pull\/7\/checks/)
  assert.match(replay(page({}, connection())).stdout, /missing.*check/i)
  assert.match(
    replay(page({ mergeStateStatus: 'BEHIND' })).stdout,
    /blocked: .*BEHIND/,
  )
  assert.match(
    replay(page({ baseRefName: 'other' })).stdout,
    /blocked: .*base/i,
  )
  assert.match(replay(page({ isDraft: true })).stdout, /blocked: .*draft/i)
})

test('a hold blocks eligibility and incomplete labels cannot clear it', () => {
  assert.match(
    replay(page({ labels: connection({ name: 'Hold' }) })).stdout,
    /blocked: .*hold/i,
  )
  assert.match(
    replay(page({ labels: { totalCount: 1, nodes: [] } })).stdout,
    /unknown: .*labels/i,
  )
})

function liveFixture(t: TestContext) {
  mkdirSync('.amp/in/orb-backup', { recursive: true })
  const dir = resolve(mkdtempSync('.amp/in/orb-backup/eligibility-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(
    `${dir}/gh`,
    `#!/bin/sh
printf '%s\\n' "$@" >> "$PATH/calls"
exec /bin/cat "$PATH/response"
`,
    { mode: 0o755 },
  )
  const file = `${dir}/evidence.json`
  function supply(value: unknown) {
    const bytes = JSON.stringify(value)
    writeFileSync(file, bytes)
    return createHash('sha256').update(bytes).digest('hex')
  }
  const digest = supply(evidence)
  function live(snapshot: unknown, hash = digest) {
    const args = ['scripts/eligibility.ts', '7', '--json', '--evidence', file]
    if (hash) args.push('--trusted-sha256', hash)
    writeFileSync(
      `${dir}/response`,
      typeof snapshot === 'string' ? snapshot : JSON.stringify(snapshot),
    )
    const run = spawnSync(process.execPath, args, {
      encoding: 'utf8',
      env: { PATH: dir },
    })
    const report = JSON.parse(run.stdout)
    assert.equal(run.status, report.status === 'eligible' ? 0 : 1)
    return report
  }
  return { dir, file, digest, live, supply }
}

test('live mode asks gh only for a query and agrees with offline replay without credentials', (t) => {
  const { dir } = liveFixture(t)
  const input = page({ isDraft: true })
  input.data.repository.viewerPermission = 'READ'
  writeFileSync(`${dir}/response`, JSON.stringify(input))
  const result = spawnSync(
    process.execPath,
    ['scripts/eligibility.ts', '7', '--json'],
    { encoding: 'utf8', env: { PATH: dir } },
  )
  assert.equal(result.stdout, replay(input, '--json').stdout)
  assert.equal(JSON.parse(result.stdout).authority, 'denied')
  const calls = readFileSync(`${dir}/calls`, 'utf8')
  assert.match(calls, /^api\ngraphql\n.*number=7.*query=query/s)
  assert.doesNotMatch(calls, /mutation|\napi\n/i)
  assert.match(calls, /labels\(first:100\)\s*{\s*totalCount\s+nodes\s*{\s*name/)
  assert.match(
    calls,
    /checkSuites\(first:100\).*workflowRun.*runAttempt.*checkType:ALL/s,
  )
})

test('a green rollup needs complete history across suites', (t) => {
  const { live } = liveFixture(t)
  for (const checkSuites of [
    undefined,
    null,
    connection(),
    { nodes: [], totalCount: 1 },
  ]) {
    const input = page()
    Object.assign(input.data.repository.pullRequest.headRef.target, {
      checkSuites,
    })
    assert.equal(live(input).status, 'unknown')
  }
})

test('an earlier required failure survives a successful replacement suite', (t) => {
  const { live } = liveFixture(t)
  const first = {
    ...attempt,
    id: 'old',
    conclusion: 'FAILURE',
    url: `${url}/checks/1`,
  }
  const input = page()
  input.data.repository.pullRequest.headRef.target.checkSuites = connection(
    { checkRuns: connection(first) },
    check.checkSuite,
  )
  const result = live(input)
  assert.notEqual(result.status, 'eligible')
  assert.equal(result.reasons[0].url, first.url)
})

test('only a push of the check workflow expects Compare affected to skip', (t) => {
  const { live } = liveFixture(t)
  function report(
    event: string,
    conclusion: string,
    isRequired = false,
    includeCheck = true,
  ) {
    const job = {
      ...attempt,
      id: 'affected',
      name: 'Compare affected',
      conclusion,
      url: `${url}/checks/3`,
    }
    const suite = {
      id: 'push',
      app: { databaseId: 15368 },
      workflowRun: {
        event,
        workflow: {
          url: 'https://github.com/acme/api/actions/workflows/check.yml',
        },
      },
      checkRuns: connection(job),
    }
    const input = page(
      {},
      connection(...(includeCheck ? [check] : []), {
        ...job,
        status: 'COMPLETED',
        isRequired,
        checkSuite: suite,
      }),
    )
    input.data.repository.pullRequest.headRef.target.checkSuites = connection(
      ...(includeCheck ? [check.checkSuite] : []),
      suite,
    )
    return live(input).status
  }
  assert.equal(report('push', 'SKIPPED'), 'eligible')
  assert.equal(report('push', 'SKIPPED', false, false), 'unknown')
  assert.equal(report('push', 'SKIPPED', true), 'blocked')
  assert.equal(report('pull_request', 'SKIPPED', true), 'blocked')
  assert.equal(report('pull_request', 'SKIPPED'), 'unknown')
  assert.equal(report('push', 'FAILURE'), 'unknown')
})

for (const root of ['Compare root', 'root'])
  test(`live eligibility requires scoped clearance for the complete advisory failure set with ${root}`, (t) => {
    const { live, digest, supply } = liveFixture(t)
    const unstable = { mergeStateStatus: 'UNSTABLE' }
    const repo = 'https://github.com/acme/api'
    const run = `${repo}/actions/runs/41`
    const infrastructure = {
      id: 'db',
      name: 'Compare database',
      conclusion: 'CANCELLED',
    }
    const aggregate = {
      id: 'verdict',
      name: 'Compare verdict',
      conclusion: 'FAILURE',
    }
    const advisory = {
      run,
      workflowId: 42,
      infrastructure,
      aggregate,
      attribution: `${repo}/issues/3#issuecomment-1`,
      clearance: `${url}#issuecomment-2`,
    }
    const cleared = { ...evidence, advisory }
    const jobs = [
      attempt,
      infrastructure,
      aggregate,
      { id: 'root', name: root, conclusion: 'SUCCESS' },
      ...['ordinary', 'selection', 'extended', 'crash'].map((name) => ({
        id: name,
        name,
        conclusion: 'SUCCESS',
      })),
      ...['static', 'pure', 'smoke', 'affected'].map((part) => ({
        id: part,
        name: `Compare ${part}`,
        conclusion: 'SUCCESS',
      })),
    ].map((job, i) => ({ ...job, url: `${repo}/runs/${i + 1}` }))
    const suite = {
      id: 'ci',
      app: { databaseId: 15368 },
      workflowRun: {
        url: run,
        event: 'pull_request',
        runAttempt: 1,
        workflow: {
          databaseId: 42,
          url: `${repo}/actions/workflows/check.yml`,
        },
      },
      checkRuns: connection(...jobs),
    }
    function comparison({
      runs = jobs,
      provenance = {},
      required = 'check',
      count = 1,
    }: {
      runs?: typeof jobs
      provenance?: object
      required?: string
      count?: number
    } = {}) {
      const current = {
        ...suite,
        ...provenance,
        checkRuns: connection(...runs),
      }
      const snapshot = page(
        unstable,
        connection(
          ...runs.map((job) => ({
            ...job,
            status: 'COMPLETED',
            isRequired: job.name === 'check' || job.name === required,
            checkSuite: current,
          })),
        ),
      )
      Object.assign(snapshot.data.repository.pullRequest.headRef.target, {
        checkSuites: { nodes: [current], totalCount: count },
      })
      return snapshot
    }
    assert.equal(live(comparison()).status, 'unknown')
    const allowed = live(comparison(), supply(cleared))
    assert.equal(allowed.status, 'eligible')
    assert.deepEqual(allowed.advisory, advisory)
    assert.equal(allowed.authority, 'unknown')
    assert.equal(live(comparison(), digest).status, 'unknown')
    for (const change of [
      { clearance: undefined },
      { attribution: '' },
      { workflowId: 43 },
      { run: `${run}1` },
      { aggregate: undefined },
      { aggregate: { ...aggregate, id: 'other' } },
      { infrastructure: { ...infrastructure, conclusion: 'FAILURE' } },
    ])
      assert.equal(
        live(
          comparison(),
          supply({ ...evidence, advisory: { ...advisory, ...change } }),
        ).status,
        'unknown',
      )
    for (const change of [
      { revision: { ...revision, merge: revision.head } },
      { confirmations: 'unknown' },
      { checks: 'failed' },
      { reviews: 'failed' },
      { dependencies: 'unknown' },
    ])
      assert.notEqual(
        live(comparison(), supply({ ...cleared, ...change })).status,
        'eligible',
      )
    const trusted = supply(cleared)
    for (const conclusion of ['CANCELLED', 'SKIPPED', 'TIMED_OUT']) {
      const runs = jobs.map((job) =>
        job.name === root ? { ...job, conclusion } : job,
      )
      assert.equal(live(comparison({ runs }), trusted).status, 'unknown')
    }
    const rootFailure = { id: 'root', name: root, conclusion: 'FAILURE' }
    const onlyAggregateFailed = jobs.map((job) =>
      job.name === infrastructure.name
        ? { ...job, conclusion: 'SUCCESS' }
        : job,
    )
    const rootRuns = onlyAggregateFailed.map((job) =>
      job.name === root ? { ...job, ...rootFailure } : job,
    )
    assert.equal(
      live(
        comparison({ runs: rootRuns }),
        supply({
          ...cleared,
          advisory: { ...advisory, infrastructure: rootFailure },
        }),
      ).status,
      root === 'Compare root' ? 'eligible' : 'unknown',
    )
    supply(cleared)
    if (root === 'root') {
      assert.equal(
        live(
          comparison({ runs: onlyAggregateFailed }),
          supply({
            ...cleared,
            advisory: {
              ...advisory,
              infrastructure: { ...rootFailure, name: 'Compare root' },
            },
          }),
        ).status,
        'unknown',
      )
      supply(cleared)
      const mixedLayout = comparison({
        runs: [
          ...jobs,
          {
            id: 'legacy',
            name: 'Compare root',
            conclusion: 'SUCCESS',
            url: `${repo}/runs/99`,
          },
        ],
      })
      assert.equal(live(mixedLayout, trusted).status, 'unknown')
    }
    for (const change of [
      { labels: connection({ name: 'hold' }) },
      { reviewDecision: 'CHANGES_REQUESTED' },
    ]) {
      const snapshot = comparison()
      Object.assign(snapshot.data.repository.pullRequest, change)
      assert.equal(live(snapshot, trusted).status, 'blocked')
    }
    for (const change of [
      { app: null },
      { app: { databaseId: 1 } },
      { workflowRun: null },
      { workflowRun: { ...suite.workflowRun, runAttempt: 2 } },
      { workflowRun: { ...suite.workflowRun, event: 'push' } },
    ]) {
      const snapshot = comparison({ provenance: change })
      assert.equal(live(snapshot, trusted).status, 'unknown')
    }
    const mixed = comparison({ required: infrastructure.name })
    assert.equal(live(mixed, trusted).status, 'blocked')
    function failing(name: string) {
      return comparison({
        runs: jobs.map((job) =>
          job.name === name ? { ...job, conclusion: 'FAILURE' } : job,
        ),
      })
    }
    const extra = failing('Compare static')
    assert.equal(live(extra, trusted).status, 'unknown')
    const unexpected = comparison({
      runs: [
        ...jobs,
        {
          id: 'extra',
          name: 'extra',
          url: `${repo}/runs/99`,
          conclusion: 'SUCCESS',
        },
      ],
    })
    assert.equal(live(unexpected, trusted).status, 'unknown')
    for (const name of ['ordinary', 'selection', 'extended', 'crash', root]) {
      assert.equal(live(failing(name), trusted).status, 'unknown')
      const missing = comparison({
        runs: jobs.filter((job) => job.name !== name),
      })
      assert.equal(live(missing, trusted).status, 'unknown')
    }
    const skipped = comparison({
      runs: jobs.map((job) =>
        job.name === 'crash' ? { ...job, conclusion: 'SKIPPED' } : job,
      ),
    })
    assert.equal(live(skipped, trusted).status, 'unknown')
    const docs = comparison({
      runs: jobs.map((job) =>
        job.name === 'extended' ? { ...job, conclusion: 'SKIPPED' } : job,
      ),
    })
    assert.equal(live(docs, trusted).status, 'eligible')
    docs.data.repository.pullRequest.labels = connection({
      name: 'test:extended',
    })
    assert.equal(live(docs, trusted).status, 'unknown')
    const green = jobs.map((job) => ({
      ...job,
      id: `retry-${job.id}`,
      url: `${job.url}0`,
      conclusion: 'SUCCESS',
    }))
    for (const rerun of [green, []]) {
      const replacement = {
        ...suite,
        id: 'replacement',
        workflowRun: { ...suite.workflowRun, url: `${repo}/actions/runs/51` },
        checkRuns: connection(...rerun),
      }
      for (const suites of [
        [replacement, suite],
        [suite, replacement],
      ]) {
        const reopened = comparison()
        const target = reopened.data.repository.pullRequest.headRef.target
        target.checkSuites = connection(...suites)
        target.statusCheckRollup.contexts = connection(
          ...target.statusCheckRollup.contexts.nodes,
          ...rerun.map((job) => ({
            ...job,
            status: 'COMPLETED',
            isRequired: job.name === 'check',
            checkSuite: replacement,
          })),
        )
        const report = live(reopened, trusted)
        assert.equal(report.status, 'unknown')
        assert.match(JSON.stringify(report), /Compare database.*CANCELLED/)
        assert.match(JSON.stringify(report), /Compare verdict.*FAILURE/)
      }
    }
    const incomplete = comparison({ count: 2 })
    assert.equal(live(incomplete, trusted).status, 'unknown')
    const unexplained = failing(infrastructure.name)
    assert.equal(live(unexplained, trusted).status, 'unknown')
    assert.equal(live(unexplained, supply(evidence)).status, 'unknown')
    const retried = page({}, connection(check))
    Object.assign(retried.data.repository.pullRequest.headRef.target, {
      checkSuites: connection(suite),
    })
    const history = live(retried)
    assert.equal(history.status, 'unknown')
    assert.match(JSON.stringify(history), /Compare database.*CANCELLED/)
    assert.match(JSON.stringify(history), /Compare verdict.*FAILURE/)
    const hidden = page({}, connection({ ...check, checkSuite: suite }))
    assert.equal(live(hidden).status, 'unknown')
  })

test('trusted live evidence cannot override missing checks or other gates', (t) => {
  const { live, supply, file } = liveFixture(t)
  const clean = page()
  assert.equal(live(clean).status, 'eligible')
  const held = live(page({ labels: connection({ name: 'hOlD' }) }))
  assert.equal(held.status, 'blocked')
  const released = live(page({ labels: connection({ name: 'holder' }) }))
  assert.equal(released.status, 'eligible')
  assert.equal(released.authority, held.authority)
  const unstable = { mergeStateStatus: 'UNSTABLE' }
  for (const state of ['FAILURE', 'PENDING']) {
    const checks = connection(check, {
      context: 'preview',
      isRequired: false,
      state,
    })
    assert.equal(live(page({}, checks)).status, 'eligible')
    const report = live(page(unstable, checks))
    assert.equal(report.status, 'unknown')
    assert.match(report.reasons[0].reason, /UNSTABLE/)
    assert.equal(
      live(page({ ...unstable, isDraft: true }, checks)).status,
      'blocked',
    )
  }
  const greenNonHead = {
    ...clean.data.repository.pullRequest.headRef.target,
    oid: revision.base,
  }
  const retargeted = { commits: { nodes: [{ commit: greenNonHead }] } }
  assert.equal(live(page(retargeted)).status, 'eligible')
  assert.equal(
    live(page(retargeted, connection({ ...check, conclusion: 'FAILURE' })))
      .status,
    'blocked',
  )
  assert.equal(
    live(page({ headRef: { target: greenNonHead } })).status,
    'unknown',
  )
  const first = {
    ...attempt,
    id: 'old',
    url: `${url}/checks/1`,
    conclusion: 'FAILURE',
  }
  const retry = live(
    page(
      {},
      connection({
        ...check,
        checkSuite: { checkRuns: connection(attempt, first) },
      }),
    ),
  )
  assert.equal(retry.status, 'blocked')
  assert.equal(retry.reasons[0].url, first.url)
  const missingId = connection(attempt, { ...first, id: undefined })
  assert.equal(
    live(
      page({}, connection({ ...check, checkSuite: { checkRuns: missingId } })),
    ).status,
    'blocked',
  )
  assert.equal(
    live(page({}, connection({ ...check, checkSuite: null }))).status,
    'unknown',
  )
  for (const conclusion of ['SKIPPED', 'NEUTRAL']) {
    assert.equal(
      live(page({}, connection({ ...check, conclusion }))).status,
      'blocked',
    )
  }
  const large = JSON.stringify(clean).padStart(2 * 1024 * 1024)
  assert.equal(live(large).status, 'eligible')
  assert.equal(live(large.slice(0, -1)).status, 'unknown')
  assert.equal(live(clean).authority, 'unknown')
  assert.equal(live(clean, '').status, 'unknown')
  assert.equal(live(clean, '0'.repeat(64)).status, 'unknown')
  for (const partial of [
    { reviews: connection(null) },
    { headRef: { target: null } },
    {
      reviewThreads: connection({
        isResolved: false,
        comments: { nodes: null },
      }),
    },
  ]) {
    assert.equal(live(page({ isDraft: true, ...partial })).status, 'blocked')
  }
  assert.equal(
    live(page({ reviewRequests: connection({}) })).status,
    'eligible',
  )
  const objection = {
    state: 'CHANGES_REQUESTED',
    url,
    author: { __typename: 'User', id: 'alice' },
    submittedAt: '2026-12-12T10:00:00Z',
  }
  const approval = {
    ...objection,
    state: 'APPROVED',
    commit: { oid: revision.head },
    submittedAt: '2026-12-12T11:00:00Z',
    url: `${url}#approval`,
  }
  assert.equal(
    live(page({ reviews: connection(objection, approval) })).status,
    'eligible',
  )
  const conflicting = connection(objection, {
    ...approval,
    url: objection.url,
    submittedAt: objection.submittedAt,
  })
  assert.equal(live(page({ reviews: conflicting })).status, 'blocked')
  const bot = { __typename: 'Bot', id: 'alice' }
  assert.equal(
    live(
      page({
        reviews: connection(
          { ...objection, author: bot },
          { ...approval, author: bot },
        ),
      }),
    ).status,
    'eligible',
  )
  const dismissed = { ...objection, state: 'DISMISSED' }
  const event = {
    review: { url },
    createdAt: '2026-12-12T10:30:00Z',
    previousReviewState: 'APPROVED',
  }
  const dismissals = { filteredCount: 1, nodes: [event] }
  const reviewed = { reviews: connection(dismissed, approval), dismissals }
  assert.equal(live(page(reviewed)).status, 'eligible')
  assert.equal(
    live(page({ ...reviewed, dismissals: { ...dismissals, filteredCount: 2 } }))
      .status,
    'unknown',
  )
  assert.equal(
    live(page({ ...reviewed, dismissals: { filteredCount: 0, nodes: [] } }))
      .status,
    'unknown',
  )
  const removedObjection = {
    filteredCount: 1,
    nodes: [{ ...event, previousReviewState: 'CHANGES_REQUESTED' }],
  }
  assert.equal(
    live(
      page({
        dismissals: removedObjection,
        reviews: connection(dismissed, { ...approval, author: bot }),
      }),
    ).status,
    'blocked',
  )
  for (const change of [
    { author: bot },
    { author: { id: 'agent' } },
    { submittedAt: objection.submittedAt },
    { commit: { oid: revision.base } },
  ]) {
    assert.equal(
      live(page({ reviews: connection(objection, { ...approval, ...change }) }))
        .status,
      'blocked',
    )
  }
  for (const overrides of [
    { updatedAt: '2026-12-14T00:00:00Z' },
    { isDraft: undefined },
    { labels: undefined },
    { labels: connection({}) },
    { labels: { totalCount: 2, nodes: [{ name: 'ready' }] } },
    { headRef: null },
    { reviewDecision: undefined },
    { reviewRequests: {} },
    { reviewThreads: connection({}) },
    { reviews: connection({ state: 'OTHER' }) },
    { reviews: connection({ state: 'DISMISSED', url }) },
  ]) {
    assert.equal(
      live(page(overrides)).status,
      'unknown',
      JSON.stringify(overrides),
    )
  }
  assert.equal(
    live(page({}, connection({ ...check, status: 'IN_PROGRESS' }))).status,
    'unknown',
  )
  const ancestor = {
    ...issue,
    url: 'https://github.com/acme/api/issues/3',
    blockedBy: connection({ state: 'OPEN', url: issue.url }),
  }
  assert.equal(
    live(
      page({
        closingIssuesReferences: connection({ ...issue, parent: ancestor }),
      }),
    ).status,
    'blocked',
  )
  assert.equal(
    live(page({}, connection({ ...check, conclusion: 'FAILURE' }))).status,
    'blocked',
  )
  assert.equal(
    live(page({ reviews: connection({ state: 'CHANGES_REQUESTED', url }) }))
      .status,
    'blocked',
  )
  assert.equal(
    live(
      page({
        closingIssuesReferences: connection({
          ...issue,
          blockedBy: connection({ state: 'OPEN', url: issue.url }),
        }),
      }),
    ).status,
    'blocked',
  )
  assert.equal(
    live(
      clean,
      supply({
        ...evidence,
        revision: { ...revision, url: 'https://github.com/acme/web/pull/7' },
      }),
    ).status,
    'unknown',
  )
  assert.equal(
    live(clean, supply({ ...evidence, authority: 'allowed', trusted: true }))
      .status,
    'unknown',
  )
  assert.equal(
    live(clean, supply({ ...evidence, reviews: undefined })).status,
    'unknown',
  )
  const duplicate = JSON.stringify(evidence).replace('{', '{"checks":"failed",')
  writeFileSync(file, duplicate)
  assert.equal(
    live(clean, createHash('sha256').update(duplicate).digest('hex')).status,
    'unknown',
  )
})
