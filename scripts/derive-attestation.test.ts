import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MessageChannel, Worker } from 'node:worker_threads'
import { readAttestation } from './attestation.ts'
import { lookup, publish } from './attestation-service.ts'
import { deriveAttestation } from './derive-attestation.ts'

// Why: measurement captures the environment at import. Neither it nor the
// fixture commits may follow a hook's repository or index overrides.
for (const key of Object.keys(process.env))
  if (/^GIT_/i.test(key)) delete process.env[key]
process.env.GIT_CONFIG_GLOBAL = '/dev/null'
process.env.GIT_CONFIG_NOSYSTEM = '1'
const { checkAttestation, independentCI } = await import(
  './check-attestation.ts'
)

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

function evidence(
  plan = 0,
  revision = build,
  integration = tree,
  specialists: string[] = [],
  securityRequired = false,
) {
  const current = {
    ...revision,
    requirements,
    securityRequired,
    specialists,
    changedLines: [],
  }
  const report = { ...revision, version: 2, status: 'complete', findings: [] }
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
    tree: integration,
    check: 'passed',
    plan,
    evaluation,
    reviews: Object.keys(reports),
    skipped: skipped
      .filter(
        (source) =>
          !specialists.includes(source) &&
          !(securityRequired && source === 'security'),
      )
      .map((source) => ({
        source,
        reason: 'No matching change or pending finding',
      })),
    outstanding: 0,
  }
  for (const source of [
    ...specialists,
    ...(securityRequired ? ['security'] : []),
  ]) {
    Object.assign(reports, { [source]: { ...report, source } })
    checklist.reviews.push(source)
  }
  const findings = JSON.stringify({ checklist, current, reports, proposed: [] })
  const decision = {
    id: 'confirmation-8',
    actor: 'actor-7',
    gate: plan ? 'deviations' : 'confirm_without_plan',
    visit: 4,
  }
  const scope = {
    identity: { ...identity, ...revision, tree: integration },
    rules,
    plan,
    decision,
  }
  return {
    trusted: {
      ...scope,
      current,
      evaluateSkills: false,
      evaluation,
      models: Object.fromEntries(checklist.reviews.map((id) => [id, model])),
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

const key = { repository: 'acme/api', pr: 17, entry: 2, round: 3 }

async function service(
  t: test.TestContext,
  input = JSON.stringify(evidence()),
) {
  const { port1: writer, port2: publishPort } = new MessageChannel()
  const { port1: reader, port2: lookupPort } = new MessageChannel()
  const worker = new Worker(
    new URL('./fixtures/attestation.ts', import.meta.url),
    {
      workerData: { publishPort, lookupPort },
      transferList: [publishPort, lookupPort],
      env: {},
    },
  )
  t.after(async () => {
    await worker.terminate()
  })
  async function current(record: unknown) {
    worker.postMessage(record)
    await once(worker, 'message')
  }
  const record = deriveAttestation(input)
  assert.ok(record)
  await current(record)
  return { writer, reader, input, record, current, worker }
}

function recordedChange(t: test.TestContext, path: string) {
  const cwd = process.cwd()
  const dir = mkdtempSync(join(tmpdir(), 'ci-attestation-'))
  t.after(() => {
    process.chdir(cwd)
    rmSync(dir, { recursive: true, force: true })
  })
  process.chdir(dir)
  mkdirSync('scripts')
  cpSync(join(cwd, 'scripts/review-prompts'), 'scripts/review-prompts', {
    recursive: true,
  })
  for (const file of ['scripts/measure.ts', 'scripts/measure.json'])
    copyFileSync(join(cwd, file), file)
  function git(...args: string[]) {
    return execFileSync('git', args, { encoding: 'utf8' }).trim()
  }
  function commit() {
    git('add', '.')
    git(
      '-c',
      'user.name=Alice',
      '-c',
      'user.email=alice@example.org',
      'commit',
      '-qm',
      'change',
    )
    return git('rev-parse', 'HEAD')
  }
  git('init', '-q')
  const base = commit()
  mkdirSync(join(dir, path, '..'), { recursive: true })
  writeFileSync(path, 'Text')
  const head = commit()
  const tree = git('rev-parse', 'HEAD^{tree}')
  const event = { ...key, target: 'main', base, head, tree }
  const bundle = evidence(
    0,
    { ...build, base, head, mergeBase: base, promptVersion: base },
    tree,
  )
  const snapshot = {
    revision: event,
    rules: [{ id: 'policy', sha256: 'd'.repeat(64) }],
    approval: build.approval,
    requirements: ['constraint-2'],
    decision: {
      id: 'confirmation-8',
      actor: 'actor-7',
      plan: 'confirmed_without_plan',
      head,
      entry: 2,
      round: 3,
    },
    models: { standards_review: model, requirements_review: model },
    returning: [],
    securityRequired: false,
    route: null,
    conclusion: 'success',
    steps: {
      suite: 'success',
      skills: 'skipped',
      standards_review: 'success',
      requirements_review: 'success',
    },
  }
  function revision() {
    return {
      ...build,
      base,
      mergeBase: base,
      promptVersion: base,
      head: event.head,
    }
  }
  return { event, bundle, snapshot, git, commit, revision }
}

test('CI reuses only supplemental work across an unrelated edit and rechecks the new local round', async (t) => {
  const { event, snapshot, commit, git, revision } = recordedChange(
    t,
    '.github/workflows/check.yml',
  )
  const roles = ['ci_security_review', 'integrity_review']
  const seen: string[] = []
  const prompts: string[] = []
  const run = independentCI(
    model,
    async ({ source, patch, digest, instructions }) => {
      seen.push(source)
      prompts.push(instructions)
      assert.match(patch, /check.yml/)
      assert.doesNotMatch(patch, /README|logo.png/)
      return {
        digest,
        model,
        status: 'complete',
        findings: [],
        paidCalls: 2,
        costMicrosUSD: source === roles[0] ? 0 : null,
      }
    },
    ['README.txt', 'logo.png', '.github/workflows/check.yml'],
  )
  async function replay(policy: string) {
    const bundle = evidence(0, revision(), event.tree, roles, true)
    for (const part of [bundle.trusted, bundle.execution, bundle.confirmation])
      part.rules = [{ id: 'policy', sha256: policy.repeat(64) }]
    const { reader, writer, input } = await service(t, JSON.stringify(bundle))
    assert.equal(await publish(writer, input), 'published')
    const current = {
      ...snapshot,
      revision: { ...event },
      rules: [{ id: 'policy', sha256: policy.repeat(64) }],
      models: {
        ...snapshot.models,
        ci_security_review: model,
        integrity_review: model,
        security: model,
      },
      decision: { ...snapshot.decision, head: event.head },
      steps: {
        ...snapshot.steps,
        ci_security_review: 'success',
        integrity_review: 'success',
        security: 'success',
      },
    }
    return (changes = {}, later = changes) => {
      let reads = 0
      return run(reader, event, async () => ({
        ...current,
        ...(reads++ ? later : changes),
      }))
    }
  }
  const first = await replay('d')
  writeFileSync('scripts/review-prompts/shared.md', 'untrusted working copy')
  const result = await first()
  git('restore', 'scripts/review-prompts/shared.md')
  assert.equal(result.status, 'pass')
  assert.deepEqual(seen, roles)
  const shared = git('show', `${event.base}:scripts/review-prompts/shared.md`)
  for (const [index, role] of roles.entries()) {
    const specialist = git(
      'show',
      `${event.base}:scripts/review-prompts/${role}.md`,
    )
    assert.equal(prompts[index]?.trim(), `${shared}\n\n${specialist}`)
  }
  assert.deepEqual(
    result.reviews.map((r) => [r.action, r.paidCalls, r.costMicrosUSD]),
    [
      ['not_selected', 0, 0],
      ['ran', 2, 0],
      ['ran', 2, null],
    ],
  )
  writeFileSync('README.txt', 'irrelevant')
  event.head = commit()
  event.tree = git('rev-parse', 'HEAD^{tree}')
  assert.equal((await first()).status, 'fail')
  const next = await replay('d')
  const reused = await next()
  assert.equal(reused.status, 'pass')
  assert.deepEqual(
    reused.reviews.slice(1).map((r) => [r.action, r.paidCalls]),
    [
      ['reused', 0],
      ['reused', 0],
    ],
  )
  assert.equal((await next({ steps: snapshot.steps })).status, 'fail')
  assert.equal((await next({}, { steps: snapshot.steps })).status, 'fail')
  assert.equal((await next({ models: snapshot.models })).status, 'fail')
  assert.deepEqual(seen, roles)
  writeFileSync('logo.png', '\0binary')
  event.head = commit()
  event.tree = git('rev-parse', 'HEAD^{tree}')
  assert.equal((await (await replay('d'))()).status, 'pass')
  assert.deepEqual(seen, roles)
  assert.equal((await (await replay('e'))()).status, 'pass')
  assert.deepEqual(seen, [...roles, ...roles])
  writeFileSync('.github/workflows/check.yml', 'Next')
  event.head = commit()
  event.tree = git('rev-parse', 'HEAD^{tree}')
  assert.equal((await (await replay('e'))()).status, 'pass')
  assert.deepEqual(seen, [...roles, ...roles, ...roles])
  for (const binary of ['\0binary', `${'x'.repeat(9000)}\0`]) {
    writeFileSync('.github/workflows/check.yml', binary)
    event.head = commit()
    event.tree = git('rev-parse', 'HEAD^{tree}')
    assert.equal((await (await replay('e'))()).status, 'unverified')
  }
  assert.equal(seen.length, 6)
})

test('a superseded core session cannot pass or seed reuse even if it finishes late', async (t) => {
  const { event, snapshot, revision } = recordedChange(
    t,
    'packages/engine/src/store/example.sql',
  )
  const bundle = evidence(0, revision(), event.tree, ['adversarial_review'])
  const { reader, writer, input } = await service(t, JSON.stringify(bundle))
  assert.equal(await publish(writer, input), 'published')
  const current = async () => ({
    ...snapshot,
    models: { ...snapshot.models, adversarial_review: model },
    steps: { ...snapshot.steps, adversarial_review: 'success' },
  })
  const started = Promise.withResolvers<AbortSignal>()
  const finish = Promise.withResolvers<void>()
  let calls = 0
  const run = independentCI(model, async ({ digest, source }, signal) => {
    assert.equal(source, 'adversarial_review')
    if (++calls === 1) {
      started.resolve(signal)
      await finish.promise
    }
    return {
      digest,
      model,
      status: 'complete',
      findings: calls === 2 && !signal.aborted ? ['fault'] : [],
      paidCalls: 1,
      costMicrosUSD: 30,
    }
  })
  const old = run(reader, event, current)
  const signal = await started.promise
  const next = run(reader, event, current)
  assert.equal(signal.aborted, true)
  assert.equal((await next).status, 'fail')
  finish.resolve()
  const late = await old
  assert.equal(late.status, 'cancelled')
  assert.equal(late.reviews[0]?.costMicrosUSD, 30)
  assert.equal((await run(reader, event, current)).status, 'pass')
  assert.equal(calls, 3)
})

test('CI checks a recorded PR against fresh evidence even when the aggregate passed', async (t) => {
  const { event, bundle, snapshot } = recordedChange(t, 'README.txt')
  const { base, head } = event
  const { reader, writer, input, current } = await service(
    t,
    JSON.stringify(bundle),
  )
  const replay = (changes = {}) =>
    checkAttestation(reader, event, async () => ({ ...snapshot, ...changes }))
  assert.equal(await replay(), 'unverified')
  assert.equal(await publish(writer, input), 'published')
  assert.equal(await replay(), 'pass')
  const retargeted = { ...event, target: 'release' }
  assert.equal(
    await checkAttestation(reader, retargeted, async () => ({
      ...snapshot,
      revision: retargeted,
    })),
    'fail',
  )
  for (const change of [
    { rules: [] },
    { rules: [{ id: 'policy', sha256: 'e'.repeat(64) }] },
    { decision: { ...snapshot.decision, id: 'replaced' } },
    { decision: { ...snapshot.decision, head: base } },
    { returning: ['ux_review'] },
    { securityRequired: true },
    { steps: { ...snapshot.steps, suite: 'failure' } },
    { steps: { ...snapshot.steps, requirements_review: 'skipped' } },
    { steps: { suite: 'success' } },
    ...[
      { target: 'other' },
      { head: 'e'.repeat(40) },
      { base: head },
      { tree: head },
    ].map((pins) => ({ revision: { ...event, ...pins } })),
  ])
    assert.equal(await replay(change), 'fail', JSON.stringify(change))
  await current('removed')
  assert.equal(await replay(), 'unverified')
})

test('a candidate replacing measurement rules cannot excuse skipped integrity and Security reviews', async (t) => {
  const { event, bundle, snapshot } = recordedChange(t, 'scripts/measure.json')
  const { reader, writer, input } = await service(t, JSON.stringify(bundle))
  assert.equal(await publish(writer, input), 'published')
  assert.equal(
    await checkAttestation(reader, event, async () => snapshot),
    'fail',
  )
})

test('CI selects both families and the comment specialist from the actual change', async (t) => {
  const path = 'packages/engine/test/example.ts'
  const { event, bundle, snapshot } = recordedChange(t, path)
  const round = sessions(true, bundle, path)
  assert.ok(round.derive())
  const { reader, writer, input } = await service(
    t,
    JSON.stringify(round.input),
  )
  assert.equal(await publish(writer, input), 'published')
  const steps = {
    suite: 'success',
    skills: 'skipped',
    'claude:standards_review': 'success',
    'astra:standards_review': 'success',
    'claude:requirements_review': 'success',
    'astra:requirements_review': 'success',
    'claude:comment_review': 'success',
    'astra:comment_review': 'success',
  }
  const route = { builder: 'astra', retainBoth: false }
  assert.equal(
    await checkAttestation(reader, event, async () => ({
      ...snapshot,
      route,
      steps,
    })),
    'pass',
  )
  steps['astra:comment_review'] = 'failure'
  assert.equal(
    await checkAttestation(reader, event, async () => ({
      ...snapshot,
      route,
      steps,
    })),
    'fail',
  )
})

test('only the publisher can create a record and a reader gets an independent copy', async (t) => {
  const { writer, reader, input, record } = await service(t)
  assert.equal(await publish(reader, input), 'forbidden')
  assert.equal(await lookup(reader, key), 'missing')
  assert.equal(await publish(writer, input), 'published')
  const copy = await lookup(reader, key)
  assert.deepEqual(copy, record)
  copy.result = 'changed'
  assert.equal(await publish(writer, input), 'duplicate')
  assert.deepEqual(await lookup(reader, key), record)
  assert.equal(await lookup(reader, { ...key, round: 4 }), 'missing')
})

test('conflicting confirmations for a round block both versions permanently', async (t) => {
  const { writer, reader, input, current } = await service(t)
  assert.equal(await publish(writer, input), 'published')
  const changed = JSON.stringify(evidence(1))
  await current(deriveAttestation(changed))
  assert.equal(await publish(writer, changed), 'conflict')
  assert.equal(await lookup(reader, key), 'conflict')
  await current(deriveAttestation(input))
  assert.equal(await publish(writer, input), 'conflict')
})

for (const outage of [undefined, 'throw']) {
  test(`a conflicting delivery remains blocked after a source outage (${outage})`, async (t) => {
    const { writer, reader, input, record, current } = await service(t)
    assert.equal(await publish(writer, input), 'published')
    await current(outage)
    const changed = JSON.stringify(evidence(1))
    const result = await publish(writer, changed)
    await current(record)
    assert.equal(await lookup(reader, key), 'conflict')
    assert.equal(result, 'conflict')
    assert.equal(await publish(writer, input), 'conflict')
    assert.equal(await publish(writer, changed), 'conflict')
  })
}

test('a lost reply triggers an exact read before any further write', async (t) => {
  const { writer, reader, input, record } = await service(t)
  const { port1, port2 } = new MessageChannel()
  t.after(() => port1.close())
  const actions: string[] = []
  port2.on('message', ({ action, reply, ...body }) => {
    actions.push(action)
    assert.deepEqual(body, { key, record })
    if (action === 'reconcile') {
      writer.postMessage({ action, reply, ...body }, [reply])
      return
    }
    assert.equal(action, 'publish')
    const receipt = new MessageChannel()
    receipt.port1.once('message', (result) => {
      assert.equal(result, 'published')
      reply.close()
    })
    writer.postMessage({ action, reply: receipt.port2, ...body }, [
      receipt.port2,
    ])
  })
  assert.equal(await publish(port1, input), 'reconciled')
  assert.deepEqual(actions, ['publish', 'reconcile'])
  assert.deepEqual(await lookup(reader, key), record)
})

test('reconciliation cannot create a missing record and blocks a mismatched delivery for everyone', async (t) => {
  const { writer, reader, input, record } = await service(t)
  const { port1, port2 } = new MessageChannel()
  t.after(() => port1.close())
  port2.on('message', ({ action, reply, ...body }) => {
    if (action === 'publish') reply.close()
    else writer.postMessage({ action, reply, ...body }, [reply])
  })
  assert.equal(await publish(port1, input), 'unavailable')
  assert.equal(await lookup(reader, key), 'missing')
  assert.equal(await publish(writer, input), 'published')
  const changed = JSON.stringify(evidence(1))
  const probe = new MessageChannel()
  reader.postMessage(
    {
      action: 'reconcile',
      key,
      record: deriveAttestation(changed),
      reply: probe.port2,
    },
    [probe.port2],
  )
  assert.deepEqual(await once(probe.port1, 'message'), ['forbidden'])
  assert.deepEqual(await lookup(reader, key), record)
  assert.equal(await publish(port1, changed), 'conflict')
  assert.equal(await lookup(reader, key), 'conflict')
  assert.equal(await publish(writer, input), 'conflict')
  assert.equal(await publish(writer, changed), 'conflict')
})

test('outages fail closed and removal invalidates even an exact replay', async (t) => {
  const { writer, reader, input, current, record, worker } = await service(t)
  assert.equal(await publish(writer, JSON.stringify(record)), 'incomplete')
  assert.equal(await publish(writer, input), 'published')
  await current(undefined)
  assert.equal(await lookup(reader, key), 'unavailable')
  assert.equal(await publish(writer, input), 'unavailable')
  await current(record)
  assert.deepEqual(await lookup(reader, key), record)
  await current('removed')
  assert.equal(await lookup(reader, key), 'removed')
  await current(record)
  assert.equal(await publish(writer, input), 'removed')
  await worker.terminate()
  assert.equal(await lookup(reader, key), 'unavailable')
})

function sessions(
  highRisk = true,
  bundle = evidence(),
  path = 'scripts/example.ts',
) {
  const { base, head } = bundle.trusted.identity
  const input = JSON.parse(JSON.stringify(bundle))
  const batch = JSON.parse(input.file.findings)
  const families = highRisk ? ['claude', 'astra'] : ['claude']
  batch.current.route = {
    builder: 'astra',
    reviewer: 'claude',
    riskPaths: highRisk ? [path] : [],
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
