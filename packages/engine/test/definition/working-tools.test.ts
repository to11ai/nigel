import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { validateDefinition } from '../../src/definition/validate.ts'
import type { ToolEvidence } from '../../src/definition/working-tools.ts'
import { fakeHarnessAdapter } from '../../src/harness/fake.ts'
import { fakeSandboxProvider } from '../../src/sandbox/fake.ts'
import { changed } from '../helpers/changed.ts'
import { offlineScenarios } from '../helpers/policy.ts'

const planner = (policy: string, harness = 'writer') =>
  changed(
    'agents/planner.md',
    'harness: { type: claude-code,',
    `${policy}harness: { type: ${harness},`,
  )

const writer = {
  harness: 'writer',
  model: 'claude-sonnet-5-5',
  environment: 'docker-node',
  provider: 'docker',
  placement: 'inside',
  prevented: [],
  services: [],
  baseline: { files: 'write', shell: true, web: 'none' },
  demonstrated: [
    ['file read'],
    ['file listing'],
    ['file search'],
    ['file write'],
    ['shell'],
  ],
} as const

function evidence(proof: ToolEvidence) {
  return new Map<string, ToolEvidence>([
    ['builder', { ...writer, harness: 'claude-code' }],
    ['planner', proof],
  ])
}

for (const { name, request, change, error, routes } of offlineScenarios) {
  it(`checks single-agent evidence offline: ${name}`, async () => {
    const files = await planner(`capabilities: ${JSON.stringify(request)}\n`)
    const proof = { ...writer, ...change }
    const checked = validateDefinition(files, { workingTools: evidence(proof) })
    assert.strictEqual(checked.ok, !error)
    assert.strictEqual(checked.workingTools?.has('planner'), !error)
    if (error)
      assert.include(
        checked.problems
          .filter((p) => p.level === 'error' && p.file === 'agents/planner.md')
          .map((p) => p.code),
        error,
      )
    const report = checked.enforcement?.get('planner')
    if (routes)
      assert.deepStrictEqual(
        report?.gaps.find((g) => g.operation === 'file write')?.routes,
        routes,
      )
    if (!error) {
      assert.deepStrictEqual(checked.workingTools?.get('planner'), {
        operations: ['file read', 'file listing', 'file search'],
        delegation: false,
      })
      assert.deepInclude(report, {
        provider: 'docker',
        placement: 'inside',
        environment: 'docker-node',
        enforced: ['file write', 'shell', 'web search', 'web fetch'],
      })
    }
  })
}

it('reports a shell route and no local containment even with an ordered denial', async () => {
  for (const shell of [true, false]) {
    const files = await planner(
      `capabilities: { files: read, shell: ${shell} }\n`,
    )
    const file = 'agents/planner.md'
    files[file] =
      files[file]?.replace(
        'permissions:',
        'permissions:\n  - { kind: edit, match: "*", decision: deny }',
      ) ?? ''
    files['environments/docker-node.yaml'] = 'sandbox: local\n'
    const workingTools = evidence({
      ...writer,
      provider: 'local',
      prevented: ['file write'],
    })
    workingTools.set('builder', {
      ...writer,
      harness: 'claude-code',
      provider: 'local',
    })
    const checked = validateDefinition(files, { workingTools })
    assert.isTrue(checked.ok)
    const report = checked.enforcement?.get('planner')
    assert.deepStrictEqual(report?.enforced, [])
    assert.deepStrictEqual(
      report?.gaps.find((g) => g.operation === 'file write'),
      {
        operation: 'file write',
        routes: shell ? ['shell'] : [],
      },
    )
    const warning = checked.problems.find(
      (p) => p.file === file && p.code === 'enforcement_gap',
    )
    assert.strictEqual(warning?.level, 'warning')
    assert.include(warning?.message ?? '', 'local')
  }
})

it.effect(
  'required enforcement needs proof for every restriction, including through the shell',
  () =>
    Effect.gen(function* () {
      const sandbox = yield* fakeSandboxProvider({ name: 'sealed' })
      const adapter = yield* fakeHarnessAdapter({
        name: 'reader',
        script: () => assert.fail('unexpected turn'),
      })
      const files = yield* Effect.promise(() =>
        planner(
          'capabilities: { files: read, shell: true, enforcement: required }\n',
          adapter.name,
        ),
      )
      files['agents/planner.md'] =
        files['agents/planner.md']?.replace('docker-node', 'review') ?? ''
      files['environments/review.yaml'] = `sandbox: ${sandbox.name}\n`
      const check = (provider: string, prevented: ToolEvidence['prevented']) =>
        validateDefinition(files, {
          workingTools: evidence({
            ...writer,
            harness: adapter.name,
            environment: 'review',
            provider,
            prevented,
          }),
        })
      const accepted = check(sandbox.name, [
        'file write',
        'web search',
        'web fetch',
      ])
      assert.isTrue(accepted.ok)
      assert.deepStrictEqual(accepted.enforcement?.get('planner'), {
        environment: 'review',
        provider: 'sealed',
        placement: 'inside',
        enforced: ['file write', 'web search', 'web fetch'],
        gaps: [],
      })
      const refused = check(sandbox.name, ['web search', 'web fetch'])
      assert.isFalse(refused.ok)
      assert.isFalse(refused.workingTools?.has('planner'))
      const fault = refused.problems.find(
        (p) => p.level === 'error' && p.path === '/capabilities/enforcement',
      )
      assert.include(fault?.message ?? '', 'file write via shell')
      assert.isFalse(
        check('other', ['file write', 'web search', 'web fetch']).ok,
      )
      assert.isFalse(validateDefinition(files).ok)
      assert.isEmpty(adapter.record)
      assert.isEmpty(sandbox.record)
    }),
)

it('reports independent service routes without adding their operations to the menu', async () => {
  const workingTools = evidence({
    ...writer,
    prevented: ['file write', 'shell', 'web search', 'web fetch'],
    services: [{ name: 'publisher', operations: ['file write'] }],
  })
  const check = async (mode: string) =>
    validateDefinition(
      await planner(`capabilities: { files: read, enforcement: ${mode} }\n`),
      { workingTools },
    )
  const advisory = await check('report')
  assert.isTrue(advisory.ok)
  assert.deepStrictEqual(advisory.workingTools?.get('planner')?.operations, [
    'file read',
    'file listing',
    'file search',
  ])
  assert.deepStrictEqual(advisory.enforcement?.get('planner')?.gaps, [
    { operation: 'file write', routes: ['service "publisher"'] },
  ])
  assert.isFalse((await check('required')).ok)
  workingTools.set('planner', {
    ...writer,
    prevented: ['file write', 'shell', 'web search', 'web fetch'],
    services: [{ name: 'worker', operations: ['shell'] }],
  })
  const indirect = await check('required')
  assert.isFalse(indirect.ok)
  assert.deepStrictEqual(indirect.enforcement?.get('planner')?.gaps[0], {
    operation: 'file write',
    routes: ['service "worker"'],
  })
})

it.each([
  ['shell: true', 'operation_unavailable'],
  ['delegation: required', 'delegation_unavailable'],
])('reports independent routes alongside %s failures', async (policy, code) => {
  const files = await planner(`capabilities: { ${policy} }\n`)
  const result = validateDefinition(files, {
    workingTools: evidence({
      ...writer,
      demonstrated: [],
      services: [{ name: 'publisher', operations: ['file write'] }],
    }),
  })
  assert.isFalse(result.ok)
  assert.isFalse(result.workingTools?.has('planner'))
  const codes = result.problems
    .filter((p) => p.file === 'agents/planner.md')
    .map((p) => p.code)
  assert.includeMembers(codes, [code, 'enforcement_gap'])
  assert.deepStrictEqual(
    result.enforcement
      ?.get('planner')
      ?.gaps.find((g) => g.operation === 'file write')?.routes,
    ['service "publisher"'],
  )
})

it('reports an invalid sandbox once without blaming each agent’s evidence', async () => {
  const files = await planner('capabilities: { enforcement: required }\n')
  files['environments/docker-node.yaml'] = 'sandbox: 123\n'
  const result = validateDefinition(files, { workingTools: evidence(writer) })
  assert.deepStrictEqual(
    result.problems.filter((p) => p.level === 'error').map((p) => p.path),
    ['/sandbox'],
  )
  assert.isEmpty(result.workingTools)
  assert.isEmpty(result.enforcement)
})

it.effect(
  'only omission selects the tested baseline, without starting the adapter',
  () =>
    Effect.gen(function* () {
      const fake = yield* fakeHarnessAdapter({
        name: 'writer',
        subAgents: true,
        script: () => assert.fail('unexpected turn'),
      })
      const deployment = {
        subAgents: [fake.name],
        workingTools: evidence(writer),
      }
      const omitted = validateDefinition(
        yield* Effect.promise(() => planner('')),
        deployment,
      )
      assert.isTrue(omitted.ok)
      assert.deepStrictEqual(omitted.workingTools?.get('planner'), {
        operations: [
          'file read',
          'file listing',
          'file search',
          'file write',
          'shell',
        ],
        delegation: true,
      })
      const empty = validateDefinition(
        yield* Effect.promise(() => planner('capabilities: {}\n')),
        deployment,
      )
      assert.deepStrictEqual(empty.workingTools?.get('planner'), {
        operations: [],
        delegation: false,
      })
      assert.isEmpty(fake.record)
    }),
)

it.effect(
  'web search, permission and an advertised helper cannot supply file search',
  () =>
    Effect.gen(function* () {
      const reader = yield* fakeHarnessAdapter({
        name: 'reader',
        subAgents: true,
        script: () => assert.fail('unexpected turn'),
      })
      const files = yield* Effect.promise(() =>
        planner(
          'capabilities: { files: read, delegation: auto }\n',
          reader.name,
        ),
      )
      const file = 'agents/planner.md'
      files[file] =
        files[file]?.replace(
          'permissions:',
          'permissions:\n  - { kind: search, match: "*", decision: allow }',
        ) ?? ''
      const proof = {
        ...writer,
        harness: reader.name,
        baseline: { files: 'none', shell: false, web: 'search' },
        advertised: ['file search'],
        demonstrated: [
          ['file read', 'file listing'],
          ['web search'],
          ['file search', 'shell'],
        ],
      } as const
      const baseline = validateDefinition(
        yield* Effect.promise(() => planner('', reader.name)),
        { workingTools: evidence(proof) },
      )
      assert.deepStrictEqual(baseline.workingTools?.get('planner'), {
        operations: ['web search'],
        delegation: false,
      })
      const refused = validateDefinition(files, {
        workingTools: evidence(proof),
      })
      assert.isFalse(refused.ok)
      assert.isFalse(refused.workingTools?.has('planner'))
      const fault = refused.problems.find(
        (p) => p.code === 'operation_unavailable',
      )
      assert.strictEqual(fault?.file, file)
      assert.include(fault?.message ?? '', 'file search')
      assert.isString(fault?.hint)
      const equivalent = validateDefinition(files, {
        workingTools: evidence({
          ...proof,
          demonstrated: [['file read', 'file listing', 'file search']],
        }),
      })
      assert.deepStrictEqual(equivalent.workingTools?.get('planner'), {
        operations: ['file read', 'file listing', 'file search'],
        delegation: false,
      })
      assert.isEmpty(reader.record)
    }),
)

it.each([
  ['files: write', 'file listing'],
  ['files: write', 'file read'],
  ['files: read', 'file search'],
  ['files: write', 'file write'],
  ['shell: true', 'shell'],
  ['web: both', 'web search'],
  ['web: both', 'web fetch'],
  ['web: search', 'web search'],
  ['web: fetch', 'web fetch'],
] as const)(
  '%s needs a separate demonstration of %s',
  async (policy, missing) => {
    const files = await planner(`capabilities: { ${policy} }\n`)
    const all: ToolEvidence['demonstrated'] = [
      ...writer.demonstrated,
      ['web search'],
      ['web fetch'],
    ]
    const check = (demonstrated: ToolEvidence['demonstrated']) =>
      validateDefinition(files, {
        workingTools: evidence({ ...writer, demonstrated }),
      })
    const accepted = check(all)
    assert.isTrue(accepted.ok)
    if (policy === 'web: search' || policy === 'web: fetch') {
      assert.deepStrictEqual(
        accepted.workingTools?.get('planner')?.operations,
        [missing],
      )
    }
    const refused = check(all.filter(([operation]) => operation !== missing))
    assert.isFalse(refused.ok)
    assert.isTrue(refused.problems.some((p) => p.message.includes(missing)))
  },
)

it('checks intact agents alongside a malformed policy without defaulting the broken one', async () => {
  const files = await planner('capabilities: { files: invalid }\n')
  const builder = 'agents/builder.md'
  files[builder] =
    files[builder]?.replace('tokens: 2000000', 'tokens: invalid') ?? ''
  const result = validateDefinition(files, { workingTools: new Map() })
  assert.isTrue(
    result.problems.some(
      (p) => p.file === builder && p.path === '/budget/tokens',
    ),
  )
  assert.deepStrictEqual(
    result.problems
      .filter((p) => p.code === 'tool_evidence_missing')
      .map((p) => p.file),
    ['agents/builder.md'],
  )
  assert.isFalse(
    validateDefinition(files, {
      workingTools: evidence(writer),
    }).workingTools?.has('planner'),
  )
})

it('requires matching evidence even for a default and preserves required delegation', async () => {
  const files = await planner('')
  for (const workingTools of [
    new Map(),
    evidence({ ...writer, harness: 'reader' }),
    evidence({ ...writer, model: 'other' }),
    evidence({ ...writer, environment: 'other' }),
    evidence({ ...writer, demonstrated: [] }),
  ]) {
    assert.isFalse(validateDefinition(files, { workingTools }).ok)
  }
  const required = await planner('capabilities: { delegation: required }\n')
  const workingTools = evidence(writer)
  const unavailable = validateDefinition(required, { workingTools })
  assert.isFalse(unavailable.ok)
  assert.isFalse(unavailable.workingTools?.has('planner'))
  assert.deepStrictEqual(
    validateDefinition(required, {
      workingTools,
      subAgents: ['writer'],
    }).workingTools?.get('planner'),
    { operations: [], delegation: true },
  )
})
