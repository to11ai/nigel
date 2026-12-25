import { gunzipSync } from 'node:zlib'
import { assert, it } from '@effect/vitest'
import {
  Clock,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Logger,
  Queue,
  Stream,
} from 'effect'
import { TestClock } from 'effect/testing'
import type { Step } from '../../../../scripts/checkpoint.ts'
import { commentTask } from '../../src/engine/comment.ts'
import { createTask } from '../../src/engine/create.ts'
import { type FoldedRun, foldTask } from '../../src/engine/fold.ts'
import { cancelTask, moveTask } from '../../src/engine/move.ts'
import { answerQuestion } from '../../src/engine/questions.ts'
import { redirectTask } from '../../src/engine/redirect.ts'
import type { EngineTools } from '../../src/harness/types.ts'
import { inProcess, losing } from '../../src/runner/api.ts'
import { recoveryClaims } from '../../src/runner/continuation.ts'
import {
  memoryTranscripts,
  TranscriptError,
} from '../../src/runner/transcripts.ts'
import type { Batch } from '../../src/runs/append.ts'
import type { AttemptOver } from '../../src/runs/confirm.ts'
import { SandboxError, SandboxFileError } from '../../src/sandbox/types.ts'
import { canonical } from '../../src/store/canonical.ts'
import { readContent } from '../../src/store/content.ts'
import { Database } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import { sha256 } from '../../src/store/hash.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import { memoryBlobs } from '../helpers/blobs.ts'
import {
  applyProcess,
  chain,
  eventsOf,
  newTask,
  queuedRun,
  withProcess,
} from '../helpers/engine.ts'
import { awaitTask, runWithFakes } from '../helpers/execution.ts'
import { awaiting, firstPrompt } from '../helpers/receipts.ts'
import { passing } from '../helpers/runner.ts'
import { applyFiles, fixtureFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'
import { clearCheckpoint, currentTiming } from '../helpers/timing.ts'

const plan = `process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Write a short plan.
`

const submit = {
  type: 'call',
  name: 'submit_result',
  args: { result: {} },
} as const

const awaitRun = (
  id: string,
  run: string,
  reached: (r: FoldedRun) => boolean,
) =>
  awaitTask(id, (task) => {
    const current = task.runs[run]
    return current?.attempt === 1 && reached(current)
  })

type Beats = Effect.Success<ReturnType<typeof runWithFakes>>['beats']

const heartbeat = Effect.fnUntraced(function* (beats: Beats, run: string) {
  const previous = beats.at(-1)
  yield* TestClock.adjust(defaults.runner.heartbeatMs)
  const beat = beats.at(-1)
  assert.isDefined(beat)
  assert.notStrictEqual(beat, previous)
  assert.deepInclude(beat.attempts[0], { run, attempt: 1 })
  yield* awaiting(`heartbeat ${run}:1`, beat.settled)
  return beat
})

// Why: a tool can commit before its reply reaches the fake. Match only the
// scripted duration, even if the runner schedules another timer as long.
const scriptClock = Effect.map(Clock.Clock, (clock) => {
  const starts = new Map<Duration.Duration, Deferred.Deferred<void>>()
  return {
    timer(name: string, ms: number) {
      const duration = Duration.millis(ms)
      const started = Deferred.makeUnsafe<void>()
      starts.set(duration, started)
      return { duration, started: awaiting(name, Deferred.await(started)) }
    },
    provide: Effect.provideService(Clock.Clock, {
      ...clock,
      sleep: (duration) => {
        const start = starts.get(duration)
        const sleep =
          /* virtual timer: register the runner or fake timer */ clock.sleep(
            duration,
          )
        if (!start) return sleep
        return Effect.gen(function* () {
          const timer = yield* Effect.forkChild(sleep, {
            startImmediately: true,
          })
          yield* Deferred.succeed(start, undefined)
          yield* Fiber.join(timer)
        })
      },
    }),
  }
})

it.effect(
  'a comment and redirect during setup follow the skills in the first prompt',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyFiles({
          ...withProcess(yield* fixtureFiles, `${plan}      skills: [lint]\n`),
          'skills/lint/SKILL.md': 'Check style.',
        })
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const form = yield* inProcess
        const setup = yield* Deferred.make<void>()
        const preparing = yield* Deferred.make<void>()
        const prompt = firstPrompt(run, 1)
        const delivered = yield* Deferred.make<void>()
        const { sessions, beats } = yield* runWithFakes([submit], {
          adapter: prompt.adapter,
          provider: (fake) => ({
            ...fake,
            create: (spec) =>
              Effect.map(fake.create(spec), (sandbox) => ({
                ...sandbox,
                // Keep the first setup command open until both messages arrive.
                spawn: (...args) =>
                  Effect.tap(sandbox.spawn(...args), () =>
                    Effect.andThen(
                      Deferred.succeed(preparing, undefined),
                      Deferred.await(setup),
                    ),
                  ),
              })),
          }),
          // A pending redirect makes the engine refuse submit_result.
          replyAfter: Deferred.await(delivered),
          overrides: {
            heartbeat: (input) =>
              input.attempts[0]?.confirmed?.length === 2
                ? Effect.tap(form.heartbeat(input), () =>
                    Deferred.succeed(delivered, undefined),
                  )
                : form.heartbeat(input),
          },
        })
        yield* awaiting(`setup ${run}:1`, Deferred.await(preparing))
        yield* commentTask({
          task: id,
          writer: 'person',
          actor: alice,
          text: 'Check spacing.',
        })
        yield* redirectTask({
          run,
          task: id,
          writer: 'person',
          actor: alice,
          text: 'Use tabs.',
        })
        assert.lengthOf((yield* heartbeat(beats, run)).steering, 2)
        assert.isEmpty(sessions)
        yield* Deferred.succeed(setup, undefined)
        yield* prompt.accepted
        yield* heartbeat(beats, run)
        yield* awaitTask(id, (t) => t.state === 'finished')
        assert.lengthOf(sessions, 1)
        assert.strictEqual(sessions[0]?.interrupts, 0)
        assert.lengthOf(sessions[0]?.messages ?? [], 1)
        assert.match(
          sessions[0]?.messages[0] ?? '',
          /# Skills[\s\S]+the stage wins\.\n\nComment from alice:\n\nCheck spacing\.\n\nRedirect from alice:\n\nUse tabs\.$/,
        )
        assert.deepStrictEqual(
          (yield* eventsOf(id))
            .filter((e) => e.type === 'steering.delivered')
            .map((e) => e.payload),
          [
            {
              messages: [
                { id: 1, kind: 'comment', way: 'next_turn' },
                { id: 2, kind: 'redirect', way: 'next_turn' },
              ],
            },
          ],
        )
      }),
    ),
)

it.effect(
  'a held comment replaces the reminder but a kept result leaves later comments for the next stage',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const endFirstTurn = yield* Deferred.make<void>()
        const prompt = firstPrompt(run, 1)
        const clock = yield* scriptClock
        const planning = clock.timer(`comment turn ${run}:1`, 3000)
        const cleanup = clock.timer(`result reply ${run}:1`, 3000)
        const nextPrompt = yield* Deferred.make<void>()
        const { sessions, beats } = yield* runWithFakes(
          (turn) =>
            turn === 1
              ? []
              : [
                  { type: 'wait', duration: planning.duration },
                  { ...submit, args: { result: { plan: 'Ready.' } } },
                  { type: 'wait', duration: cleanup.duration },
                ],
          {
            places: 1,
            adapter: (fake) => ({
              ...fake,
              start: (spec) =>
                Effect.map(prompt.adapter(fake).start(spec), (session) => ({
                  ...session,
                  send: (text, key) =>
                    Effect.tap(session.send(text, key), (reply) =>
                      !key.startsWith(`${run}:`) &&
                      key.endsWith(':1:message:1') &&
                      reply === 'next_turn'
                        ? Deferred.succeed(nextPrompt, undefined)
                        : Effect.void,
                    ),
                  events: Stream.tap(session.events, (event) =>
                    event.type === 'turn_end' && event.delivered === 1
                      ? Deferred.await(endFirstTurn)
                      : Effect.void,
                  ),
                })),
            }),
          },
        ).pipe(clock.provide)
        const comment = (text: string) =>
          commentTask({ task: id, writer: 'person', actor: alice, text })
        yield* prompt.accepted
        yield* comment('Plan it.')
        assert.deepInclude((yield* heartbeat(beats, run)).steering[0], {
          id: 1,
        })
        assert.lengthOf(sessions[0]?.messages ?? [], 1)
        yield* Deferred.succeed(endFirstTurn, undefined)
        yield* planning.started
        assert.strictEqual(
          sessions[0]?.messages[1],
          'Comment from alice:\n\nPlan it.',
        )
        yield* comment('Before result.')
        assert.deepInclude((yield* heartbeat(beats, run)).steering[0], {
          id: 2,
        })
        yield* heartbeat(beats, run)
        yield* heartbeat(beats, run)
        yield* awaitRun(id, run, (r) => r.result != null)
        yield* comment('After result.')
        yield* cleanup.started
        assert.deepInclude((yield* heartbeat(beats, run)).steering.at(-1), {
          id: 3,
          kind: 'comment',
          text: 'Comment from alice:\n\nAfter result.',
        })
        yield* TestClock.adjust(2000)
        yield* awaitRun(id, run, (r) => r.over)
        yield* TestClock.adjust(defaults.runner.claimMs)
        yield* awaiting(`next stage prompt ${id}`, Deferred.await(nextPrompt))
        assert.lengthOf(sessions[0]?.attempts ?? [], 2)
        assert.match(
          sessions[1]?.messages[0] ?? '',
          /Before result\.[\s\S]+After result\./,
        )
        const events = yield* eventsOf(id)
        assert.isFalse(events.some((e) => e.type === 'harness.notice'))
        assert.deepStrictEqual(
          events
            .filter((e) => e.type === 'steering.delivered')
            .map((e) => e.payload),
          [{ messages: [{ id: 1, kind: 'comment', way: 'next_turn' }] }],
        )
      }),
    ),
)

for (const folder of ['custom', undefined]) {
  it.effect(
    `writes and names skills in ${folder ?? 'the fallback folder'}`,
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const files = yield* fixtureFiles
          const { project } = yield* applyFiles({
            ...withProcess(files, `${plan}      skills: [lint]\n`),
            'agents/planner.md': (files['agents/planner.md'] ?? '').replace(
              '---',
              '---\nskills: [review]',
            ),
            'skills/review/SKILL.md': 'Read the notes.',
            'skills/review/docs/notes.md': 'Résumé\n',
            'skills/lint/SKILL.md': 'Check style.',
          })
          const { id } = yield* createTask(newTask(project))
          const { sessions, sandboxes } = yield* runWithFakes(
            [submit],
            folder ? { skillsFolder: folder } : {},
          )
          yield* awaitTask(id, (t) => t.state === 'finished')
          const root = `${sessions[0]?.config}/${folder ?? 'skills'}`
          const written = sandboxes[0]?.files
          assert.isDefined(written)
          assert.deepStrictEqual(
            Object.fromEntries(
              Array.from(written, ([path, bytes]) => [
                path,
                new TextDecoder().decode(bytes),
              ]),
            ),
            {
              [String(sessions[0]?.env.NIGEL_FILE_CATALOGUE)]: '[]',
              [`${root}/review/SKILL.md`]: 'Read the notes.',
              [`${root}/review/docs/notes.md`]: 'Résumé\n',
              [`${root}/lint/SKILL.md`]: 'Check style.',
            },
          )
          const spec = (yield* eventsOf(id)).find((e) => e.type === 'run.spec')
            ?.payload as { prompt: { digest: string } }
          const prompt = yield* readContent(
            yield* Database,
            id,
            spec.prompt.digest,
          )
          assert.deepStrictEqual(sessions[0]?.messages, [
            `${prompt}

# Skills

Read each of these files before you start, and follow it:

- ${root}/review/SKILL.md
- ${root}/lint/SKILL.md

Where a skill speaks of "the user", it means the people on this task. You reach them only with the tool ask.
Where a skill and the section "Stage" disagree, the stage wins.`,
          ])
        }),
      ),
  )
}

it.effect('the active budget bounds a stalled skill write', () =>
  withStore(() =>
    Effect.gen(function* () {
      const files = yield* fixtureFiles
      const { project } = yield* applyFiles({
        ...withProcess(files, `${plan}      skills: [lint]\n`),
        'agents/planner.md': (files['agents/planner.md'] ?? '').replace(
          '45m',
          '5s',
        ),
        'skills/lint/SKILL.md': 'Check style.',
      })
      const { id } = yield* createTask(newTask(project))
      const run = yield* queuedRun(id)
      const writing = yield* Deferred.make<void>()
      const interrupted = yield* Deferred.make<void>()
      const { sessions } = yield* runWithFakes([submit], {
        provider: (fake) => ({
          ...fake,
          create: (spec) =>
            Effect.map(fake.create(spec), (sandbox) => ({
              ...sandbox,
              writeFile: (path, bytes) =>
                path.endsWith('/SKILL.md')
                  ? Effect.andThen(
                      Deferred.succeed(writing, undefined),
                      Effect.onInterrupt(Effect.never, () =>
                        Deferred.succeed(interrupted, undefined),
                      ),
                    )
                  : sandbox.writeFile(path, bytes),
            })),
        }),
      })
      yield* awaiting(`skill write ${run}:1`, Deferred.await(writing))
      yield* TestClock.adjust(4999)
      assert.isFalse((yield* foldTask(yield* Database, id)).runs[run]?.over)
      assert.isFalse(Deferred.isDoneUnsafe(interrupted))
      yield* TestClock.adjust(1)
      yield* awaiting(
        `skill interruption ${run}:1`,
        Deferred.await(interrupted),
      )
      const task = yield* awaitRun(id, run, (r) => r.over)
      assert.strictEqual(task.reason, 'run_failed:budget_time')
      assert.lengthOf(sessions, 0)
    }),
  ),
)

it.effect.each([false, true])(
  'rejects an invalid relative skill path before writing it (recovery: %s)',
  (recovery) =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyFiles({
          ...withProcess(yield* fixtureFiles, `${plan}      skills: [lint]\n`),
          'skills/lint/SKILL.md': 'Check style.',
          'skills/lint/docs/../notes.md': 'Notes.',
        })
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const { sessions, sandboxes } = yield* runWithFakes([submit], {
          overrides: recovery
            ? yield* recoveryClaims(memoryBlobs(), () => ({
                contract: {
                  mode: 'automatic',
                  required: [],
                  submitted: new Map(),
                },
                producers: new Set(['plan']),
                authorized: true,
                versions: ['1.2.3'],
              }))
            : {},
          answer: (command) =>
            command === 'npm ci'
              ? { stdout: `${'a'.repeat(768 * 1024)}Installed.` }
              : {},
        })
        const task = yield* awaitTask(
          id,
          (t) => t.runs[run]?.attempt === 1 && t.runs[run]?.state !== 'running',
        )
        assert.strictEqual(yield* Clock.currentTimeMillis, 0)
        assert.strictEqual(task.runs[run]?.state, 'queued')
        assert.isEmpty(sessions)
        assert.deepStrictEqual(Array.from(sandboxes[0]?.files.keys() ?? []), [
          `/fake/${run}-1/temp/file-catalogue.json`,
        ])
        const events = (yield* eventsOf(id)).filter(
          (e) => e.type === 'setup.output' || e.type === 'harness.notice',
        )
        assert.deepInclude(events.at(-2)?.payload, { text: 'Installed.' })
        assert.strictEqual(events.at(-1)?.type, 'harness.notice')
      }),
    ),
)

for (const error of [
  new SandboxFileError({
    reason: 'not_a_file',
    message: 'SKILL.md is a directory',
    cause: undefined,
  }),
  new SandboxError({
    reason: 'not_supported',
    message: 'Writes disabled',
    cause: undefined,
  }),
])
  it.effect(
    `reports a failed skill write (${error.reason}) before starting the harness`,
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyFiles({
            ...withProcess(
              yield* fixtureFiles,
              `${plan}      skills: [lint]\n`,
            ),
            'skills/lint/SKILL.md': 'Check style.',
          })
          const { id } = yield* createTask(newTask(project))
          const run = yield* queuedRun(id)
          const { sessions } = yield* runWithFakes([submit], {
            provider: (fake) => ({
              ...fake,
              create: (spec) =>
                Effect.map(fake.create(spec), (sandbox) => ({
                  ...sandbox,
                  writeFile: (path, bytes) =>
                    path.endsWith('/SKILL.md')
                      ? Effect.fail(error)
                      : sandbox.writeFile(path, bytes),
                })),
            }),
          })
          yield* awaitTask(
            id,
            (t) =>
              t.runs[run]?.attempt === 1 && t.runs[run]?.state === 'queued',
          )
          assert.isEmpty(sessions)
          const events = yield* eventsOf(id)
          assert.deepInclude(
            events.find((e) => e.type === 'run.retried')?.payload,
            { reason: 'could_not_run' },
          )
          assert.deepStrictEqual(
            events.find((e) => e.type === 'harness.notice')?.payload,
            { text: `Could not install skills: ${error.message}` },
          )
        }),
      ),
  )

it.effect('reminds once, then fails two empty turns in a row', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { project } = yield* applyProcess(`${plan}      result:
        type: object
        required: [summary]
`)
      const { id } = yield* createTask(newTask(project))
      const run = yield* queuedRun(id)
      const { sessions } = yield* runWithFakes([])
      const task = yield* awaitTask(id, (t) => t.state === 'needs_decision')
      assert.strictEqual(task.runs[run]?.state, 'failed')
      assert.strictEqual(task.reason, 'run_failed:no_result')
      assert.deepStrictEqual(sessions[0]?.keys, [
        `${run}:1:message:1`,
        `${run}:1:message:2`,
      ])
      assert.strictEqual(
        sessions[0]?.messages[1],
        `You ended your turn without handing in a result. Do not repeat the work. Hand in the result now with the tool submit_result, or ask a person with the tool ask.

The result must match this JSON Schema:

{
  "type": "object",
  "required": [
    "summary"
  ]
}`,
      )
      assert.deepStrictEqual(
        (yield* eventsOf(id)).filter((e) => e.type === 'harness.notice'),
        [
          {
            type: 'harness.notice',
            payload: {
              text: 'The turn ended without a result and without a question. Sent a reminder.',
            },
          },
        ],
      )
    }),
  ),
)

const helper = {
  type: 'sub_agent',
  status: 'started',
  execution: 1,
  parent: null,
  name: 'check auth-value',
  model: 'model setup-value',
} as const

it.effect(
  'only the parent ends the turn after overlapping and nested helpers',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const { sessions } = yield* runWithFakes(
          [
            helper,
            { ...helper, execution: 2 },
            helper,
            {
              type: 'sub_agent',
              status: 'started',
              execution: 3,
              parent: 2,
              name: 'nested',
            },
            { type: 'sub_agent', execution: 3, status: 'cancelled' },
            { type: 'sub_agent', execution: 1, status: 'failed' },
            { type: 'sub_agent', execution: 1, status: 'failed' },
            { type: 'sub_agent', execution: 2, status: 'finished' },
            submit,
          ],
          { harness: { subAgents: true } },
        )
        const task = yield* awaitTask(id, (t) => t.state === 'finished')
        assert.deepStrictEqual(Object.keys(task.runs), [run])
        assert.lengthOf(sessions[0]?.messages ?? [], 1)
        const events = yield* readThread(yield* Database, id)
        const children = events.filter((e) => e.type.startsWith('sub_agent.'))
        const fields = { parent: null, name: 'check ***', model: 'model ***' }
        assert.deepStrictEqual(
          children.map((e) => [e.type, e.payload]),
          [
            ['sub_agent.started', { execution: 1, ...fields }],
            ['sub_agent.started', { execution: 2, ...fields }],
            ['sub_agent.started', { execution: 3, parent: 2, name: 'nested' }],
            ['sub_agent.cancelled', { execution: 3, duration_ms: 0 }],
            ['sub_agent.failed', { execution: 1, duration_ms: 0 }],
            ['sub_agent.finished', { execution: 2, duration_ms: 0 }],
          ],
        )
        for (const event of children)
          assert.deepInclude(event, { run, attempt: 1, class: 'process' })
      }),
    ),
)

it.effect('off prevents a qualified harness from launching a helper', () =>
  withStore(() =>
    Effect.gen(function* () {
      const files = yield* fixtureFiles
      const { project } = yield* applyFiles({
        ...withProcess(files, plan),
        'agents/planner.md': (files['agents/planner.md'] ?? '').replace(
          '---',
          '---\ncapabilities: { delegation: off }',
        ),
      })
      const { id } = yield* createTask(newTask(project))
      const { sessions } = yield* runWithFakes([helper, submit], {
        harness: { subAgents: true },
      })
      yield* awaitTask(id, (t) => t.state === 'finished')
      assert.strictEqual(sessions[0]?.delegation, false)
      assert.deepStrictEqual(sessions[0]?.inventory, {
        qualification: null,
        slots: [],
      })
      assert.isFalse(
        (yield* eventsOf(id)).some((e) => e.type === 'sub_agent.started'),
      )
    }),
  ),
)

it.effect('accepts a result on the reminder even with background work', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { project } = yield* applyProcess(plan)
      const { id } = yield* createTask(newTask(project))
      const run = yield* queuedRun(id)
      const { sessions } = yield* runWithFakes((turn) =>
        turn === 1 ? [] : [submit, { type: 'idle', background: ['build'] }],
      )
      const task = yield* awaitRun(id, run, (r) => r.over)
      assert.strictEqual(task.state, 'finished')
      assert.strictEqual(task.runs[run]?.state, 'succeeded')
      assert.lengthOf(sessions[0]?.messages ?? [], 2)
      const types = (yield* eventsOf(id)).map((event) => event.type)
      assert.deepStrictEqual(
        types.filter(
          (type) => type === 'harness.notice' || type === 'result.submitted',
        ),
        ['harness.notice', 'result.submitted'],
      )
    }),
  ),
)

it.effect('a trailing notice leaves the original idle deadline in place', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { project } = yield* applyProcess(plan)
      const { id } = yield* createTask(newTask(project))
      const run = yield* queuedRun(id)
      const prompt = firstPrompt(run, 1)
      const reminder = yield* Deferred.make<void>()
      const { sessions } = yield* runWithFakes(
        [
          { type: 'idle', background: ['build'], after: '5 minutes' },
          { type: 'notice', text: 'Usage recorded.' },
          { type: 'hang' },
        ],
        {
          injectMidTurn: true,
          adapter: (fake) => ({
            ...fake,
            start: (spec) =>
              Effect.map(prompt.adapter(fake).start(spec), (session) => ({
                ...session,
                send: (text, key) =>
                  Effect.tap(session.send(text, key), (answer) =>
                    key === `${run}:1:message:2` && answer === 'during_turn'
                      ? Deferred.succeed(reminder, undefined)
                      : Effect.void,
                  ),
              })),
          }),
        },
      )
      yield* prompt.accepted
      yield* TestClock.adjust(599_999)
      assert.lengthOf(sessions[0]?.messages ?? [], 1)
      yield* TestClock.adjust(1)
      yield* awaiting(`reminder ${run}:1`, Deferred.await(reminder))
      assert.include(sessions[0]?.messages[1] ?? '', 'submit_result')
    }),
  ),
)

it.effect(
  'a result ahead of a queued reminder finishes at its own turn end',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        const prompt = firstPrompt(yield* queuedRun(id), 1)
        const { sessions } = yield* runWithFakes(
          (turn) =>
            turn === 1
              ? [
                  { type: 'idle', background: ['build'], after: '5 minutes' },
                  { type: 'wait', duration: '6 minutes' },
                  submit,
                ]
              : [{ type: 'hang' }],
          { adapter: prompt.adapter },
        )
        yield* prompt.accepted
        yield* TestClock.adjust('10 minutes')
        assert.lengthOf(sessions[0]?.messages ?? [], 1)
        yield* TestClock.adjust('1 minute')
        yield* awaitTask(id, (t) => t.state === 'finished')
        assert.isTrue(sessions[0]?.ended)
      }),
    ),
)

it.effect(
  'a question ahead of a queued reminder starts the warm wait instead',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const prompt = firstPrompt(run, 1)
        const idle = yield* Deferred.make<void>()
        const { sessions } = yield* runWithFakes(
          (turn) =>
            turn === 1
              ? [
                  { type: 'idle', background: ['build'], after: '5 minutes' },
                  { type: 'wait', duration: '6 minutes' },
                  {
                    type: 'call',
                    name: 'ask',
                    args: { questions: [{ text: 'Which port?' }] },
                  },
                ]
              : [{ type: 'hang' }],
          {
            warmPeriod: 3000,
            adapter: (fake) => ({
              ...fake,
              start: (spec) =>
                Effect.map(prompt.adapter(fake).start(spec), (session) => ({
                  ...session,
                  events: Stream.tap(session.events, (event) =>
                    event.type === 'turn_end' && event.unprompted
                      ? Deferred.succeed(idle, undefined)
                      : Effect.void,
                  ),
                })),
            }),
          },
        )
        yield* prompt.accepted
        yield* TestClock.adjust('11 minutes')
        yield* awaiting(`question turn end ${run}:1`, Deferred.await(idle))
        yield* awaitRun(id, run, (r) => r.state === 'waiting')
        yield* TestClock.adjust(2999)
        assert.isFalse(sessions[0]?.ended)
        yield* TestClock.adjust(1)
        yield* awaitRun(id, run, (r) => r.state === 'paused')
        assert.lengthOf(sessions[0]?.messages ?? [], 1)
      }),
    ),
)

it.effect('the end before a queued reminder cannot fail its turn', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { project } = yield* applyProcess(plan)
      const { id } = yield* createTask(newTask(project))
      const run = yield* queuedRun(id)
      const prompt = firstPrompt(run, 1)
      const clock = yield* scriptClock
      const reminder = clock.timer(`reminder turn ${run}:1`, 1000)
      const { sessions } = yield* runWithFakes(
        (turn) =>
          turn === 1
            ? [
                { type: 'idle', background: ['build'], after: '5 minutes' },
                { type: 'notice', text: 'Usage recorded.' },
                { type: 'wait', duration: '6 minutes' },
                { type: 'notice', text: 'Build complete.' },
                { type: 'notice', text: 'Logs ready.' },
              ]
            : [{ type: 'wait', duration: reminder.duration }, submit],
        { adapter: prompt.adapter },
      ).pipe(clock.provide)
      yield* prompt.accepted
      yield* TestClock.adjust('10 minutes')
      assert.lengthOf(sessions[0]?.messages ?? [], 1)
      yield* TestClock.adjust('1 minute')
      yield* reminder.started
      yield* TestClock.adjust(reminder.duration)
      const task = yield* awaitRun(id, run, (r) => r.over)
      assert.strictEqual(task.state, 'finished')
      assert.lengthOf(sessions[0]?.messages ?? [], 2)
    }),
  ),
)

const delayNotice = (duration: Duration.Duration) =>
  Effect.map(inProcess, (form) => ({
    append: (batch: Batch) =>
      batch.events.some((e) => e.type === 'harness.notice')
        ? /* virtual timer: hold the reminder flush while work resumes */ Effect.delay(
            form.append(batch),
            duration,
          )
        : form.append(batch),
  }))

it.effect(
  'work resumed during the immediate reminder flush gets no reminder',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        const clock = yield* scriptClock
        const flush = clock.timer(`immediate notice flush ${id}`, 2000)
        const { sessions } = yield* runWithFakes(
          [
            { type: 'notice', text: 'Build logs ready.' },
            { type: 'idle', background: [], after: 100 },
            { type: 'say', text: 'Build finished.' },
            { type: 'wait', duration: '3 seconds' },
            submit,
          ],
          {
            injectMidTurn: true,
            overrides: yield* delayNotice(flush.duration),
          },
        ).pipe(clock.provide)
        yield* flush.started
        yield* TestClock.adjust(100)
        yield* TestClock.adjust(3000)
        yield* awaitTask(id, (t) => t.state === 'finished')
        assert.lengthOf(sessions[0]?.messages ?? [], 1)
      }),
    ),
)

it.effect(
  'work read during the idle deadline flush takes precedence over a reminder',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        const prompt = firstPrompt(yield* queuedRun(id), 1)
        const clock = yield* scriptClock
        const flush = clock.timer(`idle notice flush ${id}`, 2000)
        const { sessions } = yield* runWithFakes(
          (turn) =>
            turn === 1
              ? [
                  { type: 'idle', background: ['build'], after: '599 seconds' },
                  { type: 'notice', text: 'Build logs ready.' },
                  { type: 'wait', duration: 1200 },
                  { type: 'say', text: 'Build finished.' },
                  { type: 'wait', duration: '3 seconds' },
                  submit,
                ]
              : [],
          {
            injectMidTurn: true,
            adapter: prompt.adapter,
            overrides: yield* delayNotice(flush.duration),
          },
        ).pipe(clock.provide)
        yield* prompt.accepted
        yield* TestClock.adjust('10 minutes')
        yield* flush.started
        yield* TestClock.adjust(200)
        yield* TestClock.adjust(3000)
        yield* awaitTask(id, (t) => t.state === 'finished')
        assert.lengthOf(sessions[0]?.messages ?? [], 1)
      }),
    ),
)

it.effect(
  'a background submission keeps its turn alive past the old idle deadline',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const prompt = firstPrompt(run, 1)
        const clock = yield* scriptClock
        const cleanup = clock.timer(`result reply ${run}:1`, 120_000)
        const { sessions } = yield* runWithFakes(
          [
            { type: 'idle', background: ['build'], after: '9 minutes' },
            submit,
            { type: 'wait', duration: cleanup.duration },
            { type: 'say', text: 'Finished cleanup.' },
          ],
          { adapter: prompt.adapter },
        ).pipe(clock.provide)
        yield* prompt.accepted
        yield* TestClock.adjust('9 minutes')
        yield* awaitRun(id, run, (r) => r.result != null)
        yield* cleanup.started
        yield* TestClock.adjust(119_999)
        assert.isFalse(sessions[0]?.ended)
        yield* TestClock.adjust(1)
        yield* awaitTask(id, (t) => t.state === 'finished')
        assert.lengthOf(sessions[0]?.messages ?? [], 1)
        assert.deepStrictEqual(
          (yield* eventsOf(id)).find((e) => e.type === 'agent.message')
            ?.payload,
          { text: 'Finished cleanup.' },
        )
      }),
    ),
)

it.effect('counts ten idle minutes with background work before reminding', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { project } = yield* applyProcess(plan)
      const { id } = yield* createTask(newTask(project))
      const run = yield* queuedRun(id)
      const prompt = firstPrompt(run, 1)
      const { sessions } = yield* runWithFakes(
        (turn) =>
          turn === 1 ? [{ type: 'idle', background: ['build'] }] : [submit],
        { adapter: prompt.adapter },
      )
      yield* prompt.accepted
      yield* TestClock.adjust(599_999)
      assert.lengthOf(sessions[0]?.messages ?? [], 1)
      yield* TestClock.adjust(1)
      const task = yield* awaitTask(id, (t) => t.state === 'finished')
      assert.lengthOf(sessions[0]?.messages ?? [], 2)
      assert.isAtLeast(task.runs[run]?.activeMs ?? 0, 600000)
    }),
  ),
)

for (const backgroundList of [true, false]) {
  it.effect(
    `resumes without a reminder when backgroundList is ${backgroundList}`,
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(plan)
          const { id } = yield* createTask(newTask(project))
          const clock = yield* scriptClock
          const restart = clock.timer(`background restart ${id}`, 500)
          const { sessions } = yield* runWithFakes(
            [
              {
                type: 'idle',
                background: backgroundList ? ['build'] : [],
                after: restart.duration,
              },
              { type: 'say', text: 'Build finished.' },
              submit,
            ],
            { backgroundList },
          ).pipe(clock.provide)
          yield* restart.started
          yield* TestClock.adjust(restart.duration)
          yield* awaitTask(id, (t) => t.state === 'finished')
          assert.lengthOf(sessions[0]?.messages ?? [], 1)
          assert.isFalse(
            (yield* eventsOf(id)).some((e) => e.type === 'harness.notice'),
          )
        }),
      ),
  )
}

for (const delayed of [false, true]) {
  it.effect(
    `a resumed turn gets a fresh reminder with ${delayed ? 'a delayed' : 'an earlier'} answer heartbeat`,
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(plan)
          const { id } = yield* createTask(newTask(project))
          const form = yield* inProcess
          const run = yield* queuedRun(id)
          const clock = yield* scriptClock
          const restart = clock.timer(`question reply ${run}:1`, 4000)
          const release = yield* Deferred.make<void>()
          const { sessions, beats } = yield* runWithFakes(
            (turn) =>
              turn === 2
                ? [
                    {
                      type: 'call',
                      name: 'ask',
                      args: { questions: [{ text: 'Which port?' }] },
                    },
                    {
                      type: 'idle',
                      background: ['build'],
                      after: restart.duration,
                    },
                    { type: 'say', text: 'Build finished.' },
                  ]
                : [],
            {
              overrides: delayed
                ? {
                    heartbeat: (input) =>
                      Effect.andThen(
                        Deferred.await(release),
                        form.heartbeat(input),
                      ),
                  }
                : {},
            },
          ).pipe(clock.provide)
          yield* restart.started
          yield* awaitRun(id, run, (r) => r.state === 'waiting')
          yield* answerQuestion({
            task: id,
            question: 1,
            text: '8080.',
            writer: 'person',
            actor: alice,
          })
          if (delayed) {
            yield* TestClock.adjust('5 seconds')
            assert.lengthOf(sessions[0]?.messages ?? [], 2)
            const beat = beats[0]
            assert.isDefined(beat)
            yield* Deferred.succeed(release, undefined)
            yield* awaiting(`delayed heartbeat ${run}:1`, beat.settled)
          } else {
            yield* heartbeat(beats, run)
            yield* TestClock.adjust(3000)
          }
          assert.deepInclude(beats[0]?.steering[0], {
            kind: 'answers',
            lastQuestion: 1,
          })
          const task = yield* awaitTask(id, (t) => t.state === 'needs_decision')
          assert.strictEqual(task.reason, 'run_failed:no_result')
          assert.lengthOf(sessions[0]?.messages ?? [], 4)
          assert.include(sessions[0]?.messages[2], '8080.')
          assert.strictEqual(sessions[0]?.messages[3], sessions[0]?.messages[1])
        }),
      ),
  )
}

it.effect('a delayed answer cannot close a newer question', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { project } = yield* applyProcess(plan)
      const { id } = yield* createTask(newTask(project))
      const form = yield* inProcess
      const release = yield* Deferred.make<void>()
      const run = yield* queuedRun(id)
      const clock = yield* scriptClock
      const restart = clock.timer(`first question reply ${run}:1`, 2000)
      const newer = clock.timer(`second question reply ${run}:1`, 3000)
      const { sessions, beats } = yield* runWithFakes(
        [
          {
            type: 'call',
            name: 'ask',
            args: { questions: [{ text: 'Which port?' }] },
          },
          { type: 'idle', background: ['build'], after: restart.duration },
          {
            type: 'call',
            name: 'ask',
            args: { questions: [{ text: 'Which host?' }] },
          },
          { type: 'wait', duration: newer.duration },
          { type: 'idle', background: [], after: 1000 },
          submit,
        ],
        {
          overrides: {
            heartbeat: (input) =>
              Effect.andThen(Deferred.await(release), form.heartbeat(input)),
          },
        },
      ).pipe(clock.provide)
      yield* restart.started
      yield* awaitRun(id, run, (r) => r.state === 'waiting')
      yield* answerQuestion({
        task: id,
        question: 1,
        text: '8080.',
        writer: 'person',
        actor: alice,
      })
      yield* TestClock.adjust(restart.duration)
      yield* awaitTask(id, (t) => t.questions[2]?.state === 'open')
      yield* newer.started
      const beat = beats[0]
      assert.isDefined(beat)
      yield* Deferred.succeed(release, undefined)
      yield* awaiting(`first answer ${run}:1`, beat.settled)
      assert.deepInclude(beat.steering[0], { kind: 'answers', lastQuestion: 1 })
      yield* TestClock.adjust(newer.duration)
      yield* TestClock.adjust(1000)
      yield* awaitTask(id, (t) => t.state === 'finished')
      assert.lengthOf(sessions[0]?.messages ?? [], 1)
    }),
  ),
)

it.effect('a notice after asking does not hide silence inside the turn', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { project } = yield* applyProcess(plan)
      const { id } = yield* createTask(newTask(project))
      const run = yield* queuedRun(id)
      const form = yield* inProcess
      const notice = yield* Deferred.make<void>()
      const notices = yield* Queue.unbounded<unknown>()
      const sent: number[] = []
      const { sessions } = yield* runWithFakes(
        [
          {
            type: 'call',
            name: 'ask',
            args: { questions: [{ text: 'Which port?' }] },
          },
          { type: 'notice', text: 'Still working.' },
          { type: 'hang' },
        ],
        {
          adapter: (fake) => ({
            ...fake,
            start: (spec) =>
              Effect.map(fake.start(spec), (session) => ({
                ...session,
                events: Stream.tap(session.events, (e) =>
                  e.type === 'notice'
                    ? Deferred.succeed(notice, undefined)
                    : Effect.void,
                ),
              })),
          }),
          overrides: {
            append: (batch) =>
              Effect.gen(function* () {
                const payloads = batch.events
                  .filter((e) => e.type === 'harness.notice')
                  .map((e) => e.payload)
                if (
                  batch.run !== run ||
                  batch.attempt !== 1 ||
                  !payloads.length
                )
                  return yield* form.append(batch)
                sent.push(yield* Clock.currentTimeMillis)
                const reply = yield* form.append(batch)
                yield* Queue.offerAll(notices, payloads)
                return reply
              }),
          },
        },
      )
      yield* awaitRun(id, run, (r) => r.state === 'waiting')
      yield* awaiting(`notice ${run}:1`, Deferred.await(notice))
      yield* TestClock.adjust(500)
      assert.deepStrictEqual(
        yield* awaiting(`notice flush ${run}:1`, Queue.take(notices)),
        { text: 'Still working.' },
      )
      yield* TestClock.adjust(299_499)
      assert.deepStrictEqual(sent, [500])
      yield* TestClock.adjust(1)
      assert.deepStrictEqual(sent, [500, 300_000])
      assert.deepStrictEqual(
        yield* awaiting(`silence warning ${run}:1`, Queue.take(notices)),
        {
          text: 'The agent is working but the harness has sent nothing for 5 min.',
        },
      )
      yield* TestClock.adjust(1_499_999)
      assert.isFalse(sessions[0]?.ended)
      yield* TestClock.adjust(1)
      const task = yield* awaitRun(id, run, (r) => r.over)
      assert.strictEqual(task.reason, 'run_failed:harness_silent')
    }),
  ),
)

it.effect('an open question takes precedence over a reminder', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { project } = yield* applyProcess(plan)
      const { id } = yield* createTask(newTask(project))
      const clock = yield* scriptClock
      const restart = clock.timer(`question reply ${id}`, 500)
      const { sessions } = yield* runWithFakes([
        {
          type: 'call',
          name: 'ask',
          args: { questions: [{ text: 'Which port?' }] },
        },
        { type: 'idle', background: [], after: restart.duration },
        submit,
      ]).pipe(clock.provide)
      yield* restart.started
      yield* TestClock.adjust(restart.duration)
      yield* awaitTask(id, (t) => t.state === 'finished')
      assert.lengthOf(sessions[0]?.messages ?? [], 1)
    }),
  ),
)

it.effect(
  'setup, start and the harness get only their own variables and mask the whole attempt',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyFiles({
          ...withProcess(yield* fixtureFiles, plan),
          'agents/planner.md': `---
harness: { type: claude-code, auth: AUTH }
environment: docker-node
secrets: [ACCESS]
---
Plan.`,
          'environments/docker-node.yaml': `sandbox: docker
env: { PATH: /tools, HOME: /ignored, TMPDIR: /ignored, ACCESS: public }
secrets: [INSTALL]
setup: [prepare, install]
start: [fetch, checkout]`,
        })
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const form = yield* inProcess
        const clock = yield* scriptClock
        const checkout = clock.timer(`checkout ${run}:1`, 3000)
        const ended = yield* Deferred.make<void>()
        const transcripts = memoryTranscripts()
        let raw: Buffer | undefined
        const { sandboxes, sessions, beats } = yield* runWithFakes(
          [{ type: 'say', text: 'setup-value agent-value auth-value' }, submit],
          {
            transcripts,
            adapter: (fake) => ({
              ...fake,
              start: (spec) =>
                Effect.map(fake.start(spec), (session) => ({
                  ...session,
                  raw: Stream.flatMap(session.raw, (bytes) =>
                    Stream.fromIterable(
                      Array.from(bytes, (b) => Uint8Array.of(b)),
                    ),
                  ),
                })),
            }),
            overrides: {
              end: (input) => {
                raw = transcripts.read(input)
                return Effect.tap(form.end(input), () =>
                  Deferred.succeed(ended, undefined),
                )
              },
            },
            secrets: [
              ['INSTALL', 'setup-value'],
              ['ACCESS', 'agent-value'],
              ['AUTH', 'auth-value'],
            ],
            answer: (command) =>
              command === 'install'
                ? { stdout: ['setup-', 'value'] }
                : command === 'checkout'
                  ? {
                      takes: checkout.duration,
                      stderr: [new Uint8Array([255, 0])],
                    }
                  : {},
          },
        ).pipe(clock.provide)
        yield* checkout.started
        yield* heartbeat(beats, run)
        yield* heartbeat(beats, run)
        yield* TestClock.adjust(999)
        assert.isEmpty(sessions)
        yield* TestClock.adjust(1)
        yield* awaiting(`end reply ${run}:1`, Deferred.await(ended))
        assert.isDefined(raw)
        const text = gunzipSync(raw).toString()
        assert.include(text, '*** *** ***')
        assert.include(text, 'turn_end')
        assert.notInclude(text, '-value')
        const task = yield* foldTask(yield* Database, id)
        assert.strictEqual(task.state, 'finished')
        const root = `/fake/${run}-1`
        const key = sessions[0]?.env.NIGEL_IDEMPOTENCY_KEY
        assert.isDefined(key)
        const base = {
          PATH: '/tools',
          LANG: 'C',
          TERM: 'dumb',
          HOME: `${root}/home`,
          TMPDIR: `${root}/temp`,
          ACCESS: 'public',
          NIGEL_PROJECT: project,
          NIGEL_TASK_ID: id,
          NIGEL_RUN_ID: run,
          NIGEL_STAGE: 'plan',
          NIGEL_ATTEMPT: '1',
          NIGEL_IDEMPOTENCY_KEY: key,
        }
        assert.deepStrictEqual(
          sandboxes[0]?.commands,
          ['prepare', 'install', 'fetch', 'checkout'].map((command, i) => ({
            command: ['/bin/sh', '-c', command],
            env:
              i < 2
                ? { ...base, INSTALL: 'setup-value' }
                : {
                    ...base,
                    NIGEL_FILES: `${root}/workspace/.nigel-files-0`,
                    NIGEL_FILE_CATALOGUE: `${root}/temp/file-catalogue.json`,
                  },
            cwd: `${root}/workspace`,
            input: [],
          })),
        )
        assert.deepStrictEqual(sessions[0]?.env, {
          ...base,
          NIGEL_FILES: `${root}/workspace/.nigel-files-0`,
          NIGEL_FILE_CATALOGUE: `${root}/temp/file-catalogue.json`,
          ACCESS: 'agent-value',
          AUTH: 'auth-value',
        })
        assert.isAtLeast(beats.length, 2)
        assert.strictEqual(beats[1]?.attempts[0]?.activeMs, 0)
        assert.isBelow(task.runs[run]?.activeMs ?? Infinity, 3000)
        const events = yield* eventsOf(id)
        assert.notMatch(JSON.stringify(events), /(?:setup|agent|auth)-value/)
        assert.deepStrictEqual(
          events.filter((e) => e.type === 'setup.output').map((e) => e.payload),
          [
            { command: 'install', phase: 'setup', stream: 'out', text: '***' },
            {
              command: 'checkout',
              phase: 'start',
              stream: 'error',
              text: '��',
            },
          ],
        )
        assert.deepStrictEqual(
          events.find((e) => e.type === 'agent.message')?.payload,
          { text: '*** *** ***' },
        )
      }),
    ),
)

for (const end of [
  { kind: 'exited', code: 17 },
  { kind: 'signaled', signal: 'SIGTERM' },
  { kind: 'not_started', detail: 'No shell' },
] as const) {
  it.effect(
    `a failed command stops preparation before the session: ${end.kind}`,
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(plan)
          const { id } = yield* createTask(newTask(project))
          const run = yield* queuedRun(id)
          const { sessions, sandboxes } = yield* runWithFakes([], {
            answer: () => ({ end, stderr: 'failure' }),
          })
          const task = yield* awaitTask(id, (t) => t.state === 'needs_decision')
          assert.strictEqual(task.runs[run]?.state, 'failed')
          const events = yield* eventsOf(id)
          assert.deepInclude(
            events.find((e) => e.type === 'run.ended')?.payload,
            { reason: 'setup_failed', active_ms: 0 },
          )
          assert.deepInclude(
            events.find((e) => e.type === 'setup.output')?.payload,
            { text: 'failure' },
          )
          assert.lengthOf(sandboxes[0]?.commands ?? [], 1)
          assert.isEmpty(sessions)
        }),
      ),
  )
}

it.effect(
  'sends only the first events of the attempt and one final count',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const { messages } = defaults.runs
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            Object.assign(defaults.runs, { messages })
          }),
        )
        Object.assign(defaults.runs, { messages: 3 })
        const { batches } = yield* runWithFakes([
          { type: 'tool_call', id: 'a', kind: 'read', title: 'first' },
          { type: 'say', text: 'x'.repeat(65537) },
          { type: 'tool_call', id: 'b', kind: 'edit', title: 'second' },
          { type: 'notice', text: 'still here' },
          submit,
        ])
        const task = yield* awaitTask(id, (t) => t.state === 'finished')
        assert.strictEqual(task.runs[run]?.state, 'succeeded')
        assert.deepStrictEqual(
          batches.flatMap((b) => b.events.map((e) => e.type)),
          [
            'run.tools',
            'tool.call',
            'tool.call',
            'agent.message',
            'harness.notice',
            'harness.notice',
          ],
        )
        assert.deepStrictEqual(
          (yield* eventsOf(id))
            .filter((e) => e.type === 'harness.notice')
            .map((e) => e.payload),
          [
            { text: 'still here' },
            {
              text: 'Left out 3 agent messages and tool calls above the limit of the attempt.',
            },
          ],
        )
      }),
    ),
)

it.effect(
  'a start command still running after thirty minutes ends the attempt',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const clock = yield* scriptClock
        const fetch = clock.timer(`start command ${run}:1`, 31 * 60_000)
        const { sessions, sandboxes } = yield* runWithFakes([], {
          answer: (command) =>
            command === 'git fetch origin' ? { takes: fetch.duration } : {},
        }).pipe(clock.provide)
        yield* fetch.started
        yield* TestClock.adjust(1_799_999)
        assert.isFalse(sandboxes[0]?.ended)
        yield* TestClock.adjust(1)
        const task = yield* awaitTask(id, (t) => t.state === 'needs_decision')
        assert.strictEqual(task.runs[run]?.state, 'failed')
        assert.deepInclude(
          (yield* eventsOf(id)).find((e) => e.type === 'run.ended')?.payload,
          { reason: 'setup_timeout', active_ms: 0 },
        )
        assert.isTrue(sandboxes[0]?.ended)
        assert.lengthOf(sandboxes[0]?.commands ?? [], 3)
        assert.isEmpty(sessions)
      }),
    ),
)

it.effect(
  'a refused tool call fails toward the adapter and frees the place before another heartbeat',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const prompt = firstPrompt(run, 1)
        const { sessions, sandboxes } = yield* runWithFakes(
          [{ type: 'wait', duration: 1500 }, submit],
          {
            adapter: prompt.adapter,
            places: 1,
            overrides: { heartbeat: () => Effect.never },
          },
        )
        yield* prompt.accepted
        assert.strictEqual(yield* Clock.currentTimeMillis, 0, 'prompt accepted')
        yield* cancelTask({ task: id, writer: 'person', actor: alice })
        yield* TestClock.adjust(1499)
        assert.isFalse(sessions[0]?.ended)
        yield* TestClock.adjust(1)
        yield* awaitRun(id, run, (r) => r.over)
        assert.deepInclude(sessions[0]?.refusal, {
          _tag: 'AttemptRefusedError',
          why: 'ended',
        })
        assert.isTrue(sessions[0]?.ended)
        assert.isTrue(sandboxes[0]?.ended)
        assert.deepInclude((yield* eventsOf(id)).at(-1)?.payload, {
          way: 'confirmed',
        })
      }),
    ),
)

it.effect(
  'masks the session credential in permission decisions and sub-agent names',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        yield* runWithFakes([
          {
            type: 'permission',
            id: 'p',
            kind: 'read',
            subject: 'read auth-value',
            title: 'check auth-value',
            allow: [
              {
                type: 'tool_call',
                id: 'a',
                kind: 'read',
                title: 'file',
                subAgent: 'helper auth-value',
              },
            ],
            deny: [],
          },
          submit,
        ])
        yield* awaitTask(id, (t) => t.state === 'finished')
        const events = yield* eventsOf(id)
        assert.deepInclude(
          events.find((e) => e.type === 'permission.decided')?.payload,
          {
            subject: 'read ***',
            title: 'check ***',
            decision: 'allow',
          },
        )
        assert.deepInclude(
          events.find((e) => e.type === 'tool.call')?.payload,
          { sub_agent: 'helper ***' },
        )
        assert.notInclude(JSON.stringify(events), 'auth-value')
      }),
    ),
)

it.effect(
  'answers from the first matching permission rule and records why',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const files = yield* fixtureFiles
        const { project } = yield* applyFiles({
          ...withProcess(files, plan),
          'agents/planner.md': (files['agents/planner.md'] ?? '').replace(
            'permissions:',
            `permissions:
  - { kind: read, match: '*', decision: deny }
  - { kind: '*', match: 'a.[x]+**b*c', decision: allow }
  - { kind: edit, match: 'a*', decision: ask }
  - { kind: execute, match: 'x?', decision: deny }
  - { kind: edit, match: 'report.json', decision: deny }
  - { kind: edit, match: 'report.json', workspace: true, decision: allow }
  - { kind: edit, match: '*', decision: deny }`,
          ),
        })
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const cases = [
          ['read', 'a.[x]+bc', 'deny', 1],
          ['edit', 'a.[x]+\nbbc', 'allow', 2],
          ['edit', 'a.[x]+bc', 'allow', 2],
          ['edit', 'aZxbc', 'deny', 3],
          ['execute', 'x?', 'deny', 4],
          ['execute', 'xx?', 'allow', undefined],
          ['execute', 'x?\n', 'allow', undefined],
          ['edit', 'report.json', 'deny', 5],
          ['edit', `/fake/${run}-1/workspace/report.json`, 'allow', 6],
          ['edit', `/fake/${run}-2/workspace/report.json`, 'deny', 7],
        ] as const
        const { sessions } = yield* runWithFakes([
          ...cases.map(([kind, subject], i) => ({
            type: 'permission' as const,
            id: String(i),
            kind,
            subject,
            title: 'Check',
            allow: [{ type: 'say' as const, text: 'allow' }],
            deny: [{ type: 'say' as const, text: 'deny' }],
          })),
          submit,
        ])
        const task = yield* awaitTask(id, (t) => t.state === 'finished')
        assert.strictEqual(task.runs[run]?.state, 'succeeded')
        assert.isTrue(sessions[0]?.ended)
        const thread = yield* readThread(yield* Database, id)
        assert.deepStrictEqual(
          thread
            .filter((e) => e.type === 'permission.decided')
            .map(({ actor, trust, payload }) => ({ actor, trust, payload })),
          cases.map(
            ([kind, subject, decision, rule]) =>
              ({
                actor: { kind: 'runner', id: 'runner-1' },
                trust: 'agent',
                payload: {
                  kind,
                  subject,
                  title: 'Check',
                  decision,
                  ...(rule !== undefined && { rule }),
                },
              }) as const,
          ),
        )
        assert.deepStrictEqual(
          thread
            .filter((e) => e.type === 'agent.message')
            .map((e) => e.payload),
          cases.map((c) => ({ text: c[2] })),
        )
        assert.isFalse(thread.some((e) => e.type === 'harness.notice'))
      }),
    ),
)

it.effect(
  'a missing auth secret fails before sandbox creation without a retry',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const transcripts = memoryTranscripts()
        const { sandboxes } = yield* runWithFakes([], {
          transcripts,
          secrets: [['GITHUB_TOKEN', 'setup-value']],
        })
        const task = yield* awaitTask(id, (t) => t.state === 'needs_decision')
        assert.deepInclude(task.runs[run], { state: 'failed', attempt: 1 })
        const events = yield* eventsOf(id)
        assert.deepInclude(
          events.find((e) => e.type === 'run.ended')?.payload,
          { reason: 'secret_missing', active_ms: 0 },
        )
        assert.deepStrictEqual(
          events.find((e) => e.type === 'harness.notice')?.payload,
          { text: 'Missing secret: ANTHROPIC_API_KEY' },
        )
        assert.isEmpty(sandboxes)
        assert.isEmpty(yield* transcripts.list())
      }),
    ),
)

it.effect('a full disk costs the transcript and leaves a single notice', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { project } = yield* applyProcess(plan)
      const { id } = yield* createTask(newTask(project))
      const run = yield* queuedRun(id)
      const store = memoryTranscripts()
      const { sessions } = yield* runWithFakes([submit], {
        transcripts: {
          ...store,
          put: (attempt, bytes) =>
            Effect.andThen(
              store.put(attempt, bytes),
              Effect.fail(new TranscriptError({ cause: 'full' })),
            ),
        },
      })
      const task = yield* awaitTask(id, (t) => t.state === 'finished')
      assert.strictEqual(task.runs[run]?.state, 'succeeded')
      assert.isTrue(sessions[0]?.ended)
      assert.isEmpty(yield* store.list())
      assert.deepStrictEqual(
        (yield* eventsOf(id))
          .filter((e) => e.type === 'harness.notice')
          .map((e) => e.payload),
        [{ text: 'Could not store the raw transcript of this attempt.' }],
      )
    }),
  ),
)

it.effect(
  'a lost end reply keeps the first outcome and confirms without charging the retry delay',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const form = yield* losing(yield* inProcess, [
          { call: 'end', when: 'after' },
        ])
        const prompt = firstPrompt(run, 1)
        const lost = yield* Deferred.make<void>()
        const confirmed = yield* Deferred.make<void>()
        let reports = 0
        const confirmations: AttemptOver[] = []
        const { sessions, sandboxes } = yield* runWithFakes(
          [{ type: 'wait', duration: 1200 }, submit],
          {
            places: 1,
            adapter: prompt.adapter,
            overrides: {
              ...form,
              end: (input) =>
                Effect.suspend(() => {
                  reports++
                  return form
                    .end(input)
                    .pipe(
                      Effect.tapErrorTag('NoAnswerError', () =>
                        Deferred.succeed(lost, undefined),
                      ),
                    )
                }),
              confirm: (input) =>
                Effect.tap(form.confirm(input), (reply) =>
                  Effect.sync(() => {
                    assert.isFalse(reply.held)
                    confirmations.push(input)
                    Deferred.doneUnsafe(confirmed, Effect.void)
                  }),
                ),
            },
          },
        )
        yield* prompt.accepted
        yield* TestClock.adjust(1200)
        yield* awaiting(`lost end reply ${run}:1`, Deferred.await(lost))
        const task = yield* foldTask(yield* Database, id)
        assert.strictEqual(task.state, 'finished')
        assert.strictEqual(task.runs[run]?.state, 'succeeded')
        assert.strictEqual(task.activeMs, 1200)
        yield* TestClock.adjust(999)
        assert.strictEqual(reports, 1)
        assert.isEmpty(confirmations)
        yield* TestClock.adjust(1)
        assert.strictEqual(reports, 2)
        yield* awaiting(`end confirmation ${run}:1`, Deferred.await(confirmed))
        assert.deepStrictEqual(confirmations, [
          { run, attempt: 1, activeMs: task.activeMs },
        ])
        assert.isTrue(sessions[0]?.ended)
        assert.isTrue(sandboxes[0]?.ended)
        assert.lengthOf(
          (yield* eventsOf(id)).filter((e) => e.type === 'run.ended'),
          1,
        )
      }),
    ),
)

it.effect(
  'after a lease expires a late heartbeat closes the attempt and logs abandoned cleanup without a notice',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const timing = currentTiming.getStore()
        const phase = (step: Step) => {
          if (timing)
            timing.checkpoint = { step, stage: null, run: null, attempt: null }
        }
        phase('lateHeartbeat.startup')
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const form = yield* inProcess
        const online = yield* Deferred.make<void>()
        const prompt = firstPrompt(run, 1)
        const clock = yield* scriptClock
        const cleanup = clock.timer(`session cleanup ${run}:1`, 16_000)
        const release = yield* Deferred.make<void>()
        const confirmed = yield* Deferred.make<void>()
        const replies: boolean[] = []
        const logs: unknown[] = []
        const { sessions, sandboxes, beats } = yield* runWithFakes(
          [{ type: 'hang' }],
          {
            places: 1,
            adapter: prompt.adapter,
            overrides: {
              claim: (input) =>
                replies.length ? Effect.undefined : form.claim(input),
              heartbeat: (input) =>
                Effect.andThen(Deferred.await(online), form.heartbeat(input)),
              confirm: (input) =>
                Effect.tap(form.confirm(input), (reply) =>
                  Effect.sync(() => {
                    replies.push(reply.held)
                    Deferred.doneUnsafe(confirmed, Effect.void)
                  }),
                ),
            },
            cleanup: Effect.raceFirst(
              Deferred.await(release),
              /* virtual timer: outlast the session cleanup deadline */ Effect.sleep(
                cleanup.duration,
              ),
            ),
          },
        ).pipe(
          clock.provide,
          Effect.provide(
            Logger.layer([
              Logger.make(({ message }) => {
                logs.push(message)
              }),
            ]),
          ),
        )
        // Why: a failed assertion can leave the detached close waiting for the last tick.
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
        yield* prompt.accepted
        phase('lateHeartbeat.expiry')
        yield* passing('55 seconds')
        assert.isFalse(
          (yield* eventsOf(id)).some((e) => e.type === 'run.lease_expired'),
        )
        yield* passing('5 seconds')
        const expired = yield* eventsOf(id)
        assert.strictEqual(expired.at(-1)?.type, 'run.lease_expired')
        assert.isFalse(sessions[0]?.ended)
        phase('lateHeartbeat.heartbeat')
        const beat = beats[0]
        assert.isDefined(beat)
        assert.deepInclude(beat.attempts[0], { run, attempt: 1 })
        yield* Deferred.succeed(online, undefined)
        yield* awaiting(`late heartbeat ${run}:1`, beat.settled)
        phase('lateHeartbeat.cleanup')
        yield* cleanup.started
        yield* TestClock.adjust(14_999)
        assert.isFalse(sandboxes[0]?.ended)
        assert.isEmpty(replies)
        yield* TestClock.adjust(1)
        phase('lateHeartbeat.confirm')
        yield* awaiting(
          `cleanup confirmation ${run}:1`,
          Deferred.await(confirmed),
        )
        phase('lateHeartbeat.confirmationReplies')
        assert.deepStrictEqual(replies, [false])
        phase('lateHeartbeat.sessionStillOpen')
        assert.isFalse(sessions[0]?.ended)
        phase('lateHeartbeat.sandboxClosed')
        assert.isTrue(sandboxes[0]?.ended)
        phase('lateHeartbeat.eventsUnchanged')
        assert.deepStrictEqual(yield* eventsOf(id), expired)
        phase('lateHeartbeat.timeoutLog')
        assert.deepInclude(logs, [
          'Attempt cleanup timed out',
          { run, attempt: 1, resource: 'session' },
        ])
        phase('lateHeartbeat.sessionClosed')
        yield* TestClock.adjust(1000)
        assert.isTrue(sessions[0]?.ended)
        clearCheckpoint()
      }),
    ),
)

it.effect(
  'a refused batch after a move ends the waiting run without interrupting and releases the next stage',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const clock = yield* scriptClock
        const obsolete = clock.timer(`question reply ${run}:1`, 1500)
        const { sessions, sandboxes } = yield* runWithFakes(
          [
            {
              type: 'call',
              name: 'ask',
              args: { questions: [{ text: 'Which port?' }] },
            },
            { type: 'wait', duration: obsolete.duration },
            { type: 'say', text: 'obsolete' },
            { type: 'hang' },
          ],
          { places: 1, overrides: { heartbeat: () => Effect.never } },
        ).pipe(clock.provide)
        yield* obsolete.started
        yield* awaitRun(id, run, (r) => r.state === 'waiting')
        yield* moveTask({
          task: id,
          stage: 'implement',
          writer: 'person',
          actor: alice,
        })
        yield* TestClock.adjust(obsolete.duration)
        yield* TestClock.adjust(defaults.runner.batchMs)
        yield* awaitRun(id, run, (r) => r.over)
        const next = yield* queuedRun(id)
        yield* TestClock.adjust(defaults.runner.claimMs)
        const task = yield* awaitRun(
          id,
          next,
          (r) => r.stage === 'implement' && r.holder === 'runner-1',
        )
        assert.deepInclude(task.runs[run], { over: true, holder: null })
        assert.isAtLeast(task.runs[run]?.activeMs ?? 0, 1500)
        assert.isTrue(sessions[0]?.ended)
        assert.strictEqual(sessions[0]?.interrupts, 0)
        assert.isTrue(sandboxes[0]?.ended)
        const events = yield* eventsOf(id)
        const over = events.findIndex((e) => e.type === 'run.over')
        assert.deepInclude(events[over]?.payload, { way: 'confirmed' })
        assert.isAbove(
          events.findLastIndex((e) => e.type === 'run.queued'),
          over,
        )
        assert.isFalse(
          events.some(
            (e) => e.type === 'agent.message' || e.type === 'harness.notice',
          ),
        )
      }),
    ),
)

it.effect(
  'a heartbeat ends a cancelled hanging attempt and frees its place',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const transcripts = memoryTranscripts()
        const form = yield* inProcess
        const confirming = yield* Deferred.make<void>()
        const removed = yield* Deferred.make<void>()
        const deleted = yield* Deferred.make<void>()
        const { sessions, sandboxes, beats, full } = yield* runWithFakes(
          [submit, { type: 'hang' }],
          {
            places: 1,
            transcripts: {
              ...transcripts,
              delete: (input) =>
                Effect.tap(transcripts.delete(input), () =>
                  input.run === run && input.attempt === 1
                    ? Deferred.succeed(deleted, undefined)
                    : Effect.void,
                ),
            },
            overrides: {
              confirm: (input) => {
                if (input.run !== run || input.attempt !== 1)
                  return form.confirm(input)
                Deferred.doneUnsafe(confirming, Effect.void)
                return Effect.andThen(
                  Deferred.await(removed),
                  form.confirm(input),
                )
              },
            },
          },
        )
        yield* awaitRun(id, run, (r) => r.result != null)
        const next = yield* createTask(newTask(project))
        const waiting = yield* queuedRun(next.id)
        yield* cancelTask({ task: id, writer: 'person', actor: alice })
        yield* heartbeat(beats, run)
        yield* awaiting(
          `confirmation request ${run}:1`,
          Deferred.await(confirming),
        )
        assert.isTrue(full())
        assert.isDefined(transcripts.read({ run, attempt: 1 }))
        const created = (yield* readThread(yield* Database, id)).find(
          (e) => e.type === 'task.created',
        )
        assert.isDefined(created)
        yield* removePayload(id, created.cursor, 'private', alice)
        yield* Deferred.succeed(removed, undefined)
        const task = yield* awaitRun(id, run, (r) => r.over)
        assert.strictEqual(task.state, 'cancelled')
        assert.deepInclude(task.runs[run], {
          state: 'cancelled',
          holder: null,
          result: null,
        })
        assert.deepInclude(
          (yield* eventsOf(id)).find((e) => e.type === 'run.over')?.payload,
          { way: 'confirmed' },
        )
        assert.isTrue(sessions[0]?.ended)
        assert.isTrue(sandboxes[0]?.ended)
        yield* awaiting(`transcript deletion ${run}:1`, Deferred.await(deleted))
        yield* TestClock.adjust(defaults.runner.claimMs)
        yield* awaitRun(next.id, waiting, (r) => r.result != null)
        assert.isUndefined(transcripts.read({ run, attempt: 1 }))
      }),
    ),
)

const action = `process:
  start: check
  stages:
    check:
      run: npm test
      environment: docker-node
      secrets: [ACCESS]
      env: { NIGEL_RESULT_FILE: ignored }
`

it.effect('an action needs its secret before opening a sandbox', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { project } = yield* applyProcess(action)
      const { id } = yield* createTask(newTask(project))
      const run = yield* queuedRun(id)
      const { sandboxes } = yield* runWithFakes([], { adapter: null })
      const task = yield* awaitRun(id, run, (r) => r.over)
      assert.strictEqual(task.runs[run]?.reason, 'secret_missing')
      assert.deepStrictEqual(
        (yield* eventsOf(id)).find((e) => e.type === 'harness.notice')?.payload,
        { text: 'Missing secret: ACCESS' },
      )
      assert.isEmpty(sandboxes)
    }),
  ),
)

it.effect(
  'an action streams masked output without an adapter and reads its own file after exit',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyFiles({
          ...withProcess(yield* fixtureFiles, action),
          'environments/docker-node.yaml': `sandbox: docker
secrets: [INSTALL]
setup: [prepare]
start: [fetch]`,
        })
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const form = yield* inProcess
        const reader = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>()
        const streamed = yield* Deferred.make<void>()
        const { sandboxes, beats } = yield* runWithFakes([], {
          adapter: null,
          overrides: {
            append: (batch) =>
              Effect.tap(form.append(batch), () =>
                batch.run === run &&
                batch.attempt === 1 &&
                batch.events.some((e) => e.type === 'action.output')
                  ? Deferred.succeed(streamed, undefined)
                  : Effect.void,
              ),
          },
          provider: (fake) => ({
            ...fake,
            create: (spec) =>
              Effect.map(fake.create(spec), (sandbox) => ({
                ...sandbox,
                spawn: (...args) =>
                  Effect.map(sandbox.spawn(...args), (process) => {
                    if (args[0][2] !== 'npm test') return process
                    // Why: the reader enqueues the last masked block after EOF.
                    return {
                      ...process,
                      stderr: Stream.unwrap(
                        Effect.map(Effect.fiber, (fiber) => {
                          Deferred.doneUnsafe(reader, Effect.succeed(fiber))
                          return process.stderr
                        }),
                      ),
                    }
                  }),
              })),
          }),
          secrets: [
            ['INSTALL', 'setup-value'],
            ['ACCESS', 'action-value'],
          ],
          answer: (command) =>
            command === 'npm test'
              ? {
                  takes: 4000,
                  stderr: ['action-', 'value\n'],
                  result: { ok: false, exit_code: 7, note: 'action-value' },
                }
              : { stdout: [command] },
        })
        yield* awaiting(
          `stderr drain ${run}:1`,
          Effect.flatMap(Deferred.await(reader), Fiber.join),
        )
        const box = sandboxes[0]
        assert.isDefined(box)
        const [setup, start, check] = box.commands
        const root = `/fake/${run}-1`
        const path = check?.env.NIGEL_RESULT_FILE
        assert.isDefined(path)
        assert.isTrue(path.startsWith(`${root}/temp/`))
        assert.strictEqual(box.files.get(path)?.length, 0)
        assert.strictEqual(setup?.env.INSTALL, 'setup-value')
        assert.isUndefined(setup?.env.ACCESS)
        assert.isUndefined(start?.env.INSTALL)
        assert.isUndefined(start?.env.ACCESS)
        assert.deepStrictEqual(check, {
          command: ['/bin/sh', '-c', 'npm test'],
          cwd: `${root}/workspace`,
          input: [],
          env: {
            ...start?.env,
            ACCESS: 'action-value',
            NIGEL_RESULT_FILE: path,
          },
        })
        const beat = yield* heartbeat(beats, run)
        assert.strictEqual(beat.attempts[0]?.activeMs, 1000)
        yield* awaiting(`action output ${run}:1`, Deferred.await(streamed))
        yield* TestClock.adjust(2999)
        assert.strictEqual(box.files.get(path)?.length, 0)
        assert.isFalse(box.ended)
        assert.deepStrictEqual(
          (yield* eventsOf(id))
            .filter((e) => e.type.endsWith('.output'))
            .map((e) => e.payload),
          [
            {
              command: 'prepare',
              phase: 'setup',
              stream: 'out',
              text: 'prepare',
            },
            { command: 'fetch', phase: 'start', stream: 'out', text: 'fetch' },
            { command: 'npm test', stream: 'error', text: '***\n' },
          ],
        )
        yield* TestClock.adjust(1)
        const task = yield* awaitTask(id, (t) => t.state === 'finished')
        assert.deepStrictEqual(task.runs[run]?.result, {
          ok: true,
          exit_code: 0,
          note: '***',
        })
        assert.isTrue(box.ended)
      }),
    ),
)

it.effect(
  'a failed check ends the round and the next implementation passes',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(`process:
  start: build
  stages:
    build:
      loop:
        stages:
          implement:
            agent: planner
            prompt: Implement the plan.
          check:
            needs: implement
            run: npm test
            environment: docker-node
`)
        const { id } = yield* createTask(newTask(project))
        const first = yield* queuedRun(id)
        let checks = 0
        const { sessions } = yield* runWithFakes([submit], {
          answer: (command) =>
            command === 'npm test'
              ? {
                  end: { kind: 'exited', code: ++checks === 1 ? 1 : 0 },
                  stdout: ['{"ok":true,"ignored":1}'],
                }
              : {},
        })
        const advanceStage = Effect.fnUntraced(function* (run: string) {
          yield* awaitRun(id, run, (r) => r.over)
          const next = yield* queuedRun(id)
          yield* TestClock.adjust(defaults.runner.claimMs)
          return next
        })
        const check = yield* advanceStage(first)
        const second = yield* advanceStage(check)
        yield* advanceStage(second)
        const task = yield* awaitTask(id, (t) => t.state === 'finished')
        assert.lengthOf(sessions, 2)
        assert.deepStrictEqual(
          Object.values(task.runs).map((r) => [r.stage, r.state, r.result]),
          [
            ['implement', 'succeeded', {}],
            ['check', 'succeeded', { ok: false, exit_code: 1 }],
            ['implement', 'succeeded', {}],
            ['check', 'succeeded', { ok: true, exit_code: 0 }],
          ],
        )
      }),
    ),
)

it.effect(
  'renews both places together, takes the queued run when one frees and reports nothing on scope close',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const db = yield* Database
        const create = Effect.gen(function* () {
          yield* TestClock.adjust(1)
          const { id } = yield* createTask(newTask(project))
          return { id, run: yield* queuedRun(id) }
        })
        const a = yield* create
        const b = yield* create
        const c = yield* create
        const records = yield* Effect.scoped(
          Effect.gen(function* () {
            const firstPromptA = firstPrompt(a.run, 1)
            const firstPromptB = firstPrompt(b.run, 1)
            const firstPromptC = firstPrompt(c.run, 1)
            const clock = yield* scriptClock
            const cleanupA = clock.timer(`result reply ${a.run}:1`, 3000)
            const cleanupB = clock.timer(`result reply ${b.run}:1`, 3000)
            const fakes = yield* runWithFakes(
              (_, __, session) => [
                { type: 'wait', duration: 2000 },
                submit,
                {
                  type: 'wait',
                  duration:
                    session.env.NIGEL_RUN_ID === a.run
                      ? cleanupA.duration
                      : cleanupB.duration,
                },
              ],
              {
                places: 2,
                adapter: (fake) =>
                  firstPromptA.adapter(
                    firstPromptB.adapter(firstPromptC.adapter(fake)),
                  ),
              },
            ).pipe(clock.provide)
            yield* firstPromptA.accepted
            assert.isFalse(fakes.full())
            yield* heartbeat(fakes.beats, a.run)
            yield* firstPromptB.accepted
            assert.isTrue(fakes.full())
            const first = yield* heartbeat(fakes.beats, a.run)
            yield* cleanupA.started
            yield* TestClock.adjust(999)
            assert.strictEqual(fakes.beats.at(-1), first)
            yield* TestClock.adjust(1)
            const second = fakes.beats.at(-1)
            assert.isDefined(second)
            assert.strictEqual(second.at - first.at, 1000)
            assert.deepStrictEqual(
              first.attempts.map((x) => [x.run, x.attempt]),
              [
                [a.run, 1],
                [b.run, 1],
              ],
            )
            assert.deepStrictEqual(
              second.attempts,
              first.attempts.map((x) => ({
                ...x,
                activeMs: x.activeMs + 1000,
              })),
            )
            yield* cleanupB.started
            yield* awaitRun(b.id, b.run, (r) => r.result != null)
            assert.strictEqual(
              (yield* foldTask(db, c.id)).runs[c.run]?.state,
              'queued',
            )
            yield* TestClock.adjust(2000)
            yield* awaitTask(a.id, (t) => t.state === 'finished')
            yield* TestClock.adjust(defaults.runner.claimMs)
            yield* firstPromptC.accepted
            yield* awaitTask(b.id, (t) => t.state === 'finished')
            yield* TestClock.adjust(2000)
            yield* awaitRun(c.id, c.run, (r) => r.result != null)
            return fakes
          }),
        )
        assert.strictEqual(
          (yield* foldTask(db, c.id)).runs[c.run]?.state,
          'running',
        )
        assert.deepStrictEqual(
          records.sessions.map((s) => s.ended),
          [true, true, true],
        )
        assert.deepStrictEqual(
          records.sandboxes.map((s) => s.ended),
          [true, true, true],
        )
      }),
    ),
)

it.effect(
  'sends a full batch immediately and the next message within half a second of a quiet turn',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const form = yield* inProcess
        const ready = yield* Deferred.make<void>()
        const quiet = yield* Deferred.make<void>()
        const calls: string[] = []
        const { batches } = yield* runWithFakes(
          [
            ...Array.from({ length: 51 }, (_, i) => ({
              type: 'say' as const,
              text: String(i),
            })),
            submit,
          ],
          {
            overrides: {
              append: (batch) =>
                Effect.gen(function* () {
                  calls.push(batch.key)
                  const reply = yield* form.append(batch)
                  if (batch.events.length === 50) {
                    yield* Deferred.succeed(ready, undefined)
                    yield* /* virtual timer: delay the full batch receipt */ Effect.sleep(
                      500,
                    )
                  }
                  return reply
                }),
            },
            adapter: (base) => ({
              ...base,
              start: (spec) =>
                base.start({
                  ...spec,
                  tools: {
                    ...spec.tools,
                    call: (name, args) =>
                      Effect.gen(function* () {
                        // The fake waits for the runner to read every message
                        // before calling a tool. Stay quiet before forwarding it.
                        yield* Deferred.succeed(quiet, undefined)
                        yield* /* virtual timer: hold the tool past the quiet flush */ Effect.sleep(
                          2000,
                        )
                        return yield* spec.tools.call(name, args)
                      }),
                  },
                }),
            }),
          },
        )
        // The full batch must arrive without a tick. Return its receipt on
        // the first tick and hold time still through the handoff of message 51.
        yield* awaiting(`full batch ${run}:1`, Deferred.await(ready))
        yield* TestClock.adjust(500)
        yield* awaiting(`quiet turn ${run}:1`, Deferred.await(quiet))
        yield* TestClock.adjust(499)
        assert.lengthOf(calls, 2)
        yield* TestClock.adjust(1)
        assert.strictEqual(calls[2], `${run}:1:batch:3`)
        yield* TestClock.adjust(1500)
        const task = yield* awaitTask(id, (t) => t.state === 'finished')
        assert.deepStrictEqual(
          batches.map((b) => [b.key, b.events.length]),
          [
            [`${run}:1:batch:1`, 1],
            [`${run}:1:batch:2`, 50],
            [`${run}:1:batch:3`, 1],
          ],
        )
        const [, full, last] = batches
        assert.isDefined(full)
        assert.isDefined(last)
        assert.isAtMost(last.at - full.sent, 500)
        assert.isAtLeast(task.runs[run]?.activeMs ?? 0, 2000)
      }),
    ),
)

it.effect(
  'keeps the order around engine calls and only the usage the harness reported',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        yield* runWithFakes([
          { type: 'say', text: 'first\0' },
          { type: 'call', name: 'post_update', args: { text: 'second\0' } },
          {
            type: 'tool_call',
            id: '1',
            kind: 'read',
            title: 'file\0',
            subAgent: 'helper\0',
          },
          {
            type: 'usage',
            partial: true,
            cost: { usd: 0.2, source: 'price_table' },
          },
          { type: 'usage', tokens: [{ model: 'm\0', kind: 'in', count: 4 }] },
          { type: 'notice', text: 'notice\0' },
          submit,
          { type: 'compact', summary: 'summary\0' },
        ])
        const task = yield* awaitTask(id, (t) => t.state === 'finished')
        assert.deepInclude(task.usage.attempts[0], {
          coverage: 'partial',
          source: 'harness',
        })
        assert.strictEqual(task.usage.usd, 0.2)
        const events = yield* eventsOf(id)
        const turn = events.slice(
          events.findIndex((e) => e.type === 'run.tools') + 1,
          events.findIndex((e) => e.type === 'run.ended'),
        )
        assert.deepStrictEqual(
          turn.map((e) => e.type),
          [
            'agent.message',
            'update.posted',
            'tool.call',
            'tool.call',
            'usage',
            'usage',
            'harness.notice',
            'result.submitted',
            'session.compacted',
          ],
        )
        assert.deepStrictEqual(turn.map((e) => e.payload).slice(0, 7), [
          { text: 'first�' },
          { text: 'second�' },
          {
            id: '1',
            kind: 'read',
            title: 'file�',
            status: 'started',
            sub_agent: 'helper�',
          },
          {
            id: '1',
            kind: 'read',
            title: 'file�',
            status: 'completed',
            sub_agent: 'helper�',
          },
          { partial: true, cost: { usd: 0.2, source: 'harness' } },
          { tokens: [{ model: 'm�', kind: 'in', count: 4 }] },
          { text: 'notice�' },
        ])
        assert.deepStrictEqual(turn.at(-1)?.payload, {
          attempt: 1,
          summary: 'summary�',
        })
      }),
    ),
)

it.effect(
  'calls every discovered tool and records the prompt and definitions the session received',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        let tools: EngineTools['tools'] = []
        const accepted: string[] = []
        const args: Record<string, unknown> = {
          get_task: {},
          post_update: { text: 'Planning' },
          ask: { questions: [{ text: 'Which port?' }] },
          submit_result: submit.args,
          add_artifact: { url: 'https://example.org' },
          add_follow_up: {
            key: 'docs',
            title: 'Document port',
            reason: 'Missing',
          },
          remember: { key: 'port', text: '8080' },
        }
        const { sessions, sandboxes, beats } = yield* runWithFakes(
          (turn) =>
            tools
              .filter(({ name }) => (name === 'ask') === (turn === 1))
              .sort(
                (a, b) =>
                  Number(a.name === 'submit_result') -
                  Number(b.name === 'submit_result'),
              )
              .map(({ name }) => ({ type: 'call', name, args: args[name] })),
          {
            harness: { subAgents: true },
            connected: Effect.never,
            adapter: (fake) => ({
              ...fake,
              start: (spec) => {
                tools = spec.tools.tools
                return fake.start({
                  ...spec,
                  tools: {
                    ...spec.tools,
                    call: (name, input) =>
                      Effect.tap(spec.tools.call(name, input), (reply) =>
                        Effect.sync(() => {
                          if (reply.ok) accepted.push(name)
                        }),
                      ),
                  },
                })
              },
            }),
          },
        )
        yield* awaitRun(id, run, (r) => r.state === 'waiting')
        yield* answerQuestion({
          task: id,
          actor: alice,
          writer: 'person',
          question: 1,
          text: '8080',
        })
        yield* heartbeat(beats, run)
        const task = yield* awaitTask(id, (t) => t.state === 'finished')
        assert.deepStrictEqual(accepted.sort(), Object.keys(args).sort())
        assert.strictEqual(task.runs[run]?.state, 'succeeded')
        assert.deepInclude(sandboxes[0], {
          id: `${run}-1`,
          image: 'node:24',
          ended: true,
        })
        const events = yield* eventsOf(id)
        const spec = events.find((e) => e.type === 'run.spec')?.payload as {
          delegation: boolean
          prompt: { digest: string }
          harness: { versions: string[] }
        }
        assert.deepStrictEqual(spec.harness.versions, ['1.2.3'])
        assert.deepInclude(spec, { delegation: true })
        assert.deepInclude(sessions[0], {
          delegation: true,
          ended: true,
          keys: [`${run}:1:message:1`, `${run}:1:message:2`],
        })
        assert.strictEqual(
          sessions[0]?.messages[0],
          yield* readContent(yield* Database, id, spec.prompt.digest),
        )
        const definitions = []
        for (const tool of tools) {
          definitions.push({
            name: tool.name,
            digest: sha256(yield* canonical(tool)),
          })
        }
        assert.deepStrictEqual(
          events.find((e) => e.type === 'run.tools')?.payload,
          {
            runner: 'runner-1',
            attempt: 1,
            servers: [
              {
                name: 'nigel',
                tools: definitions,
              },
            ],
          },
        )
      }),
    ),
)
