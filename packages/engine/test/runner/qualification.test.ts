import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { validateDefinition } from '../../src/definition/validate.ts'
import type { QualifiedTools } from '../../src/definition/working-tools.ts'
import { createTask } from '../../src/engine/create.ts'
import { claimRun } from '../../src/runs/claim.ts'
import { eventsOf, newTask, queuedRun, withProcess } from '../helpers/engine.ts'
import { runWithFakes, untilTask } from '../helpers/execution.ts'
import { applyFiles, fixtureFiles } from '../helpers/snapshots.ts'
import { withStore } from '../helpers/store.ts'

const installed = {
  harness: 'claude-code',
  versions: ['adapter@1', 'claude-code@1', 'wrapper@1', 'acp@2'],
  model: 'small',
  provider: 'docker',
  placement: 'inside',
  services: [{ name: 'index', operations: ['file search'] }],
} as const

const prepare = Effect.gen(function* () {
  const evidence = {
    ...installed,
    environment: 'docker-node',
    prevented: ['file write', 'web search', 'web fetch', 'shell'],
    baseline: { files: 'write', shell: true, web: 'none' },
    demonstrated: [['file read', 'file search', 'file listing']],
  } as const
  const files = withProcess(
    yield* fixtureFiles,
    `process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Private prompt.
`,
  )
  const definition = {
    'project.yaml': files['project.yaml'] ?? '',
    'environments/docker-node.yaml': 'sandbox: docker\nimage: node:24\n',
    'agents/planner.md': `---
harness: { type: claude-code, model: small, auth: ANTHROPIC_API_KEY }
environment: docker-node
capabilities: { files: read, enforcement: required }
---
Private instructions.`,
  }
  const deployment = { workingTools: new Map([['planner', evidence]]) }
  assert.isDefined(validateDefinition(definition, deployment).definition)
  const { project, version } = yield* applyFiles(definition, deployment)
  const { id } = yield* createTask(newTask(project))
  const proof: QualifiedTools = {
    ...evidence,
    project,
    version,
    agent: 'planner',
    runner: 'runner-1',
    qualification: 'a'.repeat(32),
  }
  const workingTools = [proof]
  const context =
    yield* Effect.context<Effect.Services<ReturnType<typeof claimRun>>>()
  const overrides = {
    claim: (input: Parameters<typeof claimRun>[0]) =>
      Effect.provideContext(claimRun(input, { workingTools }), context),
  }
  return { id, run: yield* queuedRun(id), overrides, proof, workingTools }
})

const submit = {
  type: 'call',
  name: 'submit_result',
  args: { result: {} },
} as const

for (const [change, delta] of [
  ['missing inspection', undefined],
  ['adapter type', { harness: 'other' }],
  ...installed.versions.map(
    (part, i) =>
      [
        part,
        {
          versions: installed.versions.map((v, j) => (i === j ? `${v}.1` : v)),
        },
      ] as const,
  ),
  ['model', { model: 'private model' }],
  ['provider', { provider: 'local' }],
  ['placement', { placement: 'split' }],
  [
    'service with identical operations',
    { services: [{ name: 'private', operations: ['file search'] }] },
  ],
  [
    'service authority',
    { services: [{ name: 'index', operations: ['shell'] }] },
  ],
] as const) {
  it.effect(`refuses changed installation before agent work: ${change}`, () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run, overrides } = yield* prepare
        const { sessions } = yield* runWithFakes([submit], {
          overrides,
          harness: { versions: installed.versions },
          adapter: (fake) =>
            delta
              ? {
                  ...fake,
                  inspect: () => Effect.succeed({ ...installed, ...delta }),
                }
              : fake,
        })
        yield* untilTask(
          id,
          (t) =>
            t.state === 'finished' ||
            (t.runs[run]?.attempt === 1 && t.runs[run]?.state === 'queued'),
        )
        assert.isEmpty(sessions)
        const events = yield* eventsOf(id)
        assert.deepStrictEqual(
          events.find((e) => e.type === 'harness.notice')?.payload,
          {
            text: 'The installed combination does not match the working tool qualification.',
          },
        )
        assert.isFalse(
          events.some(
            (e) => e.type === 'run.tools' || e.type === 'result.submitted',
          ),
        )
      }),
    ),
  )
}

it.effect(
  'starts the unchanged qualified installation and accepts its engine call',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, overrides } = yield* prepare
        const { sessions } = yield* runWithFakes([submit], {
          overrides,
          harness: { versions: installed.versions },
          adapter: (fake) => ({
            ...fake,
            inspect: () => Effect.succeed(installed),
          }),
        })
        yield* untilTask(id, (t) => t.state === 'finished')
        assert.lengthOf(sessions, 1)
        assert.include(sessions[0]?.messages[0] ?? '', 'Private prompt.')
        assert.isTrue(
          (yield* eventsOf(id)).some((e) => e.type === 'result.submitted'),
        )
      }),
    ),
)

it.effect(
  'starts a changed placement only on a separately qualified retry',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run, overrides, proof, workingTools } = yield* prepare
        const { sessions } = yield* runWithFakes([submit], {
          overrides,
          harness: { versions: installed.versions },
          adapter: (fake) => ({
            ...fake,
            inspect: () =>
              Effect.succeed({ ...installed, placement: 'split' as const }),
          }),
        })
        yield* untilTask(
          id,
          (t) => t.runs[run]?.attempt === 1 && t.runs[run]?.state === 'queued',
        )
        assert.isEmpty(sessions)
        workingTools[0] = {
          ...proof,
          placement: 'split',
          qualification: 'b'.repeat(32),
        }
        yield* untilTask(id, (t) => t.state === 'finished')
        assert.lengthOf(sessions, 1)
        const specs = (yield* eventsOf(id)).filter((e) => e.type === 'run.spec')
        assert.lengthOf(specs, 2)
        assert.deepNestedInclude(specs[0]?.payload, {
          'policy.placement': 'inside',
          'policy.qualification': 'a'.repeat(32),
        })
        assert.deepNestedInclude(specs[1]?.payload, {
          'policy.placement': 'split',
          'policy.qualification': 'b'.repeat(32),
        })
        assert.notMatch(
          JSON.stringify(specs),
          /Private prompt|Private instructions|auth-value|"index"/u,
        )
      }),
    ),
)
