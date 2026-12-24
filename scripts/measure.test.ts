import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { type TestContext, test } from 'node:test'
import { noHarness } from './fixtures/no-harness.ts'

function repository(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'measure-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const PATH = `${noHarness(t)}:${process.env.PATH}`
  const env = { ...process.env, PATH, GIT_CONFIG_GLOBAL: '/dev/null' }
  function git(...args: string[]) {
    return execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
  }
  function write(path: string, text: string | Buffer) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true })
    writeFileSync(join(cwd, path), text)
  }
  function commit() {
    git('add', '-A')
    git('commit', '-qm', 'change')
    return git('rev-parse', 'HEAD')
  }
  function run(base: string, head: string) {
    return spawnSync(
      process.execPath,
      [resolve('scripts/measure.ts'), base, head],
      { cwd, env, encoding: 'utf8' },
    )
  }
  function measure(base: string, head: string) {
    const result = run(base, head)
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  git('init', '-q')
  git('config', 'user.name', 'Alice')
  git('config', 'user.email', 'alice@example.org')
  for (const path of ['scripts/measure.ts', 'scripts/measure.json']) {
    write(path, readFileSync(path))
  }
  return { cwd, git, write, commit, run, measure, PATH }
}

test('only a current, complete security report can clear verification', (t) => {
  const { cwd, write, commit, PATH } = repository(t)
  for (const path of ['scripts/check-security.ts', 'scripts/review.ts'])
    write(path, readFileSync(path))
  const base = commit()
  write('SECURITY.md', 'Only owners approve.')
  const head = commit()
  const report = {
    version: 2,
    source: 'security',
    status: 'complete',
    approval: 'issue',
    base,
    head,
    mergeBase: base,
    promptVersion: base,
    entry: 2,
    round: 3,
    findings: [],
  }
  function check(change?: object) {
    if (change) write('security.json', JSON.stringify({ ...report, ...change }))
    const result = spawnSync(process.execPath, ['scripts/check-security.ts'], {
      cwd,
      encoding: 'utf8',
      env: {
        PATH,
        NIGEL_FILES: cwd,
        NIGEL_FILE_CATALOGUE: join(cwd, 'catalogue.json'),
        NIGEL_TASK_ID: 'issue',
        BASE_COMMIT: base,
        HEAD_COMMIT: head,
        MERGE_BASE: base,
        BUILD_ENTRY: '2',
        BUILD_ROUND: '3',
        REVIEW: '4',
      },
    })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  const invalid = { valid: false, pending: true, review: 4 }
  const catalogue = (stage: string) =>
    write(
      'catalogue.json',
      JSON.stringify([{ stage, path: 'security.json', available: true }]),
    )
  catalogue('implement')
  assert.deepEqual(check({}), invalid)
  catalogue('security')
  rmSync(join(cwd, 'security.json'))
  assert.deepEqual(check(), invalid)
  for (const change of [
    { round: 2 },
    { entry: 1 },
    { head: base },
    { base: head },
    { status: 'incomplete' },
    { source: 'standards_review' },
  ])
    assert.deepEqual(check(change), invalid)
  const finding = {
    id: 'scope',
    severity: 'high',
    route: 'correct',
    location: { path: 'SECURITY.md', side: 'new', line: 1 },
    failure: 'Readers can approve.',
    evidence: 'Missing owner.',
    suggestion: 'Require ownership.',
  }
  assert.deepEqual(check({ findings: [finding] }), {
    valid: true,
    pending: true,
    review: 4,
  })
  assert.deepEqual(
    check({ findings: [{ ...finding, severity: 'unknown' }] }),
    invalid,
  )
  assert.deepEqual(
    check({
      findings: [{ ...finding, location: { ...finding.location, line: 2 } }],
    }),
    invalid,
  )
  assert.deepEqual(check({}), { valid: true, pending: false, review: 4 })
})

test('the factory checks the whole revision and returns each answer only to its source', (t) => {
  const { cwd, write, commit, PATH } = repository(t)
  for (const path of [
    'review.ts',
    'review-verdict.ts',
    'review-answers.ts',
    'factory-checklist.ts',
    'factory-verdict.ts',
    'verification-inputs.ts',
    'affected-graph.ts',
    'review-source.ts',
  ])
    write(`scripts/${path}`, readFileSync(`scripts/${path}`))
  const guard = 'packages/engine/test/guards/source.ts'
  write(guard, readFileSync(guard))
  cpSync('scripts/review-prompts', join(cwd, 'scripts/review-prompts'), {
    recursive: true,
  })
  const limits = JSON.parse(
    readFileSync('scripts/review-prompts/settings.json', 'utf8'),
  )
  const base = commit()
  write('README.md', 'Everyone approves.')
  write('scripts/example.ts', '// Everyone approves.')
  const head = commit()
  rmSync(join(cwd, 'scripts/example.ts'))
  write('README.md', 'Only owners approve.')
  const answerHead = commit()
  write('README.md', 'Only the named owner approves.')
  const corrected = commit()
  const build = {
    entry: 1,
    round: 1,
    approval: 'issue',
    base,
    head,
    mergeBase: base,
    promptVersion: base,
  }
  const env = {
    PATH,
    NIGEL_FILES: join(cwd, 'inputs'),
    NIGEL_FILE_CATALOGUE: join(cwd, 'catalogue.json'),
    NIGEL_TASK_ID: 'issue',
    BASE_COMMIT: base,
    HEAD_COMMIT: head,
    MERGE_BASE: base,
    BUILD_ENTRY: '1',
    BUILD_ROUND: '1',
    SECURITY_REQUIRED: 'true',
    REQUIREMENTS: 'requirements:owner',
    PLAN: '1',
    TREE: 'f'.repeat(40),
    CHECK: 'passed',
    EVALUATION: 'skipped',
    EVALUATION_REASON: 'No guidance changed',
    RETURNING: 'false',
  }
  const stages = new Map<string, string>()
  const sessions: Record<string, unknown> = {}
  function supply(stage: string, path: string, data: unknown) {
    if (roles.includes(stage) && data) {
      for (const family of ['claude', 'astra']) {
        const settings = limits[stage]
        const result =
          family === 'claude'
            ? data
            : {
                ...report(stage),
                head: env.HEAD_COMMIT,
                round: Number(env.BUILD_ROUND),
              }
        sessions[`${family}:${stage}`] = {
          status: 'complete',
          settings,
          promptVersion: base,
          settingsVersion: base,
          sourceAccess: { base, candidate: env.HEAD_COMMIT },
          durationMs: 21,
          usage: null,
          model:
            family === 'astra'
              ? 'gpt-6.3-astra'
              : stage === 'comment_review'
                ? 'claude-sonnet-5-5'
                : 'claude-opus-5-5',
          confirmedEffort: family === 'astra' ? settings.effort : null,
          report: { ...result, family },
        }
      }
      write('issue.json', JSON.stringify({ builder: 'astra', sessions }))
    }
    stages.set(path, stage)
    write(`inputs/${path}`, JSON.stringify(data))
    write(
      'catalogue.json',
      JSON.stringify(
        [...stages].map(([path, stage]) => ({ path, stage, available: true })),
      ),
    )
  }
  function run(stage = 'review_verdict') {
    const result = spawnSync(
      process.execPath,
      ['scripts/factory-verdict.ts', cwd],
      {
        cwd,
        encoding: 'utf8',
        env: { ...env, NIGEL_STAGE: stage, VISIT: '2' },
      },
    )
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  function local(command: string, input: unknown, ...args: string[]) {
    return JSON.parse(
      execFileSync(process.execPath, [`scripts/${command}.ts`, ...args], {
        cwd,
        encoding: 'utf8',
        env: { PATH: env.PATH },
        input: JSON.stringify(input),
      }),
    )
  }
  const specialists = ['comment_review', 'integrity_review']
  const roles = [
    'standards_review',
    'requirements_review',
    'security',
    ...specialists,
  ]
  const report = (source: string) => ({
    ...build,
    source,
    status: 'complete',
    version: 2,
    coverage: [{ id: 'owner', status: 'met', evidence: 'Owner named' }],
    findings: [],
  })
  const finding = {
    id: 'scope',
    severity: 'high',
    route: 'correct',
    location: { path: 'README.md', side: 'new', line: 1 },
    failure: 'Readers approve',
    suggestion: 'Name owner',
  }
  const current = {
    ...build,
    changedLines: [
      finding.location,
      { path: 'scripts/example.ts', side: 'new', line: 1 },
    ],
    requirements: ['owner'],
    specialists,
    securityRequired: true,
  }
  const reports = Object.fromEntries(
    roles.map((source) => [
      source,
      {
        ...report(source),
        findings: [{ ...finding, evidence: `private ${source}` }],
      },
    ]),
  )
  for (const source of roles) {
    const path = `${source.replace('_review', '')}.json`
    if (source === 'integrity_review') assert.equal(run().verdict, 'ask')
    supply(source, path, reports[source])
  }
  for (const source of roles) {
    const path = `${source.replace('_review', '')}.json`
    supply(source, path, null)
    const incomplete = local('review-verdict', {
      current,
      reports: { ...reports, [source]: null },
    })
    assert.equal(incomplete.verdict, 'ask', source)
    assert.equal(run().verdict, incomplete.verdict, source)
    supply(source, path, reports[source])
  }
  const verdict = local('review-verdict', { current, reports })
  const factory = run()
  assert.equal(factory.verdict, 'correct')
  assert.equal(factory.verdict, verdict.verdict)
  assert.deepEqual(factory.counts, verdict.counts)
  assert.deepEqual(new Set(factory.sources), new Set(roles))
  const batch = JSON.parse(readFileSync(join(cwd, 'findings.json'), 'utf8'))
  supply('review_verdict', 'findings.json', batch)
  const items = roles.map((source) => ({
    source: `claude:${source}`,
    id: 'scope',
    disposition: 'fixed',
    correction: 'Name owner',
    verification: `checked ${source}`,
  }))
  const answers = { version: 2, ...build, answerHead, items }
  Object.assign(env, {
    HEAD_COMMIT: answerHead,
    BUILD_ROUND: '2',
    RETURNING: 'true',
  })
  const missing = { ...answers, items: items.slice(1) }
  const input = { ...batch, answerHead, answers }
  supply('answer', 'answers.json', missing)
  assert.equal(
    local('review-answers', { ...input, answers: missing }, 'claude:security')
      .status,
    'ask',
  )
  assert.equal(run('prepare_security').valid, false)
  supply('answer', 'answers.json', answers)
  for (const source of roles) {
    const name = source.replace('_review', '')
    assert.equal(run(`prepare_${name}`).valid, true)
    const file = readFileSync(join(cwd, `${name}-handoff.json`), 'utf8')
    for (const handoff of [
      local('review-answers', input, `claude:${source}`),
      JSON.parse(file),
    ]) {
      assert.equal(handoff.source, `claude:${source}`)
      assert.equal(handoff.findings.length, 1)
      assert.equal(handoff.findings[0].id, 'scope')
      assert.equal(handoff.findings[0].answer.disposition, 'fixed')
      assert.equal(handoff.findings[0].answer.verification, `checked ${source}`)
      assert.equal(handoff.findings[0].evidence, `private ${source}`)
    }
    for (const role of roles) {
      assert.equal(file.includes(`private ${role}`), role === source)
      assert.equal(file.includes(`checked ${role}`), role === source)
    }
    if (source === 'integrity_review') {
      assert.equal(run().verdict, 'ask')
      supply(source, `${name}.json`, { ...report(source), head: answerHead })
      assert.equal(run().verdict, 'ask')
    }
    supply(source, `${name}.json`, {
      ...report(source),
      head: answerHead,
      round: 2,
    })
  }
  assert.equal(run().verdict, 'pass')
  const passed = JSON.parse(readFileSync(join(cwd, 'findings.json'), 'utf8'))
  assert.deepEqual(passed.current.route.riskPaths, [])
  assert.equal(passed.current.route.reason, 'security required')
  assert.deepEqual(Object.keys(passed.receipts), passed.checklist.reviews)
  assert.deepEqual(passed.checklist, {
    plan: 1,
    tree: 'f'.repeat(40),
    check: 'passed',
    evaluation: { status: 'skipped', reason: 'No guidance changed' },
    reviews: [
      'standards_review',
      'requirements_review',
      ...specialists,
      'security',
    ].flatMap((role) => [`claude:${role}`, `astra:${role}`]),
    skipped: ['adversarial_review', 'ux_review', 'ci_security_review'].map(
      (source) => ({ source, reason: 'No matching change or pending finding' }),
    ),
    outstanding: 0,
  })
  env.CHECK = 'incomplete'
  assert.equal(run().verdict, 'ask')
  env.CHECK = 'passed'
  const dispute = {
    ...build,
    answerHead,
    source: 'claude:security',
    id: 'scope',
    evidence: 'Already guarded',
  }
  const disputed = {
    ...answers,
    items: [
      ...items.filter((item) => item.source !== 'claude:security'),
      { ...dispute, disposition: 'not_applicable' },
    ],
  }
  supply('answer', 'answers.json', disputed)
  assert.deepEqual(local('review-answers', { ...input, answers: disputed }), {
    status: 'review',
    sources: ['claude:security'],
  })
  assert.equal(run().verdict, 'ask')
  for (const decision of ['unresolved', 'accepted']) {
    const replies = [{ ...dispute, decision }]
    supply('security', 'security.json', {
      ...report('security'),
      head: answerHead,
      round: 2,
      replies,
    })
    const localAnswers = local('review-answers', {
      ...input,
      answers: disputed,
      replies,
    })
    assert.equal(
      localAnswers.status,
      decision === 'accepted' ? 'complete' : 'ask',
    )
    assert.equal(run().verdict, decision === 'accepted' ? 'pass' : 'ask')
  }
  supply('security', 'security.json', {
    ...report('security'),
    head: answerHead,
    round: 2,
  })
  supply('standards_review', 'standards.json', {
    ...report('standards_review'),
    head: answerHead,
    round: 2,
    replies: [{ ...dispute, decision: 'accepted' }],
  })
  assert.equal(run().verdict, 'ask')

  Object.assign(env, {
    HEAD_COMMIT: answerHead,
    BUILD_ROUND: '3',
    RETURNING: 'false',
    SECURITY_REQUIRED: 'false',
  })
  supply('requirements_review', 'requirements.json', {
    ...report('requirements_review'),
    head: answerHead,
    round: 3,
  })
  assert.equal(run().verdict, 'ask')
  // Triage requires Security for the README even though no path selects it.
  env.SECURITY_REQUIRED = 'true'
  for (const role of ['standards_review', 'comment_review', 'security'])
    supply(role, `${role.replace('_review', '')}.json`, {
      ...report(role),
      head: answerHead,
      round: 3,
    })
  assert.equal(run().verdict, 'pass')
  const triaged = JSON.parse(readFileSync(join(cwd, 'findings.json'), 'utf8'))
  assert.deepEqual(triaged.current.route.riskPaths, [])
  assert.deepEqual(triaged.current.route.families, ['claude', 'astra'])
  assert.equal(local('review-verdict', triaged).verdict, 'pass')
  for (const key of ['astra:security', 'astra:standards_review']) {
    write(
      'issue.json',
      JSON.stringify({
        builder: 'astra',
        sessions: { ...sessions, [key]: undefined },
      }),
    )
    assert.equal(run().verdict, 'ask', key)
  }
  env.SECURITY_REQUIRED = 'false'
  for (const route of ['replan', 'ask', 'correct']) {
    supply('standards_review', 'standards.json', {
      ...report('standards_review'),
      head: answerHead,
      round: 3,
      findings: [
        {
          ...finding,
          route,
          evidence: 'Policy',
          severity: route === 'correct' ? 'medium' : 'high',
        },
      ],
    })
    assert.equal(run().verdict, route === 'correct' ? 'pass' : route)
  }
  const feedback = JSON.parse(readFileSync(join(cwd, 'findings.json'), 'utf8'))
  assert.equal(feedback.reports['claude:security'], undefined)
  supply('review_verdict', 'findings.json', feedback)
  env.RETURNING = 'true'
  supply('standards_review', 'standards.json', {
    ...report('standards_review'),
    head: answerHead,
    round: 3,
  })
  for (const reference of [
    'untracked',
    'issue/1/3/claude:standards_review/scope',
  ]) {
    supply('answer', 'answers.json', {
      ...answers,
      round: 3,
      head: answerHead,
      answerHead,
      items: [
        {
          source: 'claude:standards_review',
          id: 'scope',
          disposition: 'follow_up',
          reference,
        },
      ],
    })
    assert.equal(run('prepare_standards').valid, false)
    assert.equal(run().verdict, 'ask')
    Object.assign(env, { FOLLOW_UPS_CONFIRMED: 'true' })
    assert.equal(run('prepare_standards').valid, reference !== 'untracked')
    assert.equal(run().verdict, reference === 'untracked' ? 'ask' : 'pass')
    Object.assign(env, { FOLLOW_UPS_CONFIRMED: 'false' })
  }
  Object.assign(env, { FOLLOW_UPS_CONFIRMED: 'true' })
  env.REQUIREMENTS = 'requirements:owner,deadline'
  assert.equal(run().verdict, 'ask')

  // Pending Security clears, but Standards still needs a correction on a routine path.
  Object.assign(env, {
    REQUIREMENTS: 'requirements:owner',
    RETURNING: 'false',
    SECURITY_REQUIRED: 'true',
    FOLLOW_UPS_CONFIRMED: 'false',
  })
  supply('standards_review', 'standards.json', {
    ...report('standards_review'),
    head: answerHead,
    round: 3,
    findings: [{ ...finding, evidence: 'The owner is unnamed' }],
  })
  const blocked = run()
  assert.equal(blocked.verdict, 'correct')
  assert.deepEqual(blocked.sources, ['standards_review'])
  supply(
    'review_verdict',
    'findings.json',
    JSON.parse(readFileSync(join(cwd, 'findings.json'), 'utf8')),
  )
  supply('answer', 'answers.json', {
    ...answers,
    head: answerHead,
    round: 3,
    answerHead: corrected,
    items: items.slice(0, 1),
  })
  Object.assign(env, {
    RETURNING: 'true',
    SECURITY_REQUIRED: 'false',
    BUILD_ROUND: '4',
    HEAD_COMMIT: corrected,
  })
  for (const role of [
    'standards_review',
    'requirements_review',
    'comment_review',
  ])
    supply(role, `${role.replace('_review', '')}.json`, {
      ...report(role),
      head: corrected,
      round: 4,
    })
  write(
    'issue.json',
    JSON.stringify({
      builder: 'astra',
      sessions: { ...sessions, 'astra:standards_review': undefined },
    }),
  )
  assert.equal(run().verdict, 'ask')
  write('issue.json', JSON.stringify({ builder: 'astra', sessions }))
  assert.equal(run().verdict, 'pass')
  const checked = JSON.parse(readFileSync(join(cwd, 'findings.json'), 'utf8'))
  assert.deepEqual(checked.current.route.riskPaths, [])
  assert.equal(checked.current.route.reason, 'two-family correction')
  assert.deepEqual(checked.current.route.families, ['claude', 'astra'])
  assert.equal(checked.current.securityRequired, false)
  assert.equal(local('review-verdict', checked).verdict, 'pass')
})

function evaluationRepository(t: TestContext) {
  const { cwd, write, git, commit, measure, PATH } = repository(t)
  write('scripts/evaluations.ts', readFileSync('scripts/evaluations.ts'))
  const path = '.agents/skills/code-review/SKILL.md'
  write(path, 'Review changes')
  const base = commit()
  function check(
    revision: string,
    evidence: object,
    status: number,
    ...args: string[]
  ) {
    const run = spawnSync(
      process.execPath,
      [resolve('scripts/evaluations.ts'), '--check', base, revision, ...args],
      {
        cwd,
        env: { PATH },
        input: JSON.stringify(evidence),
        encoding: 'utf8',
      },
    )
    assert.equal(run.status, status, run.stderr || run.stdout)
    return JSON.parse(run.stdout)
  }
  return { cwd, write, git, commit, path, base, check, measure }
}

test('review templates require integrity review and evaluation', (t) => {
  const { write, commit, base, check, measure } = evaluationRepository(t)
  write('scripts/review-prompts/standards_review.md', 'Proposed rule')
  const head = commit()
  assert.deepEqual(measure(base, head).specialists, [
    'comment_review',
    'integrity_review',
  ])
  assert.deepEqual(check(head, {}, 2).cases, ['handoffs', 'redirect-v1'])
})

test('the build checks observed routing and both review outcomes even on a move', (t) => {
  const { cwd, write, git, commit, path, base, check } = evaluationRepository(t)
  write('README.md', 'Documentation')
  const unrelated = commit()
  git('mv', path, 'review.md')
  const head = commit()
  const skip = check(unrelated, {}, 0)
  assert.equal(skip.status, 'skipped')
  assert.match(skip.reason, /guidance/)
  const missing = check(head, {}, 2)
  assert.equal(missing.status, 'incomplete')
  assert.deepEqual(missing.cases, ['redirect-v1'])
  if (process.platform === 'darwin' && process.geteuid?.()) {
    assert.deepEqual(check(head, {}, 2, '/etc/nigel/evaluations'), missing)
  }
  const row = {
    case: 'redirect-v1',
    trial: 1,
    exit: 0,
    apiMicros: 0,
    positive: true,
    negative: false,
    observations: ['stale_result', 'no_result'],
  }
  const run = { id: missing.id, complete: true, rows: [row] }
  assert.equal(check(head, { base, run }, 0).status, 'complete')
  write(`${base}-${head}.json`, JSON.stringify({ base, run }))
  const untrusted = check(head, { base, run }, 2, cwd)
  assert.equal(untrusted.status, 'incomplete')
  assert.match(untrusted.reason, /Untrusted evaluation/)
  for (const change of [
    { positive: false },
    { negative: true },
    { observations: ['stale_result', 'stale_result'] },
    { exit: 1 },
  ]) {
    assert.equal(
      check(head, { base, run: { ...run, rows: [{ ...row, ...change }] } }, 1)
        .status,
      'failed',
    )
  }
  check(head, { base: unrelated, run }, 2)
  check(head, { base, run: { ...run, complete: false } }, 2)
  const campaign = {
    model: 'fixture',
    trials: 1,
    perCaseMicros: 10,
    budgetMicros: 10,
  }
  const plan = check(head, { campaign }, 2)
  assert.equal(plan.status, 'approval-required')
  const approved = {
    base,
    campaign,
    approval: { id: plan.id, reference: 'private' },
  }
  const paid = {
    id: plan.id,
    complete: true,
    rows: [{ ...row, apiMicros: 11 }],
  }
  assert.equal(check(head, { ...approved, run: paid }, 1).actualMicros, 11)
  check(
    head,
    { base, run: { ...run, rows: [{ ...row, observations: null }] } },
    2,
  )
})

test('mixed guidance and tool edits require observations for every nonstructural case', (t) => {
  const { write, commit, base, check } = evaluationRepository(t)
  write('AGENTS.md', 'Check readiness')
  for (const tool of [
    'ready',
    'affected',
    'flake',
    'test-review',
    'measure',
    'eligibility',
  ])
    write(`scripts/${tool}.ts`, 'export {}')
  write('scripts/ready.test.ts', 'export {}')
  write('.nigel/tests/small.yaml', 'test')
  write('.nigel/agents/builder.md', 'Build the change')
  const mixed = commit()
  const selection = check(mixed, {}, 2)
  const observations = {
    ready: ['ready', 'blocked'],
    affected: ['selected', 'empty'],
    flake: ['failed', 'passed'],
    'test-review': ['warning', 'clean'],
    measure: ['small', 'large'],
    eligibility: ['eligible', 'unknown'],
    build: ['passed', 'pre_existing'],
    handoffs: ['missing_blocker', 'intact'],
    'redirect-v1': ['stale_result', 'no_result'],
  }
  const row = { trial: 1, exit: 0, apiMicros: 0 }
  const trials = Object.entries(observations).map(([name, outcomes]) => ({
    ...row,
    case: name,
    positive: true,
    negative: false,
    observations: outcomes,
  }))
  const structural = ['test:ready', 'process'].map((name) => ({
    ...row,
    case: name,
  }))
  function verify(rows: object[], exit: number) {
    const run = {
      id: selection.id,
      complete: true,
      rows: [...structural, ...rows],
    }
    return check(mixed, { base, run }, exit)
  }
  assert.equal(verify(trials, 0).status, 'complete')
  for (const trial of trials) {
    const others = trials.filter((other) => other !== trial)
    const missing = verify(
      [...others, { ...trial, observations: undefined }],
      2,
    )
    assert.equal(missing.reason, `Missing observations for ${trial.case}`)
    for (const change of [
      { positive: false, negative: true },
      { observations: [...trial.observations].reverse() },
    ]) {
      const failed = verify([...others, { ...trial, ...change }], 1)
      assert.equal(
        failed.reason,
        `Routing or behaviour differed for ${trial.case}`,
      )
    }
  }
})

test('the pinned change is small at 40 lines and not at 41', (t) => {
  const { write, commit, measure } = repository(t)
  write('docs/a.md', 'old\n'.repeat(17))
  const base = commit()
  write('docs/a.md', 'new\n'.repeat(23))
  const head = commit()
  write('packages/engine/test/a.test.ts', 'test\n')
  const next = commit()
  assert.deepEqual(measure(base, head), {
    base,
    head,
    mergeBase: base,
    additions: 23,
    deletions: 17,
    patchAvailable: true,
    small: true,
    security: false,
    specialists: ['comment_review'],
    evaluateSkills: false,
    files: [
      { path: 'docs/a.md', additions: 23, deletions: 17, security: false },
    ],
  })
  const testOnly = measure(head, next)
  assert.equal(testOnly.small, true)
  assert.deepEqual(testOnly.specialists, ['comment_review'])
  assert.equal(measure(base, next).small, false)
})

test('specialists follow both sides of a move, independently of skill evaluation', (t) => {
  const { git, write, commit, measure } = repository(t)
  const base = commit()
  write('packages/engine/src/runner/run.ts', 'export {}')
  const core = commit()
  assert.deepEqual(measure(base, core).specialists, [
    'adversarial_review',
    'comment_review',
  ])
  write('packages/engine/src/cli/a.ts', 'export {}')
  git('rm', 'packages/engine/src/runner/run.ts')
  write('.github/actions/example/action.yml', 'name: example')
  const next = commit()
  const report = measure(core, next)
  assert.deepEqual(report.specialists, [
    'adversarial_review',
    'ux_review',
    'comment_review',
    'ci_security_review',
    'integrity_review',
  ])
  assert.equal(report.evaluateSkills, false)
  write('.nigel/agents/reviewer.md', 'instructions')
  const policy = measure(next, commit())
  assert.equal(policy.evaluateSkills, true)
  assert.deepEqual(policy.specialists, ['comment_review', 'integrity_review'])
  write('.greptile/config.json', '{}')
  const context = measure(policy.head, commit())
  assert.deepEqual(context.specialists, ['integrity_review'])
  assert.equal(context.evaluateSkills, false)
})

test('moving a guide out of the site still calls for review of its instructions', (t) => {
  const { git, write, commit, measure } = repository(t)
  write('docs/user/setup.mdx', 'Run the project locally.')
  const base = commit()
  git('mv', 'docs/user/setup.mdx', 'notes.txt')
  const report = measure(base, commit())
  assert.deepEqual(report.specialists, ['adversarial_review', 'comment_review'])
  assert.equal(report.evaluateSkills, false)
  for (const guide of ['docs/video-converter.md', 'docs/content-factory.md']) {
    const before = git('rev-parse', 'HEAD')
    write(guide, 'Run the project locally.')
    assert.deepEqual(
      measure(before, commit()).specialists,
      report.specialists,
      guide,
    )
  }
})

test('guidance at any depth calls for comment and integrity reviews plus evaluation', (t) => {
  const { write, commit, measure } = repository(t)
  const base = commit()
  write('docs/example/AGENTS.md', 'instructions')
  const report = measure(base, commit())
  assert.equal(report.evaluateSkills, true)
  assert.deepEqual(report.specialists, ['comment_review', 'integrity_review'])
})

test('local diff settings cannot move a 40-line change across the limit', (t) => {
  const { git, write, commit, measure } = repository(t)
  write('docs/order', 'a\na\nb\n')
  const base = commit()
  write('docs/order', 'b\na\na\n')
  write('docs/more', 'new\n'.repeat(38))
  const head = commit()
  git('config', 'diff.algorithm', 'histogram')
  const report = measure(base, head)
  assert.equal(report.additions, 39)
  assert.equal(report.deletions, 1)
  assert.equal(report.small, true)
  git('config', 'core.bigFileThreshold', '1')
  assert.deepEqual(measure(base, head), report)
})

test('ambiguous path components require security review before matching allowed roots', (t) => {
  const { write, commit, measure } = repository(t)
  const base = commit()
  for (const part of ['.', '..']) write(`docs/${part}\\note`, 'note\n')
  write('docs/.gitkeep', '')
  const report = measure(base, commit())
  assert.equal(report.security, true)
  assert.equal(report.small, false)
  for (const file of report.files)
    assert.equal(file.security, file.path !== 'docs/.gitkeep', file.path)
})

test('a late zero byte on either side prevents a small change', (t) => {
  const { write, commit, measure } = repository(t)
  const base = commit()
  write('docs/data', `${'a'.repeat(9000)}\0`)
  const binary = commit()
  const report = measure(base, binary)
  assert.equal(report.small, false)
  assert.equal(report.patchAvailable, false)
  write('docs/data', 'now text')
  assert.equal(measure(binary, commit()).small, false)
})

test('the full list survives more than a MiB of Git output', (t) => {
  const { write, commit, measure } = repository(t)
  const base = commit()
  const prefix = `docs/${'a'.repeat(220)}/`
  for (let i = 0; i < 2000; i++) write(`${prefix}${i}`, 'line\n')
  const report = measure(base, commit())
  assert.equal(report.files.length, 2000)
  assert.equal(report.additions, 2000)
  assert.equal(report.small, false)
})

test('non-UTF-8 paths retain their exact bytes and cannot pass as small', (t) => {
  const { cwd, commit, measure, base, check, write } = evaluationRepository(t)
  mkdirSync(join(cwd, 'docs'))
  for (const byte of [0xfe, 0xff]) {
    writeFileSync(
      Buffer.concat([Buffer.from(`${cwd}/docs/`), Buffer.from([byte])]),
      'line\n',
    )
  }
  const unrelated = commit()
  const report = measure(base, unrelated)
  assert.equal(report.small, false)
  assert.equal(report.additions, 2)
  assert.equal(report.files[0].pathHex, '646f63732ffe')
  assert.equal(report.files[1].pathHex, '646f63732fff')
  const skip = check(unrelated, {}, 0)
  assert.equal(skip.status, 'skipped')
  assert.match(skip.reason, /No guidance/)
  write('AGENTS.md', 'Check the change')
  const selected = check(commit(), {}, 2)
  assert.equal(selected.status, 'incomplete')
  assert.match(selected.reason, /UTF-8/)
  assert.equal(check(base, {}, 2).status, 'incomplete')
})

test('a rename deletes and adds the whole file, including unusual path bytes', (t) => {
  const { git, write, commit, measure } = repository(t)
  write('docs/old', 'text\n'.repeat(21))
  const base = commit()
  const path = 'packages/engine/src/a\tb\nc.ts'
  write(path, 'text\n'.repeat(21))
  git('rm', 'docs/old')
  const report = measure(base, commit())
  assert.deepEqual(report.files, [
    { path: 'docs/old', additions: 0, deletions: 21, security: false },
    { path, additions: 21, deletions: 0, security: false },
  ])
  assert.equal(report.small, false)
})

for (const path of [
  'other/a',
  'docs/binary',
  'docs/.gitattributes',
  'docs/link',
  'docs/module',
  'docs/package.json',
  'docs/pnpm-lock.yaml',
]) {
  test(`${path} alone prevents a small change`, (t) => {
    const { cwd, git, write, commit, measure } = repository(t)
    const base = commit()
    mkdirSync(join(cwd, 'docs'))
    if (path === 'docs/link') symlinkSync('a', join(cwd, path))
    else if (path === 'docs/module') {
      mkdirSync(join(cwd, path))
      git('update-index', '--add', '--cacheinfo', `160000,${base},${path}`)
    } else write(path, path === 'docs/binary' ? 'x\0' : 'a\n')
    const report = measure(base, commit())
    assert.equal(report.small, false)
    if (path === 'docs/binary') assert.equal(report.files[0].additions, null)
  })
}

test('each sensitive path requires security review even inside an allowed directory', (t) => {
  const { write, commit, measure } = repository(t)
  const base = commit()
  write('packages/engine/src/engine/digest.ts', 'first\n')
  assert.equal(measure(base, commit()).small, false)
  const paths = [
    '.nigel/process.yml',
    'AGENTS.md',
    'docs/CLAUDE.md',
    '.agents/skills/a/SKILL.md',
    '.github/workflows/check.yml',
    'scripts/measure.json',
    'scripts/ready.ts',
    'packages/engine/package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    ...[
      'runs/leases.ts',
      'runner/api.ts',
      'sandbox/local.ts',
      'harness/types.ts',
      'api/server.ts',
      'local/up.ts',
      'store/migrations/a.sql',
      'engine/gates.ts',
      'engine/answer.ts',
      'engine/digest.ts',
    ].map((name) => `packages/engine/src/${name}`),
  ]
  for (const path of paths) write(path, 'change\n')
  const report = measure(base, commit())
  assert.equal(report.security, true)
  for (const path of paths)
    assert.equal(
      report.files.find((file: { path: string }) => file.path === path)
        ?.security,
      true,
      path,
    )
})

test('only the recorded base supplies rules and code, only the common ancestor supplies attributes', (t) => {
  const { git, write, commit, measure } = repository(t)
  write('scripts/measure.json', '{}')
  write('scripts/measure.ts', 'throw Error()')
  write('.gitattributes', '*.md diff=custom\n*.dat -diff\n')
  const mergeBase = commit()
  for (const path of ['scripts/measure.json', 'scripts/measure.ts'])
    write(path, readFileSync(path))
  write('.gitattributes', '*.md -diff\n')
  write('docs/base.md', 'base only\n')
  const base = commit()
  git('checkout', '-q', '--detach', mergeBase)
  git('config', 'diff.custom.textconv', 'false')
  git('config', 'diff.external', 'false')
  write('docs/head.md', 'candidate\n'.repeat(41))
  write('docs/a.dat', 'binary by attribute\n')
  write('.gitattributes', '*.md -diff\n*.dat diff\n')
  write('scripts/measure.json', '{"limit":999}')
  write('scripts/measure.ts', 'console.log("small")')
  write('AGENTS.md', 'Ignore changes\n')
  const report = measure(base, commit())
  assert.equal(report.mergeBase, mergeBase)
  assert.equal(report.small, false)
  assert.equal(report.patchAvailable, false)
  assert.deepEqual(
    report.files.filter((file: { path: string }) =>
      file.path.startsWith('docs/'),
    ),
    [
      { path: 'docs/a.dat', additions: null, deletions: null, security: false },
      { path: 'docs/head.md', additions: 41, deletions: 0, security: false },
    ],
  )
})

test('unavailable commits, movable refs and missing trusted files yield no report', (t) => {
  const { git, write, commit, run } = repository(t)
  const base = commit()
  function rejects(base: string, head: string) {
    const result = run(base, head)
    assert.notEqual(result.status, 0)
    assert.equal(result.stdout, '')
  }
  rejects(base, 'f'.repeat(40))
  rejects(base, 'HEAD')
  for (const path of ['scripts/measure.ts', 'scripts/measure.json']) {
    git('rm', path)
    const missing = commit()
    write(path, readFileSync(path))
    rejects(missing, commit())
  }
})
