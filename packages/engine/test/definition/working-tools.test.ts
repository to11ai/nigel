import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { validateDefinition } from '../../src/definition/validate.ts'
import type { ToolEvidence } from '../../src/definition/working-tools.ts'
import { fakeHarnessAdapter } from '../../src/harness/fake.ts'
import { changed } from '../helpers/changed.ts'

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
