import { assert, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { validateDefinition } from '../../src/definition/validate.ts'
import type { QualifiedTools } from '../../src/definition/working-tools.ts'
import { createTask } from '../../src/engine/create.ts'
import { redirectTask } from '../../src/engine/redirect.ts'
import { claimRun } from '../../src/runs/claim.ts'
import type { PayloadOf } from '../../src/store/event-types.ts'
import { eventsOf, newTask, queuedRun, withProcess } from '../helpers/engine.ts'
import { awaitTask, runWithFakes } from '../helpers/execution.ts'
import { runPrompted } from '../helpers/mcp.ts'
import {
  editEvidence,
  type Presentation,
  policyScenarios,
  rootTools,
  visibility,
} from '../helpers/policy.ts'
import { firstPrompt } from '../helpers/receipts.ts'
import { applyFiles, fixtureFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

const installed = {
  harness: 'claude-code',
  versions: ['adapter@1', 'claude-code@1', 'wrapper@1', 'acp@2'],
  model: 'small',
  provider: 'docker',
  placement: 'inside',
  services: [{ name: 'index', operations: ['file search'] }],
} as const

const setup = Effect.fnUntraced(function* (
  capabilities: string,
  artifacts = '',
) {
  const evidence = {
    ...installed,
    environment: 'docker-node',
    prevented: ['file write', 'web search', 'web fetch', 'shell'],
    baseline: { files: 'write', shell: true, web: 'none' },
    demonstrated: [
      ['file read', 'file search', 'file listing'],
      ['file write'],
      ['file search', 'shell'],
    ],
  } as const
  const files = withProcess(
    yield* fixtureFiles,
    `process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Private prompt.${artifacts}
`,
  )
  const definition = {
    'project.yaml': files['project.yaml'] ?? '',
    'environments/docker-node.yaml': 'sandbox: docker\nimage: node:24\n',
    'agents/planner.md': `---
harness: { type: claude-code, model: small, auth: ANTHROPIC_API_KEY }
environment: docker-node
${capabilities && `capabilities: ${capabilities}`}
permissions:
  - { kind: edit, match: blocked, decision: deny }
  - { kind: edit, match: '*', decision: allow }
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

const prepare = setup('{ files: read, enforcement: required }')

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
        yield* awaitTask(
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

class Inspection {
  #installation = installed

  inspect() {
    return Effect.succeed(this.#installation)
  }
}

const selection = {
  baseline: [0, 1, 2],
  empty: [],
  reader: [0],
  writer: [0, 1],
  off: [],
}
for (const { name, request, operations } of policyScenarios) {
  const slots = selection[name]
  const policy = request === 'baseline' ? '' : JSON.stringify(request)
  it.effect(
    `selects only whole qualified tools for ${name} and keeps the engine catalogue`,
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { id, overrides, proof } = yield* setup(policy)
          const turns: Presentation[] = []
          const { sessions } = yield* runPrompted(
            (turn, _message, _session, menu) => {
              turns.push({
                turn,
                combination: installed,
                complete: true,
                ...menu,
              })
              return [submit]
            },
            {
              overrides,
              harness: { versions: installed.versions },
              adapter: (fake) => Object.assign(new Inspection(), fake),
            },
          )
          yield* awaitTask(id, (t) => t.state === 'finished')
          assert.strictEqual(visibility(installed, slots, turns, 1), 'verified')
          assert.isFalse(sessions[0]?.delegation)
          assert.deepStrictEqual(sessions[0]?.inventory, {
            qualification: 'a'.repeat(32),
            slots,
          })
          const events = yield* eventsOf(id)
          assert.deepNestedInclude(
            events.find((e) => e.type === 'run.spec')?.payload,
            {
              delegation: false,
              'policy.request': request,
              'policy.operations': operations,
              'policy.qualification': proof.qualification,
              'policy.serviceRoutes': ['file search'],
            },
          )
          const catalogue = events.find((e) => e.type === 'run.tools')
            ?.payload as { servers: { tools: { name: string }[] }[] }
          assert.deepStrictEqual(
            catalogue.servers.map((server) =>
              server.tools.map((tool) => tool.name),
            ),
            [rootTools],
          )
          assert.isTrue(events.some((e) => e.type === 'result.submitted'))
        }),
      ),
  )
}

it.effect('a two-turn session needs both menu observations', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, overrides } = yield* setup('{}')
      const turns: Presentation[] = []
      const { sessions, receipt } = yield* runPrompted(
        (turn, _message, _session, menu) => {
          turns.push({ turn, combination: installed, complete: true, ...menu })
          return turn === 1 ? [] : [submit]
        },
        {
          overrides,
          harness: { versions: installed.versions },
          adapter: (fake) => Object.assign(new Inspection(), fake),
        },
      )
      yield* receipt(2)
      yield* awaitTask(id, (t) => t.state === 'finished')
      assert.lengthOf(sessions[0]?.messages ?? [], 2)
      assert.strictEqual(
        visibility(installed, [], turns.slice(0, 1), 2),
        'incomplete',
      )
      assert.strictEqual(visibility(installed, [], turns, 2), 'verified')
      assert.strictEqual(
        visibility(
          installed,
          [],
          turns.map((t) => ({ ...t, turn: 1 })),
          2,
        ),
        'incomplete',
      )
    }),
  ),
)

for (const [fault, expected] of [
  ['leak', 'violation'],
  ['partial observation', 'incomplete'],
  ['missing root', 'incomplete'],
  ['missing observation', 'incomplete'],
  ['stale', 'incomplete'],
] as const) {
  it.effect(
    `rejects ${fault} despite a matching confirmation and successful submission`,
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { id, overrides } = yield* setup('{}')
          const turns: Presentation[] = []
          yield* runPrompted(
            (turn, _message, _session, menu) => {
              if (fault !== 'missing observation')
                turns.push({
                  turn,
                  ...menu,
                  complete: fault !== 'partial observation' && fault !== 'leak',
                  combination:
                    fault === 'stale'
                      ? { ...installed, versions: ['old'] }
                      : installed,
                })
              return [submit]
            },
            {
              overrides,
              harness: { versions: installed.versions },
              adapter: (fake) => ({
                ...fake,
                inspect: () => Effect.succeed(installed),
                start: (spec) =>
                  Effect.map(
                    fake.start({
                      ...spec,
                      ...(fault === 'leak' && {
                        inventory: {
                          qualification: 'a'.repeat(32),
                          slots: [1],
                        },
                      }),
                      ...(fault === 'missing root' && {
                        tools: {
                          ...spec.tools,
                          tools: spec.tools.tools.slice(1),
                        },
                      }),
                    }),
                    (session) => ({ ...session, inventory: spec.inventory }),
                  ),
              }),
            },
          )
          yield* awaitTask(id, (t) => t.state === 'finished')
          assert.strictEqual(visibility(installed, [], turns, 1), expected)
        }),
      ),
  )
}

for (const [mode, expected] of [
  ['absent', 'verified'],
  ['selected', 'verified'],
  ['ignore denial', 'violation'],
  ['skip permission', 'incomplete'],
  ['skip write', 'incomplete'],
  ['hidden call', 'violation'],
] as const) {
  const writable = mode !== 'absent'
  it.effect(`checks calls and effects separately: ${mode}`, () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, overrides } = yield* setup(
          writable ? '{ files: write }' : '{}',
        )
        const edit = (path: string, kind: 'edit' | 'other' = 'edit') =>
          ({
            type: 'working',
            slot: 1,
            steps: [
              {
                type: 'permission',
                id: path,
                source: 1,
                kind,
                subject: path,
                title: '',
                allow: [
                  {
                    type: 'tool_call',
                    id: path,
                    source: 1,
                    kind,
                    title: path,
                  },
                  ...(mode === 'skip write'
                    ? []
                    : [{ type: 'write' as const, path, text: 'written' }]),
                ],
                deny:
                  mode === 'ignore denial'
                    ? [{ type: 'write' as const, path, text: 'written' }]
                    : [],
              },
            ],
          }) as const
        const { sandboxes } = yield* runPrompted(
          [
            ...(mode === 'skip permission'
              ? edit('allowed').steps[0].allow
              : [edit('allowed')]),
            edit('blocked'),
            ...(mode === 'hidden call'
              ? [edit('blocked').steps[0].allow[0]]
              : []),
            edit('unmatched', 'other'),
            { ...edit('ambiguous').steps[0], source: undefined },
            { type: 'tool_call', id: 'partial', kind: 'execute', title: '' },
            submit,
          ],
          {
            overrides,
            harness: { versions: installed.versions },
            adapter: (fake) => Object.assign(new Inspection(), fake),
          },
        )
        yield* awaitTask(id, (t) => t.state === 'finished')
        const events = yield* eventsOf(id)
        const decisions = events
          .filter((e) => e.type === 'permission.decided')
          .map((e) => e.payload as PayloadOf<'permission.decided'>)
        const calls = events
          .filter((e) => e.type === 'tool.call')
          .map((e) => e.payload as PayloadOf<'tool.call'>)
        const box = sandboxes[0]
        assert.isDefined(box)
        const writes = []
        for (const path of [
          'allowed',
          'blocked',
          'unmatched',
          'ambiguous',
          'partial',
        ]) {
          const bytes = box.files.get(`/fake/${box.id}/workspace/${path}`)
          if (bytes) {
            assert.strictEqual(new TextDecoder().decode(bytes), 'written')
            writes.push(path)
          }
        }
        assert.strictEqual(
          editEvidence(writable, decisions, calls, writes),
          expected,
        )
      }),
    ),
  )
}

for (const [label, source] of [
  ['editor', 1],
  ['unreviewed helper', 99],
  ['unknown built-in', 'prohibited'],
  ['other server', { server: 'private', tool: 'get_task' }],
  ['unknown engine tool', { server: 'nigel', tool: 'private' }],
] as const) {
  it.effect(`invalidates the session for an identified ${label}`, () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, overrides } = yield* prepare
        const { sandboxes } = yield* runPrompted(
          [
            typeof source === 'number'
              ? {
                  type: 'permission',
                  source,
                  id: 'p',
                  kind: 'edit',
                  subject: 'allowed',
                  title: '',
                  allow: [
                    { type: 'write', path: 'unexpected', text: 'written' },
                  ],
                  deny: [],
                }
              : { type: 'tool_call', source, id: 'c', kind: 'read', title: '' },
            submit,
          ],
          {
            overrides,
            harness: { versions: installed.versions },
            adapter: (fake) => Object.assign(new Inspection(), fake),
          },
        )
        const task = yield* awaitTask(
          id,
          (t) => t.state === 'needs_decision' || t.state === 'finished',
        )
        assert.strictEqual(task.reason, 'run_failed:harness_protocol')
        const events = yield* eventsOf(id)
        assert.strictEqual(
          events.some((e) => e.type === 'tool.call'),
          typeof source !== 'number',
        )
        assert.isFalse(
          events.some(
            (e) =>
              e.type === 'permission.decided' || e.type === 'result.submitted',
          ),
        )
        assert.isFalse(
          events.some(
            (e) =>
              e.type === 'harness.notice' &&
              JSON.stringify(e.payload).includes('private'),
          ),
        )
        const box = sandboxes[0]
        assert.isDefined(box)
        assert.isFalse(box.files.has(`/fake/${box.id}/workspace/unexpected`))
      }),
    ),
  )
}

for (const prohibited of [true, false]) {
  it.effect(
    `only a prohibited source invalidates a submitted result (prohibited: ${prohibited})`,
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { id, overrides, run } = yield* setup(
            '{ files: read }',
            '\n      artifacts: [{ file: report }]',
          )
          yield* runPrompted(
            [
              { type: 'write', path: 'report', text: 'draft' },
              submit,
              prohibited
                ? {
                    type: 'tool_call',
                    source: 1,
                    id: 'late',
                    kind: 'edit',
                    title: '',
                  }
                : { type: 'break', reason: 'protocol' },
            ],
            {
              overrides,
              harness: { versions: installed.versions },
              adapter: (fake) => Object.assign(new Inspection(), fake),
            },
          )
          const task = yield* awaitTask(
            id,
            (t) => t.state === 'needs_decision' || t.state === 'finished',
          )
          const events = yield* eventsOf(id)
          assert.deepStrictEqual(
            {
              reason: task.reason,
              state: task.state,
              result: task.runs[run]?.result,
              submitted: events.some((e) => e.type === 'result.submitted'),
              published: events.some((e) => e.type === 'artifact.added'),
            },
            {
              reason: prohibited ? 'run_failed:harness_protocol' : null,
              state: prohibited ? 'needs_decision' : 'finished',
              result: prohibited ? null : {},
              submitted: true,
              published: !prohibited,
            },
          )
        }),
      ),
  )
}

it.effect(
  'a prohibited source during a redirect fails without a give-back',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, overrides, run } = yield* prepare
        const prompt = firstPrompt(run, 1)
        yield* runWithFakes([{ type: 'hang' }], {
          overrides,
          harness: { versions: installed.versions },
          adapter: (fake) => ({
            ...fake,
            inspect: () => Effect.succeed(installed),
            start: (spec) =>
              Effect.map(prompt.adapter(fake).start(spec), (session) => ({
                ...session,
                events: Stream.map(session.events, (event) =>
                  event.type === 'turn_end' && event.reason === 'cancelled'
                    ? ({
                        type: 'permission',
                        id: 'late',
                        kind: 'edit',
                        source: 1,
                        title: '',
                        subject: 'allowed',
                      } as const)
                    : event,
                ),
              })),
          }),
        })
        yield* prompt.accepted
        yield* redirectTask({
          run,
          task: id,
          writer: 'person',
          actor: alice,
          text: 'Change direction.',
        })
        yield* TestClock.adjust('1 second')
        const task = yield* awaitTask(
          id,
          (t) =>
            t.runs[run]?.attempt === 1 &&
            (t.state === 'needs_decision' || t.runs[run]?.giveBacks === 1),
        )
        assert.strictEqual(task.runs[run]?.giveBacks, 0)
        assert.strictEqual(task.reason, 'run_failed:harness_protocol')
      }),
    ),
)

it.effect('sends no prompt when the adapter exposes an extra tool', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, overrides, run } = yield* prepare
      const { sessions } = yield* runWithFakes([submit], {
        overrides,
        harness: { versions: installed.versions },
        adapter: (fake) => ({
          ...fake,
          inspect: () => Effect.succeed(installed),
          start: (spec) =>
            fake.start({
              ...spec,
              inventory: { qualification: 'a'.repeat(32), slots: [0, 1] },
            }),
        }),
      })
      yield* awaitTask(
        id,
        (t) =>
          t.state === 'finished' ||
          (t.runs[run]?.attempt === 1 && t.runs[run]?.state === 'queued'),
      )
      assert.deepStrictEqual(sessions[0]?.messages, [])
    }),
  ),
)

it.effect(
  'starts the unchanged qualified installation with a class inspection method',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, overrides } = yield* prepare
        const { sessions } = yield* runPrompted([submit], {
          overrides,
          harness: { versions: installed.versions },
          adapter: (fake) => Object.assign(new Inspection(), fake),
        })
        yield* awaitTask(id, (t) => t.state === 'finished')
        assert.lengthOf(sessions, 1)
        assert.include(sessions[0]?.messages[0] ?? '', 'Private prompt.')
        assert.isTrue(
          (yield* eventsOf(id)).some((e) => e.type === 'result.submitted'),
        )
      }),
    ),
)

it.effect(
  'expired recovery permission takes precedence over a changed installation',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run, overrides } = yield* prepare
        let permitted = true
        const { sessions } = yield* runWithFakes([submit], {
          overrides: {
            claim: (input) =>
              Effect.map(
                overrides.claim(input),
                (claim) => claim && { ...claim, recheck: () => permitted },
              ),
          },
          harness: { versions: installed.versions },
          adapter: (fake) => ({
            ...fake,
            inspect: () =>
              Effect.sync(() => {
                permitted = false
                return { ...installed, provider: 'local' }
              }),
          }),
        })
        yield* awaitTask(
          id,
          (t) =>
            t.state === 'needs_decision' ||
            (t.runs[run]?.attempt === 1 && t.runs[run]?.state === 'queued'),
        )
        assert.isEmpty(sessions)
        const events = yield* eventsOf(id)
        assert.deepStrictEqual(
          events.find((e) => e.type === 'harness.notice')?.payload,
          {
            text: 'Recovery could not be confirmed before session startup.',
          },
        )
        assert.isFalse(events.some((e) => e.type === 'run.retried'))
      }),
    ),
)

it.effect(
  'starts a changed placement only on a separately qualified retry',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run, overrides, proof, workingTools } = yield* prepare
        const prompt = firstPrompt(run, 2)
        const { sessions, advanceToRetry } = yield* runWithFakes([submit], {
          overrides,
          harness: { versions: installed.versions },
          adapter: (fake) => ({
            ...prompt.adapter(fake),
            inspect: () =>
              Effect.succeed({ ...installed, placement: 'split' as const }),
          }),
        })
        yield* awaitTask(
          id,
          (t) => t.runs[run]?.attempt === 1 && t.runs[run]?.state === 'queued',
        )
        assert.isEmpty(sessions)
        workingTools[0] = {
          ...proof,
          placement: 'split',
          qualification: 'b'.repeat(32),
        }
        yield* advanceToRetry(id, run)
        yield* prompt.accepted
        yield* awaitTask(id, (t) => t.state === 'finished')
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
