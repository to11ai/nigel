import { assert, it } from '@effect/vitest'
import { Clock, Deferred, Effect, Metric, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { commentTask } from '../../src/engine/comment.ts'
import { createTask } from '../../src/engine/create.ts'
import { cancelTask } from '../../src/engine/move.ts'
import { answerQuestion } from '../../src/engine/questions.ts'
import { redirectTask } from '../../src/engine/redirect.ts'
import { readSteering } from '../../src/engine/steering.ts'
import {
  type EngineTools,
  type HarnessAdapter,
  HarnessError,
} from '../../src/harness/types.ts'
import { inProcess } from '../../src/runner/api.ts'
import { ToolServer } from '../../src/runner/tools.ts'
import { memoryTranscripts } from '../../src/runner/transcripts.ts'
import { heartbeat } from '../../src/runs/heartbeat.ts'
import { Database } from '../../src/store/database.ts'
import { eventTypeOf } from '../../src/store/event-types.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import { blockNotice, runDelivery } from '../helpers/delivery.ts'
import {
  applyProcess,
  eventsOf,
  newTask,
  queuedRun,
  withProcess,
} from '../helpers/engine.ts'
import { runWithFakes, untilTask } from '../helpers/execution.ts'
import { claimed, passing, report } from '../helpers/runner.ts'
import { applyFiles, fixtureFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'
import {
  clearCheckpoint,
  currentTiming,
  mark,
  observed,
} from '../helpers/timing.ts'

const asking = Effect.fnUntraced(function* (warm?: string) {
  const files = yield* fixtureFiles
  if (warm) files['environments/docker-node.yaml'] += `\nwarm: ${warm}\n`
  const { project } = yield* applyFiles(
    withProcess(
      files,
      `process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Write a short plan.
`,
    ),
  )
  const { id } = yield* createTask(newTask(project))
  const run = yield* queuedRun(id)
  const answer = answerQuestion({
    task: id,
    writer: 'person',
    actor: alice,
    question: 1,
    text: '8080.',
  })
  return {
    id,
    run,
    waiting: untilTask(id, (t) => t.runs[run]?.state === 'waiting'),
    answer,
  }
})

it.effect(
  'a receipt during a blocked reminder notice leaves the turn idle',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const task = yield* asking()
        const gate = yield* blockNotice(task.run)
        const { received, notice, finished } = yield* runDelivery(
          task,
          (turn) =>
            turn === 1
              ? []
              : [
                  { type: 'notice', text: 'Building.' },
                  { type: 'wait', duration: 800 },
                  { type: 'idle', background: ['build'], after: '6 minutes' },
                  submit,
                ],
          {
            hold: (n) =>
              n === 2
                ? /* virtual timer: receipt after foreground idle */ Effect.sleep(
                    1000,
                  )
                : Effect.void,
            overrides: { append: gate.append },
          },
        )
        yield* received(2)
        yield* TestClock.adjust(500)
        yield* gate.blocked
        yield* TestClock.adjust(500)
        yield* gate.release
        yield* notice
        yield* TestClock.adjust(500)
        yield* notice
        yield* TestClock.adjust('6 minutes')
        yield* finished
      }),
    ),
)

const ask = {
  type: 'call',
  name: 'ask',
  args: { questions: [{ text: 'Which port?' }] },
} as const
const submit = {
  type: 'call',
  name: 'submit_result',
  args: { result: {} },
} as const

it.effect('only the longest idle wait gives its place to a claimed run', () =>
  withStore(() =>
    Effect.gen(function* () {
      const first = yield* asking()
      const form = yield* inProcess
      const releaseFirst = yield* Deferred.make<void>()
      let ends = 0
      let idle = 0
      const { sessions, sandboxes } = yield* runWithFakes([ask], {
        places: 2,
        // The runner chooses before calling claim. An earlier choice must
        // not pick up the third task while its database query is in flight.
        overrides: {
          claim: (input) =>
            ends === 2 && idle < 2
              ? Effect.succeed(undefined)
              : form.claim(input),
        },
        adapter: (fake) => ({
          ...fake,
          start: (spec) =>
            Effect.map(fake.start(spec), (session) => ({
              ...session,
              events: Stream.flatMap(session.events, (event) => {
                const emit = Stream.succeed(event)
                if (event.type !== 'turn_end') return emit
                const end =
                  ++ends === 1
                    ? Stream.concat(
                        Stream.fromEffectDrain(Deferred.await(releaseFirst)),
                        emit,
                      )
                    : emit
                // The runner pulls again only after handling the turn end.
                return Stream.onEnd(
                  end,
                  Effect.sync(() => idle++),
                )
              }),
            })),
        }),
      })
      yield* first.waiting
      yield* untilTask(first.id, () => ends === 1)
      const second = yield* asking()
      yield* second.waiting
      yield* untilTask(second.id, () => idle === 1)
      yield* TestClock.adjust(1)
      yield* Deferred.succeed(releaseFirst, undefined)
      yield* untilTask(first.id, () => idle === 2)
      assert.isFalse(sessions[0]?.ended)
      assert.isFalse(sessions[1]?.ended)
      const third = yield* asking()
      yield* third.waiting
      assert.isTrue(sandboxes[1]?.ended)
      assert.isTrue(sessions[1]?.ended)
      assert.isFalse(sandboxes[0]?.ended)
      assert.isFalse(sessions[0]?.ended)
      assert.strictEqual(
        (yield* untilTask(
          second.id,
          (t) => t.runs[second.run]?.state === 'paused',
        )).state,
        'waiting',
      )
      assert.deepInclude(
        (yield* eventsOf(second.id)).find((e) => e.type === 'run.paused')
          ?.payload,
        { reason: 'place' },
      )
    }),
  ),
)

it.effect('a pending pause report blocks only its own place', () =>
  withStore(() =>
    Effect.gen(function* () {
      const a = yield* asking()
      const form = yield* inProcess
      const report = yield* Deferred.make<void>()
      let idle = false
      const { sessions } = yield* runWithFakes(
        (turn) => (turn === 1 ? [ask] : [submit]),
        {
          places: 2,
          adapter: (fake) => ({
            ...fake,
            start: (spec) =>
              Effect.map(fake.start(spec), (session) => ({
                ...session,
                events: Stream.flatMap(session.events, (event) => {
                  const emit = Stream.succeed(event)
                  if (event.type !== 'turn_end') return emit
                  // The runner pulls again only after handling the turn end.
                  return Stream.onEnd(
                    emit,
                    Effect.sync(() => {
                      idle = true
                    }),
                  )
                }),
              })),
          }),
          overrides: {
            pause: (input) =>
              Effect.andThen(Deferred.await(report), form.pause(input)),
          },
        },
      )
      yield* a.waiting
      yield* untilTask(a.id, () => idle)
      const b = yield* asking()
      yield* b.waiting
      const c = yield* asking()
      yield* untilTask(c.id, () => sessions[0]?.ended === true)
      yield* b.answer
      yield* untilTask(b.id, (t) => t.state === 'finished')
      const d = yield* asking()
      yield* d.waiting
      assert.lengthOf(sessions, 3)
      yield* Deferred.succeed(report, undefined)
      yield* c.waiting
      assert.lengthOf(sessions, 4)
    }),
  ),
)

const comment = (task: string, text: string) =>
  commentTask({ task, writer: 'person', actor: alice, text })

const notices = (id: string) =>
  Effect.map(eventsOf(id), (events) =>
    events.filter((e) => e.type === 'harness.notice').map((e) => e.payload),
  )

const pendingNotice =
  'Comment delivery is pending. An owner can redirect to interrupt the current work.'

const expectPendingNotice = Effect.fnUntraced(function* (
  id: string,
  notice: Effect.Effect<number>,
  prior: readonly unknown[],
) {
  const start = yield* Clock.currentTimeMillis
  yield* TestClock.adjust(9999)
  assert.deepStrictEqual(yield* notices(id), prior)
  yield* TestClock.adjust(1)
  assert.strictEqual(yield* notice, start + 10000)
})

it.effect.each([false, true])(
  'active work delays several comments with one notice at ten seconds (long sub-agent name: %s)',
  (longName) =>
    withStore(() =>
      Effect.gen(function* () {
        const task = yield* asking()
        const { id } = task
        const { sessions, received, appended, beat, notice } =
          yield* runDelivery(task, [
            {
              type: 'tool_call',
              id: 'private-id',
              kind: 'read',
              title: 'Read auth-value',
              ...(longName && { subAgent: 'a'.repeat(20000) }),
              duration: 60000,
            },
          ])
        yield* received(1)
        yield* comment(id, 'First.')
        assert.deepStrictEqual(
          (yield* beat).steering.map((m) => m.id),
          [1],
        )
        yield* appended('tool.call')
        const start = yield* Clock.currentTimeMillis
        yield* TestClock.adjust(3000)
        yield* comment(id, 'Second.')
        assert.deepStrictEqual(
          (yield* beat).steering.map((m) => m.id),
          [1, 2],
        )
        yield* TestClock.adjust(5999)
        assert.isEmpty(yield* notices(id))
        yield* TestClock.adjust(1)
        assert.strictEqual(yield* notice, start + 10000)
        const title = longName ? '…' : 'Read ***'
        assert.deepInclude(
          (yield* eventsOf(id)).find((e) => e.type === 'tool.call')?.payload,
          { title },
        )
        const expected = [
          {
            text: longName
              ? pendingNotice
              : 'Comment delivery is pending while the agent works on “Read ***”. An owner can redirect to interrupt the current work.',
          },
        ]
        assert.deepStrictEqual(yield* notices(id), expected)
        yield* TestClock.adjust(12000)
        assert.deepStrictEqual(yield* notices(id), expected)
        assert.isFalse(
          (yield* eventsOf(id)).some((e) => e.type === 'steering.delivered'),
        )
        assert.lengthOf(sessions[0]?.messages ?? [], 1)
        assert.strictEqual(sessions[0]?.interrupts, 0)
      }),
    ),
)

it.effect(
  'a pending send gets a new notice after each gap, never after an early receipt',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const task = yield* asking()
        const { id } = task
        let reply = yield* Deferred.make<void>()
        const { sessions, received, beat, notice } = yield* runDelivery(
          task,
          [{ type: 'wait', duration: 90000 }],
          {
            injectMidTurn: true,
            hold: (n) => (n === 1 ? Effect.void : Deferred.await(reply)),
          },
        )
        yield* received(1)
        for (const n of [1, 2, 3]) {
          reply = yield* Deferred.make<void>()
          yield* comment(id, `Comment ${n}`)
          assert.deepStrictEqual(
            (yield* beat).steering.map((m) => m.id),
            [n],
          )
          yield* received(n + 1, 'during_turn')
          if (n === 1)
            yield* /* virtual timer: reply halfway to the notice deadline */ TestClock.adjust(
              5000,
            )
          else
            yield* expectPendingNotice(
              id,
              notice,
              Array(n - 2).fill({ text: pendingNotice }),
            )
          assert.deepStrictEqual(
            yield* notices(id),
            Array(n - 1).fill({ text: pendingNotice }),
          )
          assert.lengthOf(sessions[0]?.attempts ?? [], n + 1)
          assert.strictEqual(sessions[0]?.interrupts, 0)
          yield* Deferred.succeed(reply, undefined)
          assert.deepStrictEqual((yield* beat).attempts[0]?.confirmed, [
            { id: n, way: 'during_turn' },
          ])
          yield* /* virtual timer: leave a full notice interval between sends */ TestClock.adjust(
            10000,
          )
          assert.isEmpty((yield* beat).steering)
          assert.lengthOf(yield* notices(id), n - 1)
        }
        assert.lengthOf(
          (yield* eventsOf(id)).filter((e) => e.type === 'steering.delivered'),
          3,
        )
      }),
    ),
)

type Reply = Effect.Effect<void, HarnessError>
const holdPermission =
  (hold: (reply: Reply, decision: 'allow' | 'deny') => Reply) =>
  (base: HarnessAdapter): HarnessAdapter => ({
    ...base,
    start: (spec) =>
      Effect.map(base.start(spec), (session) => ({
        ...session,
        decidePermission: (request, decision) =>
          hold(session.decidePermission(request, decision), decision),
      })),
  })

const permission = {
  type: 'permission',
  id: 'call',
  kind: 'read',
  title: 'Read file',
  subject: 'notes',
  allow: [{ type: 'hang' }],
  // Let the heartbeat confirm the redirect before submitting its result.
  deny: [{ type: 'wait', duration: 3000 }, submit],
} as const

it.effect.each(['redirect', 'stop'])(
  '%s withdraws a permission decision while a comment awaits insertion',
  (action) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run } = yield* asking()
        const insert = yield* Deferred.make<'insert' | 'reject' | 'cancel'>()
        let late: Reply | undefined
        let withdrawn = false
        const { sessions, stop } = yield* runWithFakes(
          (turn) => [
            turn === 1
              ? permission
              : {
                  ...permission,
                  kind: 'execute',
                  subject: 'git push --force',
                  title: 'Push',
                },
          ],
          {
            injectMidTurn: true,
            harness: {
              delivery: (_, text) =>
                text.endsWith('Pending.') ? { insert } : {},
            },
            adapter: holdPermission((reply) =>
              Effect.gen(function* () {
                if (late) return yield* Effect.andThen(late, reply)
                late = reply
                return yield* Effect.onInterrupt(Effect.never, () =>
                  Effect.sync(() => {
                    withdrawn = true
                  }),
                )
              }),
            ),
          },
        )
        yield* untilTask(id, () => late !== undefined)
        yield* comment(id, 'Pending.')
        yield* untilTask(id, () => sessions[0]?.attempts.length === 2)
        assert.isFalse(withdrawn)
        if (action === 'stop') yield* Effect.forkChild(stop)
        else
          yield* redirectTask({
            run,
            task: id,
            actor: alice,
            writer: 'person',
            text: 'Change.',
          })
        yield* untilTask(id, () => sessions[0]?.interrupts === 1)
        yield* TestClock.adjust(100)
        assert.isTrue(withdrawn)
        if (action === 'stop') {
          yield* untilTask(id, () => sessions[0]?.ended === true)
          assert.lengthOf(sessions[0]?.messages ?? [], 1)
          return
        }
        yield* Deferred.succeed(insert, 'cancel')
        yield* untilTask(id, (t) => t.state === 'finished')
        assert.deepStrictEqual(sessions[0]?.messages.slice(1), [
          'Comment from alice:\n\nPending.\n\nRedirect from alice:\n\nChange.',
        ])
        const decisions = (yield* eventsOf(id)).filter(
          (e) => e.type === 'permission.decided',
        )
        assert.lengthOf(decisions, 2)
        assert.deepInclude(decisions[0]?.payload, {
          decision: 'allow',
          subject: 'notes',
        })
        assert.deepInclude(decisions[1]?.payload, {
          decision: 'deny',
          subject: 'git push --force',
        })
      }),
    ),
)

it.effect.each([
  'removal',
  'scope closure',
  'question',
  'kept result',
] as const)('%s ends a pending comment wait before the notice', (end) =>
  withStore(() =>
    Effect.gen(function* () {
      const task = yield* asking()
      const { id } = task
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { sessions, received, beat, state } = yield* runDelivery(
            task,
            [
              { type: 'wait', duration: 5000 },
              ...(end === 'question'
                ? [ask]
                : end === 'kept result'
                  ? [submit]
                  : []),
              { type: 'wait', duration: 30000 },
            ],
            {
              injectMidTurn: end === 'removal',
              hold: (n) => (n === 2 ? Effect.never : Effect.void),
            },
          )
          yield* received(1)
          yield* comment(id, 'Still pending.')
          assert.deepStrictEqual(
            (yield* beat).steering.map((m) => m.id),
            [1],
          )
          if (end === 'removal') {
            yield* received(2, 'during_turn')
            const event = (yield* readThread(yield* Database, id)).find(
              (e) => e.type === 'comment.added',
            )
            yield* removePayload(
              id,
              event?.cursor ?? '',
              'Removed comment.',
              alice,
            )
            assert.isEmpty((yield* beat).steering)
          }
          if (end === 'question' || end === 'kept result') {
            yield* TestClock.adjust(4000)
            yield* state(end === 'question' ? 'waiting' : 'result')
          }
          if (end !== 'scope closure') yield* TestClock.adjust(12000)
          assert.strictEqual(sessions[0]?.interrupts, 0)
        }),
      )
      yield* TestClock.adjust(12000)
      assert.isEmpty(yield* notices(id))
    }),
  ),
)

it.effect.each(['root', 'helper'])(
  'a %s permission can finish and compact the turn before the comment receipt',
  (agent) =>
    withStore(() =>
      Effect.gen(function* () {
        const task = yield* asking()
        const { id } = task
        const deciding = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const reply = yield* Deferred.make<void>()
        const decisions: string[] = []
        const { sessions, beats, batches, beat, received, appended, finished } =
          yield* runDelivery(
            task,
            (turn) =>
              turn === 1
                ? [
                    {
                      ...permission,
                      allow: [
                        {
                          type: 'tool_call',
                          id: permission.id,
                          kind: 'read',
                          title: 'Read file',
                          ...(agent === 'helper' && { subAgent: agent }),
                        },
                        { type: 'compact', summary: 'Read notes.' },
                      ],
                    },
                  ]
                : [submit],
            {
              injectMidTurn: true,
              hold: (n) => (n === 2 ? Deferred.await(reply) : Effect.void),
              adapter: holdPermission((answer, decision) =>
                Effect.gen(function* () {
                  decisions.push(decision)
                  yield* Deferred.succeed(deciding, undefined)
                  yield* Deferred.await(release)
                  yield* answer
                }),
              ),
            },
          )
        yield* received(1)
        yield* Deferred.await(deciding)
        yield* comment(id, 'First.')
        yield* comment(id, 'Second.')
        assert.deepStrictEqual(
          (yield* beat).steering.map((m) => m.id),
          [1, 2],
        )
        yield* received(2, 'during_turn')
        assert.deepStrictEqual(decisions, ['allow'])
        assert.isFalse(
          batches.some((b) => b.events.some((e) => e.type === 'tool.call')),
        )
        yield* Deferred.succeed(release, undefined)
        yield* TestClock.adjust(500)
        yield* appended('session.compacted')
        assert.isEmpty(beats.flatMap((b) => b.attempts[0]?.confirmed ?? []))
        assert.lengthOf(sessions[0]?.attempts ?? [], 2)
        yield* Deferred.succeed(reply, undefined)
        yield* finished
        assert.deepStrictEqual(sessions[0]?.messages.slice(1), [
          'Comment from alice:\n\nFirst.',
          'Comment from alice:\n\nSecond.',
        ])
        const events = yield* eventsOf(id)
        assert.deepInclude(
          events.find((e) => e.type === 'tool.call')?.payload,
          {
            title: 'Read file',
            ...(agent === 'helper' && { sub_agent: 'helper' }),
          },
        )
        assert.deepStrictEqual(
          events
            .filter((e) => e.type === 'steering.delivered')
            .flatMap((e) => (e.payload as { messages: unknown[] }).messages),
          [
            { id: 1, kind: 'comment', way: 'during_turn' },
            { id: 2, kind: 'comment', way: 'next_turn' },
          ],
        )
      }),
    ),
)

it.effect(
  'equal comments wait for the prompt and keep their own receipts',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const task = yield* asking()
        const { id, run } = task
        const insert = yield* Deferred.make<'insert' | 'reject' | 'cancel'>()
        const reply = yield* Deferred.make<void>()
        const { sessions, beats, offered, received, beat, finished } =
          yield* runDelivery(task, [{ type: 'wait', duration: 6000 }, submit], {
            injectMidTurn: true,
            insertion: { message: 1, insert },
            hold: (n) => (n === 2 ? Deferred.await(reply) : Effect.void),
          })
        yield* offered(1)
        yield* comment(id, 'Again.')
        yield* comment(id, 'Again.')
        const confirmations = () =>
          beats.flatMap((b) => b.attempts[0]?.confirmed ?? [])
        assert.deepStrictEqual(
          (yield* beat).steering.map((m) => m.id),
          [1, 2],
        )
        yield* beat
        assert.lengthOf(sessions[0]?.attempts ?? [], 1)
        assert.isEmpty(sessions[0]?.messages ?? [])
        yield* Deferred.succeed(insert, 'insert')
        yield* received(2, 'during_turn')
        assert.deepStrictEqual(
          (yield* beat).steering.map((m) => m.id),
          [1, 2],
        )
        assert.deepStrictEqual(
          (yield* beat).steering.map((m) => m.id),
          [1, 2],
        )
        assert.lengthOf(sessions[0]?.attempts ?? [], 2)
        assert.isEmpty(confirmations())
        yield* Deferred.succeed(reply, undefined)
        yield* received(3, 'during_turn')
        yield* TestClock.adjust(4000)
        yield* finished
        assert.deepStrictEqual(sessions[0]?.joined, [
          'Comment from alice:\n\nAgain.',
          'Comment from alice:\n\nAgain.',
        ])
        assert.deepStrictEqual(
          sessions[0]?.attempts.map((a) => a.key),
          [`${run}:1:message:1`, `${run}:1:message:2`, `${run}:1:message:3`],
        )
        assert.deepStrictEqual(confirmations(), [
          { id: 1, way: 'during_turn' },
          { id: 2, way: 'during_turn' },
        ])
        assert.deepStrictEqual(
          (yield* eventsOf(id))
            .filter((e) => e.type === 'steering.delivered')
            .map((e) => e.payload),
          [
            {
              messages: [
                { id: 1, kind: 'comment', way: 'during_turn' },
                { id: 2, kind: 'comment', way: 'during_turn' },
              ],
            },
          ],
        )
      }),
    ),
)

it.effect.each([0, 1800])(
  'a comment has one confirmation when the turn ends after %i ms and the heartbeat waits',
  (delay) =>
    withStore(() =>
      Effect.gen(function* () {
        const task = yield* asking()
        const { id, answer } = task
        const form = yield* inProcess
        const confirming = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const { sessions, beats, state, beat, received, finished } =
          yield* runDelivery(
            task,
            (turn) =>
              turn === 1 ? [ask] : [{ type: 'wait', duration: delay }, submit],
            {
              overrides: {
                heartbeat: (beat) =>
                  beat.attempts[0]?.confirmed?.length
                    ? Effect.andThen(
                        Deferred.succeed(confirming, undefined),
                        Effect.andThen(
                          Deferred.await(release),
                          form.heartbeat(beat),
                        ),
                      )
                    : form.heartbeat(beat),
              },
            },
          )
        yield* state('waiting')
        yield* comment(id, 'Keep it.')
        yield* answer
        yield* beat
        yield* received(2)
        if (delay) yield* TestClock.adjust(delay)
        yield* Deferred.await(confirming)
        yield* state('result')
        yield* Deferred.succeed(release, undefined)
        yield* finished
        assert.lengthOf(sessions[0]?.attempts ?? [], 2)
        assert.match(sessions[0]?.messages[1] ?? '', /Keep it\.[\s\S]+8080\./)
        assert.deepStrictEqual(
          beats.flatMap((b) => b.attempts[0]?.confirmed ?? []),
          [
            { id: 1, way: 'next_turn' },
            { id: 2, way: 'next_turn' },
          ],
        )
        assert.deepStrictEqual(
          (yield* eventsOf(id))
            .filter((e) => e.type === 'steering.delivered')
            .map((e) => e.payload),
          [
            {
              messages: [
                { id: 1, kind: 'comment', way: 'next_turn' },
                { id: 2, kind: 'answers', way: 'next_turn' },
              ],
            },
          ],
        )
      }),
    ),
)

it.effect.each(['same heartbeat', 'held', 'pending'])(
  'a late result reply cannot block a redirect or restore its dropped result (comment: %s)',
  (timing) =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(`process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Write a short plan.
      result: { type: object, required: [plan], properties: { plan: { type: string } } }
`)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const form = yield* inProcess
        const tools = yield* Deferred.make<EngineTools>()
        const release = yield* Deferred.make<void>()
        const confirmed = yield* Deferred.make<void>()
        const redirected = yield* Deferred.make<void>()
        const insert = yield* Deferred.make<'insert' | 'reject' | 'cancel'>()
        const { sessions, beats } = yield* runWithFakes(
          (turn) => {
            if (turn === 1) return [{ type: 'hang' }]
            if (turn === 2) return []
            return [{ ...submit, args: { result: { plan: 'replacement' } } }]
          },
          {
            injectMidTurn: true,
            harness: {
              delivery: (_, text) =>
                text.endsWith('Keep it small.') ? { insert } : {},
            },
            adapter: (fake) => ({
              ...fake,
              start: (spec) =>
                Effect.andThen(
                  Deferred.succeed(tools, spec.tools),
                  // The engine refuses the reminder's result until the
                  // heartbeat confirms delivery, even after the turn ends.
                  fake.start({
                    ...spec,
                    tools: {
                      ...spec.tools,
                      call: (name, args) =>
                        Effect.andThen(
                          Deferred.await(confirmed),
                          spec.tools.call(name, args),
                        ),
                    },
                  }),
                ),
            }),
            overrides: {
              heartbeat: (beat) =>
                Effect.gen(function* () {
                  // A heartbeat already due can run even with the clock held.
                  if (timing === 'same heartbeat')
                    yield* Deferred.await(redirected)
                  if (!beat.attempts[0]?.confirmed?.some((m) => m.id === 2))
                    return yield* form.heartbeat(beat)
                  yield* Effect.sleep(4000)
                  const replies = yield* form.heartbeat(beat)
                  yield* Deferred.succeed(confirmed, undefined)
                  return replies
                }),
              callTool: (input) =>
                Effect.tap(form.callTool(input), () => Deferred.await(release)),
            },
          },
        )
        yield* untilTask(
          id,
          observed('redirect.prompt', () => sessions[0]?.messages.length === 1),
        )
        if (timing === 'pending') {
          yield* comment(id, 'Keep it small.')
          yield* untilTask(
            id,
            observed(
              'redirect.pending',
              () => sessions[0]?.attempts.length === 2,
            ),
          )
        }
        yield* Effect.forkChild(
          (yield* Deferred.await(tools)).call(submit.name, {
            result: { plan: 'obsolete' },
          }),
        )
        const original = yield* untilTask(
          id,
          observed('redirect.result', (t) => t.runs[run]?.result != null),
        )
        assert.deepStrictEqual(original.runs[run]?.result, { plan: 'obsolete' })
        if (timing !== 'pending') yield* comment(id, 'Keep it small.')
        if (timing === 'same heartbeat')
          yield* untilTask(
            id,
            observed('redirect.heartbeat', () => beats.length > 0),
          )
        if (timing === 'held')
          yield* untilTask(
            id,
            observed('redirect.held', () =>
              beats.some((b) => b.steering.length === 1),
            ),
          )
        yield* redirectTask({
          run,
          task: id,
          writer: 'person',
          actor: alice,
          text: 'Try again.',
        })
        yield* Deferred.succeed(redirected, undefined)
        const interrupted = yield* untilTask(
          id,
          observed('redirect.interrupt', () => sessions[0]?.interrupts === 1),
        )
        assert.isNull(interrupted.runs[run]?.result)
        mark('redirect.steering', interrupted)
        assert.deepStrictEqual(
          beats.find((b) => b.steering.length)?.steering.map((m) => m.kind),
          timing === 'same heartbeat' ? ['comment', 'redirect'] : ['comment'],
        )
        mark('redirect.attempts', interrupted)
        assert.lengthOf(
          sessions[0]?.attempts ?? [],
          timing === 'pending' ? 2 : 1,
        )
        clearCheckpoint()
        yield* Deferred.succeed(insert, 'cancel')
        // The foreground stopped in time. Only the engine reply is late.
        yield* TestClock.adjust(16000)
        mark('redirect.ended', interrupted)
        assert.isFalse(sessions[0]?.ended)
        mark('redirect.earlyInterrupts', interrupted)
        assert.strictEqual(sessions[0]?.interrupts, 1)
        mark('redirect.earlyMessages', interrupted)
        assert.lengthOf(sessions[0]?.messages ?? [], 1)
        clearCheckpoint()
        yield* Deferred.succeed(release, undefined)
        const done = yield* untilTask(
          id,
          observed('redirect.finished', (t) => t.state === 'finished'),
        )
        mark('redirect.run', done)
        assert.strictEqual(done.runs[run]?.state, 'succeeded')
        assert.deepStrictEqual(done.runs[run]?.result, { plan: 'replacement' })
        mark('redirect.delivered', done)
        const events = yield* eventsOf(id)
        assert.deepStrictEqual(
          events
            .map((e) => e.type)
            .filter(
              (type) =>
                type === 'result.submitted' || type === 'steering.delivered',
            ),
          ['result.submitted', 'steering.delivered', 'result.submitted'],
        )
        assert.deepStrictEqual(
          events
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
        mark('redirect.interrupts', done)
        assert.strictEqual(sessions[0]?.interrupts, 1)
        mark('redirect.message', done)
        assert.strictEqual(
          sessions[0]?.messages[1],
          'Comment from alice:\n\nKeep it small.\n\nRedirect from alice:\n\nTry again.',
        )
        mark('redirect.reminder', done)
        assert.include(
          sessions[0]?.messages[2],
          'You ended your turn without handing in a result.',
        )
        clearCheckpoint()
      }),
    ),
)

it.effect.each([true, false])(
  'a redirect reports surviving work and lets it restart the session (list: %s)',
  (backgroundList) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run } = yield* asking()
        const background = backgroundList ? ['build auth-value', 'test'] : []
        const form = yield* inProcess
        const confirmed = yield* Deferred.make<void>()
        const { sessions, sandboxes } = yield* runWithFakes(
          (turn) =>
            turn === 1
              ? [
                  { type: 'idle', background, after: 5000 },
                  { type: 'say', text: 'Built.' },
                  { type: 'wait', duration: 700 },
                  submit,
                ]
              : [{ type: 'idle', background }],
          {
            backgroundList,
            // Why: the engine refuses a result until the redirect confirmation commits.
            replyAfter: Deferred.await(confirmed),
            overrides: {
              heartbeat: (beat) =>
                beat.attempts[0]?.confirmed?.length
                  ? Effect.tap(form.heartbeat(beat), () =>
                      Deferred.succeed(confirmed, undefined),
                    )
                  : form.heartbeat(beat),
            },
          },
        )
        yield* untilTask(
          id,
          observed(
            'surviving.prompt',
            () => sessions[0]?.messages.length === 1,
          ),
          'hold',
        )
        yield* redirectTask({
          run,
          task: id,
          actor: alice,
          writer: 'person',
          text: 'Change direction.',
        })
        // The redirect must reach the idle session before the build restarts.
        yield* TestClock.adjust(1000)
        yield* untilTask(
          id,
          observed(
            'surviving.insert',
            () => sessions[0]?.messages.length === 2,
          ),
          'hold',
        )
        const done = yield* untilTask(
          id,
          observed('surviving.finished', (t) => t.state === 'finished'),
        )
        mark('surviving.active', done)
        assert.isAtLeast(done.runs[run]?.activeMs ?? 0, 5700)
        mark('surviving.sessions', done)
        assert.lengthOf(sessions, 1)
        mark('surviving.interrupts', done)
        assert.strictEqual(sessions[0]?.interrupts, 0)
        mark('surviving.messages', done)
        assert.lengthOf(sessions[0]?.messages ?? [], 2)
        mark('surviving.sessionEnded', done)
        assert.isTrue(sessions[0]?.ended)
        mark('surviving.sandboxEnded', done)
        assert.isTrue(sandboxes[0]?.ended)
        clearCheckpoint()
        const events = yield* eventsOf(id)
        mark('surviving.delivered', done)
        assert.lengthOf(
          events.filter((e) => e.type === 'steering.delivered'),
          1,
        )
        mark('surviving.notice', done)
        assert.deepEqual(
          events
            .filter((e) => e.type === 'harness.notice')
            .map((e) => e.payload),
          [
            {
              text: backgroundList
                ? 'Still running after the redirect: build ***, test.'
                : 'The harness cannot list what is still running after the redirect.',
            },
          ],
        )
        clearCheckpoint()
      }),
    ),
)

it.effect(
  'idle updates during a queued comment show life without confirming delivery',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const task = yield* asking()
        const { id } = task
        const insert = yield* Deferred.make<'insert' | 'reject' | 'cancel'>()
        const { sessions, received, offered, beat, finished } =
          yield* runDelivery(
            task,
            (turn) =>
              turn === 1
                ? [
                    { type: 'idle', background: ['build'], after: '3 minutes' },
                    { type: 'idle', background: ['build'] },
                  ]
                : [{ type: 'wait', duration: 2000 }, submit],
            {
              insertion: { message: 2, insert },
            },
          )
        yield* received(1)
        yield* comment(id, 'Continue.')
        yield* beat
        yield* offered(2)
        yield* TestClock.adjust('6 minutes')
        assert.isFalse(sessions[0]?.ended)
        assert.notInclude(
          (yield* eventsOf(id)).map((e) => e.type),
          'steering.delivered',
        )
        yield* Deferred.succeed(insert, 'insert')
        yield* received(2)
        yield* TestClock.adjust(2000)
        yield* finished
        assert.lengthOf(sessions[0]?.messages ?? [], 2)
      }),
    ),
)

it.effect.each([true, false])(
  'an empty idle update releases the reminder only with a known list (list: %s)',
  (backgroundList) =>
    withStore(() =>
      Effect.gen(function* () {
        const task = yield* asking()
        const { sessions, received, finished } = yield* runDelivery(
          task,
          (turn) =>
            turn === 1
              ? [
                  {
                    type: 'idle',
                    background: backgroundList ? ['build'] : [],
                    after: '3 minutes',
                  },
                  { type: 'idle', background: [] },
                ]
              : [submit],
          { backgroundList },
        )
        yield* received(1)
        yield* TestClock.adjust(backgroundList ? 179999 : 599999)
        assert.lengthOf(sessions[0]?.attempts ?? [], 1)
        yield* TestClock.adjust(1)
        yield* received(2)
        yield* finished
        assert.lengthOf(sessions[0]?.messages ?? [], 2)
        assert.include(sessions[0]?.messages[1] ?? '', 'submit_result')
      }),
    ),
)

it.effect(
  'a repeated idle snapshot cannot postpone the reminder of a second cycle',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const task = yield* asking()
        const { id } = task
        const { sessions, received, appended, finished } = yield* runDelivery(
          task,
          (turn) =>
            turn === 1
              ? [
                  { type: 'idle', background: ['build'], after: '2 minutes' },
                  { type: 'say', text: 'Checking.' },
                  {
                    type: 'usage',
                    tokens: [{ model: 'm', kind: 'in', count: 4 }],
                  },
                  { type: 'idle', background: ['build'] },
                ]
              : [submit],
          {
            adapter: (base) => ({
              ...base,
              start: (spec) =>
                Effect.map(base.start(spec), (session) => ({
                  ...session,
                  events: Stream.flatMap(session.events, (event) =>
                    event.type === 'turn_end' && event.unprompted
                      ? Stream.concat(
                          Stream.succeed(event),
                          Stream.fromEffect(
                            Effect.as(
                              /* virtual timer: repeat halfway through the idle interval */ Effect.sleep(
                                '5 minutes',
                              ),
                              event,
                            ),
                          ),
                        )
                      : Stream.succeed(event),
                  ),
                })),
            }),
          },
        )
        yield* received(1)
        yield* TestClock.adjust(120500)
        yield* appended('usage')
        yield* TestClock.adjust(599499)
        assert.lengthOf(sessions[0]?.attempts ?? [], 1)
        yield* TestClock.adjust(1)
        yield* received(2)
        yield* finished
        assert.lengthOf(sessions[0]?.messages ?? [], 2)
        const types = (yield* eventsOf(id)).map((e) => e.type)
        assert.lengthOf(
          types.filter((type) => type === 'usage'),
          1,
        )
        assert.lengthOf(
          types.filter((type) => type === 'harness.notice'),
          1,
        )
        assert.notInclude(types, 'steering.delivered')
      }),
    ),
)

it.effect('a blocked batch cannot hide the end of a redirected turn', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, run } = yield* asking()
      const form = yield* inProcess
      const release = yield* Deferred.make<void>()
      const keys: string[] = []
      const { sessions } = yield* runWithFakes(
        (turn) =>
          turn === 1
            ? [
                ...Array.from({ length: 50 }, () => ({
                  type: 'say' as const,
                  text: 'Working.',
                })),
                { type: 'hang' },
              ]
            : [{ type: 'wait', duration: 2000 }, submit],
        {
          overrides: {
            append: (batch) =>
              Effect.gen(function* () {
                const receipt = yield* form.append(batch)
                if (batch.events.some((e) => e.type === 'agent.message')) {
                  keys.push(batch.key)
                  yield* Deferred.await(release)
                }
                return receipt
              }),
          },
        },
      )
      yield* untilTask(id, () => keys.length > 0)
      yield* redirectTask({
        run,
        task: id,
        writer: 'person',
        actor: alice,
        text: 'Change direction.',
      })
      yield* untilTask(id, () => sessions[0]?.interrupts === 1)
      yield* TestClock.adjust(16000)
      assert.lengthOf(sessions[0]?.messages ?? [], 2)
      yield* Deferred.succeed(release, undefined)
      const done = yield* untilTask(id, (t) => t.state === 'finished')
      assert.strictEqual(done.runs[run]?.state, 'succeeded')
      assert.lengthOf(keys, 2)
      assert.strictEqual(keys[1], keys[0])
      assert.lengthOf(
        (yield* eventsOf(id)).filter((e) => e.type === 'agent.message'),
        50,
      )
    }),
  ),
)

it.effect.each(['on', 'before'] as const)(
  'a refusal %s the redirect heartbeat goes before the instruction',
  (when) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run } = yield* asking()
        const { sessions, beats } = yield* runWithFakes([{ type: 'hang' }], {
          injectMidTurn: true,
          secondSend: Effect.succeed('not_delivered'),
        })
        yield* untilTask(id, () => sessions[0]?.messages.length === 1, 'hold')
        yield* comment(id, 'Pending.')
        if (when === 'before') {
          // Let the immediate refusal settle through a repeat offer.
          yield* untilTask(
            id,
            () => beats.filter((b) => b.steering.length === 1).length >= 2,
          )
          assert.deepStrictEqual(
            (yield* readSteering({ task: id })).map((m) => m.state),
            ['pending'],
          )
        }
        yield* redirectTask({
          run,
          task: id,
          actor: alice,
          writer: 'person',
          text: 'Change.',
        })
        yield* untilTask(id, () => sessions[0]?.messages.length === 2)
        assert.deepStrictEqual(
          beats.find((b) => b.steering.length)?.steering.map((m) => m.id),
          when === 'on' ? [1, 2] : [1],
        )
        assert.isTrue(beats.some((b) => b.steering.length === 2))
        assert.deepStrictEqual(sessions[0]?.messages.slice(1), [
          'Comment from alice:\n\nPending.\n\nRedirect from alice:\n\nChange.',
        ])
        yield* untilTask(id, () =>
          beats.some((b) => b.attempts[0]?.confirmed?.length === 2),
        )
        yield* beats.at(-1)?.settled ?? Effect.void
        assert.deepStrictEqual(
          beats.flatMap((b) => b.attempts[0]?.confirmed ?? []),
          [
            { id: 1, way: 'next_turn' },
            { id: 2, way: 'next_turn' },
          ],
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

it.effect('a withdrawn redirect leaves a refusal for the next redirect', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, run, waiting } = yield* asking()
      const insert = yield* Deferred.make<'insert' | 'reject' | 'cancel'>()
      const { sessions, beats } = yield* runWithFakes(
        (turn) =>
          turn === 1
            ? [
                { type: 'wait', duration: 5000 },
                { type: 'idle', background: ['build'], after: 5000 },
                { type: 'say', text: 'Back.' },
                ask,
              ]
            : [{ type: 'hang' }],
        {
          injectMidTurn: true,
          secondSend: Effect.succeed('not_delivered'),
          harness: {
            delivery: (_, text) => (text.endsWith('Old.') ? { insert } : {}),
          },
        },
      )
      yield* untilTask(id, () => sessions[0]?.messages.length === 1, 'hold')
      yield* comment(id, 'Pending.')
      yield* comment(id, 'Accepted.')
      // The comment joins the first turn. Only the redirect goes to idle.
      yield* TestClock.adjust(1000)
      yield* untilTask(id, () => sessions[0]?.joined.length === 1, 'hold')
      yield* TestClock.adjust(4000)
      yield* beats.at(-1)?.settled ?? Effect.void
      const by = { task: id, actor: alice, writer: 'person' } as const
      yield* redirectTask({ run, ...by, text: 'Old.' })
      yield* TestClock.adjust(1000)
      yield* untilTask(id, () => sessions[0]?.attempts.length === 3, 'hold')
      const pending = 'Comment from alice:\n\nPending.'
      assert.strictEqual(
        sessions[0]?.attempts[2]?.message,
        `${pending}\n\nRedirect from alice:\n\nOld.`,
      )
      // Removal lets the background turn ask while insertion is still pending.
      const old = (yield* readSteering({ task: id }))[2]
      yield* removePayload(id, old?.events[0] ?? '', 'Obsolete.', alice)
      yield* waiting
      yield* untilTask(id, () => (sessions[0]?.attempts.length ?? 0) >= 4)
      assert.strictEqual(
        sessions[0]?.attempts[3]?.key,
        sessions[0]?.attempts[2]?.key,
      )
      const before = beats.length
      yield* untilTask(id, () => beats.length >= before + 2)
      assert.deepStrictEqual(
        beats[before]?.steering.map((m) => m.id),
        [1],
      )
      assert.lengthOf(sessions[0]?.attempts ?? [], 4)
      const confirmations = () =>
        beats.flatMap((b) => b.attempts[0]?.confirmed ?? [])
      assert.deepStrictEqual(confirmations(), [{ id: 2, way: 'during_turn' }])
      yield* comment(id, 'Later.')
      yield* redirectTask({ run, ...by, text: 'New.' })
      yield* untilTask(id, () => (sessions[0]?.messages.length ?? 0) >= 3)
      assert.deepStrictEqual(sessions[0]?.messages.slice(1), [
        'Comment from alice:\n\nAccepted.',
        `${pending}\n\nComment from alice:\n\nLater.\n\nRedirect from alice:\n\nNew.`,
      ])
      yield* untilTask(id, () => confirmations().length >= 4)
      assert.deepStrictEqual(confirmations(), [
        { id: 2, way: 'during_turn' },
        { id: 1, way: 'next_turn' },
        { id: 4, way: 'next_turn' },
        { id: 5, way: 'next_turn' },
      ])
      yield* beats.at(-1)?.settled ?? Effect.void
      assert.deepStrictEqual(
        (yield* readSteering({ task: id })).map((m) => m.state),
        ['delivered', 'delivered', 'removed', 'delivered', 'delivered'],
      )
    }),
  ),
)

it.effect(
  'a comment joining a silent restart proves there is work to interrupt',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run } = yield* asking()
        const insert = yield* Deferred.make<'insert' | 'reject' | 'cancel'>()
        const { sessions, beats } = yield* runWithFakes(
          (turn) =>
            turn === 1
              ? [
                  { type: 'idle', background: ['build'], after: 3000 },
                  { type: 'hang' },
                ]
              : [{ type: 'hang' }],
          {
            injectMidTurn: true,
            harness: {
              delivery: (_, text) =>
                text.endsWith('Pending.') ? { insert } : {},
            },
          },
        )
        yield* untilTask(id, () => sessions[0]?.messages.length === 1)
        yield* comment(id, 'Pending.')
        yield* untilTask(id, () => sessions[0]?.attempts.length === 2)
        yield* redirectTask({
          run,
          task: id,
          actor: alice,
          writer: 'person',
          text: 'Change.',
        })
        yield* untilTask(id, () => beats.some((b) => b.steering.length === 2))
        yield* TestClock.adjust(3500)
        yield* Deferred.succeed(insert, 'insert')
        yield* untilTask(id, () => sessions[0]?.messages.length === 3)
        assert.strictEqual(sessions[0]?.interrupts, 1)
        assert.deepStrictEqual(sessions[0]?.joined, [
          'Comment from alice:\n\nPending.',
        ])
      }),
    ),
)

it.effect.each([false, true])(
  'a restart during drain cannot take comments held for the redirect (stuck: %s)',
  (stuck) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run } = yield* asking()
        const tools = yield* Deferred.make<EngineTools>()
        const release = yield* Deferred.make<void>()
        const insert = yield* Deferred.make<'insert' | 'reject' | 'cancel'>()
        const { sessions, beats } = yield* runWithFakes(
          (turn) =>
            turn === 1
              ? [
                  { type: 'idle', background: ['build'], after: 5000 },
                  { type: 'say', text: 'Restart.' },
                  { type: stuck ? 'stuck' : 'hang' },
                ]
              : [{ type: 'hang' }],
          {
            injectMidTurn: true,
            harness: {
              delivery: (_, text) =>
                text.endsWith('Pending.') ? { insert } : {},
            },
            adapter: (base) => ({
              ...base,
              start: (spec) =>
                Effect.andThen(
                  Deferred.succeed(tools, spec.tools),
                  base.start(spec),
                ),
            }),
            replyAfter: Deferred.await(release),
          },
        )
        yield* untilTask(id, () => sessions[0]?.messages.length === 1)
        yield* comment(id, 'Pending.')
        yield* untilTask(id, () => sessions[0]?.attempts.length === 2)
        yield* comment(id, 'Held.')
        // Only calls accepted before the redirect can hold up the drain.
        yield* Effect.forkChild(
          (yield* Deferred.await(tools)).call(submit.name, submit.args),
          { startImmediately: true },
        )
        yield* redirectTask({
          run,
          task: id,
          actor: alice,
          writer: 'person',
          text: 'Change.',
        })
        yield* untilTask(id, () => beats.some((b) => b.steering.length === 3))
        yield* Deferred.succeed(insert, 'cancel')
        yield* TestClock.adjust(5500)
        assert.lengthOf(sessions[0]?.attempts ?? [], 2)
        assert.strictEqual(sessions[0]?.interrupts, 1)
        if (stuck) {
          yield* TestClock.adjust(15000)
          assert.isTrue(sessions[0]?.ended)
          assert.lengthOf(sessions[0]?.attempts ?? [], 2)
          yield* Deferred.succeed(release, undefined)
          yield* untilTask(id, () => sessions.length === 2)
          return
        }
        yield* Deferred.succeed(release, undefined)
        yield* untilTask(id, () => (sessions[0]?.messages.length ?? 0) > 1)
        assert.strictEqual(
          sessions[0]?.messages[1],
          'Comment from alice:\n\nPending.\n\nComment from alice:\n\nHeld.\n\nRedirect from alice:\n\nChange.',
        )
        assert.strictEqual(sessions[0]?.interrupts, 1)
        assert.isEmpty(sessions[0]?.joined ?? [])
        assert.lengthOf(sessions[0]?.attempts ?? [], 3)
        yield* untilTask(id, () =>
          beats.some((b) => b.attempts[0]?.confirmed?.length === 3),
        )
        assert.deepStrictEqual(
          beats.flatMap((b) => b.attempts[0]?.confirmed ?? []),
          [
            { id: 1, way: 'next_turn' },
            { id: 2, way: 'next_turn' },
            { id: 3, way: 'next_turn' },
          ],
        )
      }),
    ),
)

it.effect('a pending idle comment needs no interrupt before cancellation', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, run } = yield* asking()
      const insert = yield* Deferred.make<'insert' | 'reject' | 'cancel'>()
      const { sessions, beats } = yield* runWithFakes(
        (turn) =>
          turn === 1
            ? [{ type: 'idle', background: ['build'] }]
            : [{ type: 'hang' }],
        {
          harness: {
            delivery: (_, text) =>
              text.endsWith('Pending.') ? { insert } : {},
          },
        },
      )
      yield* untilTask(id, () => sessions[0]?.messages.length === 1)
      yield* comment(id, 'Pending.')
      yield* untilTask(id, () => sessions[0]?.attempts.length === 2)
      yield* redirectTask({
        run,
        task: id,
        actor: alice,
        writer: 'person',
        text: 'Change.',
      })
      yield* untilTask(id, () => beats.some((b) => b.steering.length === 2))
      yield* TestClock.adjust(500)
      assert.strictEqual(sessions[0]?.interrupts, 0)
      yield* Deferred.succeed(insert, 'cancel')
      yield* untilTask(id, () => sessions[0]?.messages.length === 2)
      assert.strictEqual(sessions[0]?.interrupts, 0)
      assert.strictEqual(
        sessions[0]?.messages[1],
        'Comment from alice:\n\nPending.\n\nRedirect from alice:\n\nChange.',
      )
    }),
  ),
)

it.effect.each(['insert', 'late', 'tool', 'silent', 'reject'])(
  'a redirect during a first prompt with a pending comment: %s',
  (outcome) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run } = yield* asking()
        const reply = yield* Deferred.make<void>()
        const insert = yield* Deferred.make<'insert' | 'reject' | 'cancel'>()
        const { sessions, sandboxes, beats } = yield* runWithFakes(
          outcome === 'silent'
            ? [{ type: 'hang' }]
            : outcome === 'tool'
              ? [submit, { type: 'hang' }]
              : [{ type: 'say', text: 'Started.' }, { type: 'hang' }],
          {
            answer: () => ({ takes: 3000 }),
            harness: {
              delivery: (_, text) =>
                text.endsWith('Pending.') ? { insert, reply } : {},
            },
          },
        )
        yield* untilTask(id, () => sandboxes.length > 0)
        yield* comment(id, 'Pending.')
        yield* untilTask(id, () => sessions[0]?.attempts.length === 1)
        assert.isTrue(sessions[0]?.attempts[0]?.message.endsWith('Pending.'))
        if (outcome === 'insert') {
          yield* Deferred.succeed(insert, 'insert')
          yield* untilTask(id, () => sessions[0]?.messages.length === 1)
        }
        yield* redirectTask({
          run,
          task: id,
          actor: alice,
          writer: 'person',
          text: 'Change.',
        })
        yield* untilTask(id, () => beats.some((b) => b.steering.length === 2))
        yield* TestClock.adjust(1000)
        assert.lengthOf(sessions[0]?.attempts ?? [], 1)
        if (outcome !== 'insert') assert.strictEqual(sessions[0]?.interrupts, 0)
        if (outcome === 'reject') {
          yield* Deferred.succeed(insert, 'reject')
          yield* untilTask(id, (t) => t.runs[run]?.state === 'queued')
          assert.deepInclude(
            (yield* eventsOf(id)).find((e) => e.type === 'run.retried')
              ?.payload,
            { reason: 'could_not_run' },
          )
          assert.isEmpty(sessions[0]?.messages ?? [])
          return
        }
        if (outcome !== 'insert') {
          yield* Deferred.succeed(insert, 'insert')
          yield* TestClock.adjust(1000)
        }
        assert.strictEqual(
          sessions[0]?.interrupts,
          outcome === 'silent' ? 0 : 1,
        )
        yield* Deferred.succeed(reply, undefined)
        yield* untilTask(id, () => sessions[0]?.messages.length === 2)
        assert.strictEqual(sessions[0]?.interrupts, 1)
        assert.strictEqual(
          sessions[0]?.messages[1],
          'Redirect from alice:\n\nChange.',
        )
      }),
    ),
)

it.effect.each(['hang', 'end'])(
  'a redirect interrupts only live work when a comment starts a turn after idle: %s',
  (restart) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run } = yield* asking()
        const insert = yield* Deferred.make<'insert' | 'reject' | 'cancel'>()
        const reply = yield* Deferred.make<void>()
        const { sessions } = yield* runWithFakes(
          (turn) => (turn === 2 && restart === 'end' ? [] : [{ type: 'hang' }]),
          {
            injectMidTurn: true,
            harness: {
              delivery: (_, text) =>
                text.endsWith('Pending.') ? { insert, reply } : {},
            },
          },
        )
        yield* untilTask(id, () => sessions[0]?.messages.length === 1)
        yield* comment(id, 'Pending.')
        yield* untilTask(id, () => sessions[0]?.attempts.length === 2)
        yield* redirectTask({
          run,
          task: id,
          actor: alice,
          writer: 'person',
          text: 'Change.',
        })
        yield* untilTask(id, () => sessions[0]?.interrupts === 1)
        yield* TestClock.adjust(1000)
        yield* Deferred.succeed(insert, 'insert')
        if (restart === 'end') yield* TestClock.adjust(500)
        yield* Deferred.succeed(reply, undefined)
        yield* TestClock.adjust(2000)
        assert.strictEqual(sessions[0]?.interrupts, restart === 'end' ? 1 : 2)
        assert.lengthOf(sessions[0]?.messages ?? [], 3)
        assert.isEmpty(sessions[0]?.joined ?? [])
      }),
    ),
)

it.effect(
  'loss after redirect insertion recovers only surviving thread context',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run } = yield* asking()
        const reply = yield* Deferred.make<void>()
        const resume = yield* Deferred.make<void>()
        const form = yield* inProcess
        let released = false
        const { sessions, beats } = yield* runWithFakes(
          (turn) =>
            turn === 2
              ? [{ type: 'break', reason: 'harness_gone' }]
              : [{ type: 'hang' }],
          {
            places: 1,
            harness: {
              delivery: (_, text) =>
                text.endsWith('Change direction.') ? { reply } : {},
            },
            overrides: {
              claim: (input) =>
                released
                  ? Effect.andThen(Deferred.await(resume), form.claim(input))
                  : form.claim(input),
              giveBack: (input) => {
                released = true
                return form.giveBack(input)
              },
            },
          },
        )
        yield* untilTask(id, () => sessions[0]?.messages.length === 1)
        yield* comment(id, 'Keep the tests.')
        yield* comment(id, 'Discard this note.')
        yield* redirectTask({
          run,
          task: id,
          actor: alice,
          writer: 'person',
          text: 'Change direction.',
        })
        const ended = yield* untilTask(
          id,
          (t) => t.runs[run]?.state !== 'running',
        )
        assert.include(sessions[0]?.messages[1] ?? '', 'Change direction.')
        assert.strictEqual(ended.runs[run]?.giveBacks, 1)
        const messages = yield* readSteering({ task: id })
        yield* removePayload(
          id,
          messages[1]?.events[0] ?? '',
          'Removed note.',
          alice,
        )
        yield* Deferred.succeed(resume, undefined)
        yield* untilTask(
          id,
          () =>
            sessions[1]?.messages.length === 1 &&
            beats.some((b) => b.attempts[0]?.attempt === 2),
        )
        yield* Deferred.succeed(reply, undefined)
        const prompt = sessions[1]?.messages[0] ?? ''
        assert.match(prompt, /Keep the tests\.[\s\S]*Change direction\./)
        assert.notInclude(prompt, 'Discard this note.')
        assert.isEmpty(
          beats
            .filter((b) => b.attempts[0]?.attempt === 2)
            .flatMap((b) => b.steering),
        )
        assert.deepStrictEqual(
          (yield* readSteering({ task: id })).map((m) => m.state),
          [
            'unconfirmed_at_attempt_end',
            'removed',
            'unconfirmed_at_attempt_end',
          ],
        )
      }),
    ),
)

it.effect.each([false, true])(
  'a repeated cancellation and idle share the redirect deadline (reply: %s)',
  (answers) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run } = yield* asking()
        const reply = yield* Deferred.make<void>()
        const started = yield* Deferred.make<number>()
        const waitMs = 15000
        const retryMs = 2000
        let cleanups = 0
        const { sessions } = yield* runWithFakes(
          (turn) => {
            if (turn === 1) return [{ type: 'hang' }]
            if (turn === 2)
              return answers
                ? [{ type: 'wait', duration: waitMs - retryMs - 2 }]
                : []
            return [{ type: 'wait', duration: 2000 }, submit]
          },
          {
            cleanup: Effect.sync(() => {
              cleanups++
            }),
            harness: {
              delivery: (_, text) =>
                text.endsWith('Turn around.') ? { reply } : {},
            },
            adapter: (base) => ({
              ...base,
              start: (spec) =>
                Effect.map(base.start(spec), (session) => ({
                  ...session,
                  interrupt: () =>
                    Effect.gen(function* () {
                      // Simulate a missed cancellation by forwarding only the retry.
                      yield* Deferred.succeed(
                        started,
                        yield* Clock.currentTimeMillis,
                      )
                      yield* Effect.sleep(retryMs)
                      yield* session.interrupt()
                    }),
                })),
            }),
          },
        )
        yield* untilTask(id, () => sessions[0]?.messages.length === 1)
        yield* redirectTask({
          run,
          task: id,
          actor: alice,
          writer: 'person',
          text: 'Turn around.',
        })
        yield* untilTask(id, () => sessions[0]?.messages.length === 2)
        const deadline = (yield* Deferred.await(started)) + waitMs
        yield* TestClock.adjust(deadline - (yield* Clock.currentTimeMillis) - 1)
        assert.isFalse(sessions[0]?.ended)
        if (answers) yield* Deferred.succeed(reply, undefined)
        yield* TestClock.adjust(1)
        assert.strictEqual(sessions[0]?.ended, !answers)
        yield* untilTask(id, (t) =>
          answers ? t.state === 'finished' : sessions.length === 2,
        )
        assert.lengthOf(sessions, answers ? 1 : 2)
        assert.strictEqual(cleanups, 1)
        const events = yield* eventsOf(id)
        assert.lengthOf(
          events.filter((e) => e.type === 'run.released'),
          answers ? 0 : 1,
        )
        assert.lengthOf(
          events.filter(
            (e) =>
              e.type === 'harness.notice' &&
              JSON.stringify(e.payload).includes('confirm the redirect'),
          ),
          answers ? 0 : 1,
        )
        assert.strictEqual(
          (yield* readSteering({ task: id }))[0]?.state,
          answers ? 'delivered' : 'unconfirmed_at_attempt_end',
        )
      }),
    ),
)

it.effect('a lost lease fences the old redirect receipt and report', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, run } = yield* asking()
      const form = yield* inProcess
      const reply = yield* Deferred.make<void>()
      const online = yield* Deferred.make<void>()
      let offered = false
      const { sessions, sandboxes } = yield* runWithFakes([{ type: 'hang' }], {
        places: 1,
        harness: {
          delivery: (_, text) =>
            text.endsWith('Switch ports.') ? { reply } : {},
        },
        overrides: {
          heartbeat: (beat) =>
            offered
              ? Effect.andThen(Deferred.await(online), form.heartbeat(beat))
              : Effect.tap(form.heartbeat(beat), (replies) => {
                  if (!replies.some((r) => r.alive && r.steering.length))
                    return Effect.void
                  offered = true
                  // The offer reaches the runner near the end of its lease.
                  return Effect.sleep(55000)
                }),
        },
      })
      yield* untilTask(id, () => sessions[0]?.messages.length === 1)
      yield* redirectTask({
        run,
        task: id,
        actor: alice,
        writer: 'person',
        text: 'Switch ports.',
      })
      yield* untilTask(id, () => offered)
      yield* passing('55 seconds')
      assert.include(sessions[0]?.messages[1] ?? '', 'Switch ports.')
      yield* passing('10 seconds')
      const replacement = yield* claimed
      assert.deepInclude(replacement, { run, attempt: 2 })
      const before = yield* eventsOf(id)
      yield* Deferred.succeed(online, undefined)
      yield* untilTask(id, () => !!sandboxes[0]?.ended)
      assert.isTrue(sessions[0]?.ended)
      yield* Deferred.succeed(reply, undefined)
      const old = { run, attempt: 1 }
      assert.deepStrictEqual(
        yield* heartbeat({
          attempts: [
            { ...old, activeMs: 1, confirmed: [{ id: 1, way: 'next_turn' }] },
          ],
        }),
        [{ ...old, alive: false, why: 'superseded' }],
      )
      assert.deepInclude(
        yield* Effect.flip(report(old, { state: 'succeeded' })),
        { why: 'superseded' },
      )
      assert.deepStrictEqual(yield* eventsOf(id), before)
      assert.strictEqual(
        (yield* readSteering({ task: id }))[0]?.state,
        'unconfirmed_at_attempt_end',
      )
    }),
  ),
)

it.effect.each(['timeout', 'loss', 'early loss'])(
  'a redirect with an uncertain comment gives the run back on %s',
  (failure) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run } = yield* asking()
        const reply = yield* Deferred.make<void>()
        const broken = Effect.fail(
          new HarnessError({
            reason: 'protocol',
            message: 'Unreadable reply.',
            cause: undefined,
          }),
        )
        const { sessions } = yield* runWithFakes([{ type: 'hang' }], {
          injectMidTurn: true,
          harness: {
            delivery: (_, text) => (text.endsWith('Pending.') ? { reply } : {}),
          },
          adapter: (base) => ({
            ...base,
            start: (spec) =>
              Effect.map(base.start(spec), (session) => ({
                ...session,
                send: (text, key) =>
                  failure === 'early loss' && text.endsWith('Pending.')
                    ? broken
                    : session.send(text, key),
                events: Stream.tap(session.events, (event) =>
                  failure === 'loss' && event.type === 'turn_end'
                    ? broken
                    : Effect.void,
                ),
              })),
          }),
        })
        // Early loss needs the first heartbeat to offer both messages.
        // A comment alone can fail before the runner sees the redirect.
        yield* untilTask(
          id,
          () => sessions[0]?.messages.length === 1,
          failure === 'early loss' ? 'hold' : 'advance',
        )
        yield* comment(id, 'Pending.')
        if (failure !== 'early loss')
          yield* untilTask(id, () => sessions[0]?.joined.length === 1)
        yield* redirectTask({
          run,
          task: id,
          actor: alice,
          writer: 'person',
          text: 'Change.',
        })
        if (failure === 'timeout') {
          yield* untilTask(id, () => sessions[0]?.interrupts === 1)
          yield* TestClock.adjust(14500)
          assert.isFalse(sessions[0]?.ended)
          yield* TestClock.adjust(600)
        } else {
          // The fake records the interrupt before the reader sees the loss.
          const start = yield* Clock.currentTimeMillis
          yield* untilTask(id, () => !!sessions[0]?.ended)
          assert.isBelow((yield* Clock.currentTimeMillis) - start, 15000)
          if (failure === 'loss') assert.strictEqual(sessions[0]?.interrupts, 1)
        }
        assert.isTrue(sessions[0]?.ended)
        yield* Deferred.succeed(reply, undefined)
        yield* untilTask(id, () => sessions.length === 2)
        assert.lengthOf(
          sessions[0]?.attempts ?? [],
          failure === 'early loss' ? 1 : 2,
        )
        assert.isEmpty(
          (yield* eventsOf(id)).filter((e) => e.type === 'steering.delivered'),
        )
      }),
    ),
)

it.effect.each([
  { first: 'idle', offset: 800 },
  { first: 'idle', offset: 900 },
  { first: 'idle', offset: 950 },
  { first: 'idle split', offset: 900 },
  { first: 'receipt', offset: 900 },
] as const)(
  'a redirect interrupts a pending comment and waits for both replies ($first first, $offset ms offset)',
  ({ first, offset }) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run } = yield* asking()
        const idle = yield* Deferred.make<void>()
        const reply = yield* Deferred.make<void>()
        const tools = yield* Deferred.make<EngineTools>()
        const insert = yield* Deferred.make<'insert' | 'reject' | 'cancel'>()
        const inserted = first !== 'receipt'
        const { sessions, beats } = yield* runWithFakes(
          (turn) =>
            turn < 3
              ? [{ type: 'hang' }]
              : [{ type: 'wait', duration: 3000 }, submit],
          {
            injectMidTurn: true,
            harness: {
              delivery: (_, text) =>
                text.endsWith('First.')
                  ? inserted
                    ? { reply }
                    : { insert }
                  : {},
            },
            adapter: (base) => ({
              ...base,
              start: (spec) =>
                Effect.map(
                  Effect.andThen(
                    Deferred.succeed(tools, spec.tools),
                    base.start(spec),
                  ),
                  (session) => ({
                    ...session,
                    events: Stream.tap(session.events, (event) =>
                      event.type === 'turn_end'
                        ? Deferred.await(idle)
                        : Effect.void,
                    ),
                  }),
                ),
            }),
          },
        )
        yield* untilTask(id, () => sessions[0]?.messages.length === 1, 'hold')
        yield* comment(id, 'First.')
        yield* TestClock.adjust(1000)
        yield* untilTask(id, () => sessions[0]?.attempts.length === 2, 'hold')
        yield* beats.at(-1)?.settled ?? Effect.void
        // End the 100 ms interrupt check before, on or after a heartbeat.
        yield* TestClock.adjust(offset)
        yield* comment(id, 'Second.')
        const by = { task: id, actor: alice, writer: 'person' } as const
        // The first redirect starts a 15-second deadline. Hold the clock
        // while Postgres returns each heartbeat, including the split offer.
        // The interrupt check can start a heartbeat before its offer arrives.
        let next = beats.length
        const nextBeat = Effect.fnUntraced(function* (messages: number) {
          if (!beats[next]) yield* TestClock.adjust(1000)
          yield* untilTask(
            id,
            () => beats[next]?.steering.length === messages,
            'hold',
          )
          next++
        })
        yield* redirectTask({ run, ...by, text: 'Change.' })
        if (first === 'idle split') yield* nextBeat(3)
        yield* redirectTask({ run, ...by, text: 'Again.' })
        yield* nextBeat(4)
        assert.strictEqual(
          beats.some((b) => b.steering.length === 3),
          first === 'idle split',
        )
        yield* TestClock.adjust(100)
        assert.strictEqual(beats.length, offset < 900 ? next : next + 1)
        assert.strictEqual(sessions[0]?.interrupts, 1)
        if (inserted) yield* Deferred.succeed(idle, undefined)
        else yield* Deferred.succeed(insert, 'cancel')
        const deadline = (yield* Clock.currentTimeMillis) + 11000
        while ((beats.at(-1)?.at ?? 0) < deadline) yield* nextBeat(4)
        assert.lengthOf(sessions[0]?.attempts ?? [], 2)
        if (inserted) {
          const late = yield* (yield* Deferred.await(tools)).call(
            submit.name,
            submit.args,
          )
          assert.deepInclude(late, { ok: false, fault: 'redirect_pending' })
          assert.strictEqual(sessions[0]?.interrupts, 1)
          yield* Deferred.succeed(reply, undefined)
        } else yield* Deferred.succeed(idle, undefined)
        yield* untilTask(id, (t) => t.state === 'finished')
        assert.isEmpty(yield* notices(id))
        assert.lengthOf(sessions, 1)
        assert.strictEqual(sessions[0]?.interrupts, 2)
        const one = 'Comment from alice:\n\nFirst.'
        const two =
          'Comment from alice:\n\nSecond.\n\nRedirect from alice:\n\nChange.'
        assert.deepStrictEqual(sessions[0]?.messages.slice(1), [
          ...(inserted ? [one, two] : [`${one}\n\n${two}`]),
          'Redirect from alice:\n\nAgain.',
        ])
        assert.deepStrictEqual(
          (yield* eventsOf(id))
            .filter((e) => e.type === 'steering.delivered')
            .flatMap((e) => (e.payload as { messages: unknown[] }).messages),
          [
            {
              id: 1,
              kind: 'comment',
              way: inserted ? 'during_turn' : 'next_turn',
            },
            { id: 2, kind: 'comment', way: 'next_turn' },
            { id: 3, kind: 'redirect', way: 'next_turn' },
            { id: 4, kind: 'redirect', way: 'next_turn' },
          ],
        )
      }),
    ),
)

it.effect(
  'a repeated redirect waits for the interrupted turn once and confirms again',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run } = yield* asking()
        const form = yield* inProcess
        let repeat = true
        const { sessions, beats } = yield* runWithFakes(
          (turn) =>
            turn === 1
              ? [{ type: 'hang' }]
              : [{ type: 'wait', duration: 4000 }, submit],
          {
            adapter: (base) => ({
              ...base,
              start: (spec) =>
                Effect.map(base.start(spec), (session) => ({
                  ...session,
                  events: Stream.tap(session.events, (event) =>
                    event.type === 'turn_end' && event.reason === 'cancelled'
                      ? Effect.sleep(2000)
                      : Effect.void,
                  ),
                })),
            }),
            overrides: {
              heartbeat: (beat) => {
                if (repeat && beat.attempts[0]?.confirmed?.length) {
                  repeat = false
                  return form.heartbeat({
                    attempts: beat.attempts.map((a) => ({
                      ...a,
                      confirmed: [],
                    })),
                  })
                }
                return form.heartbeat(beat)
              },
            },
          },
        )
        yield* untilTask(id, () => sessions[0]?.messages.length === 1)
        yield* redirectTask({
          run,
          task: id,
          writer: 'person',
          actor: alice,
          text: 'Change direction.',
        })
        yield* untilTask(id, () => sessions[0]?.interrupts === 1)
        yield* TestClock.adjust(1000)
        assert.lengthOf(sessions[0]?.messages ?? [], 1)
        const done = yield* untilTask(id, (t) => t.state === 'finished')
        assert.strictEqual(done.runs[run]?.state, 'succeeded')
        assert.strictEqual(sessions[0]?.interrupts, 1)
        assert.lengthOf(sessions[0]?.messages ?? [], 2)
        assert.deepStrictEqual(
          beats.flatMap((b) => b.attempts[0]?.confirmed ?? []),
          [
            { id: 1, way: 'next_turn' },
            { id: 1, way: 'next_turn' },
          ],
        )
        assert.lengthOf(
          (yield* eventsOf(id)).filter((e) => e.type === 'steering.delivered'),
          1,
        )
      }),
    ),
)

it.effect(
  'a redirect interrupts the reminder and replaces its kept result',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run } = yield* asking()
        const { sessions, beats } = yield* runWithFakes(
          (turn) => {
            if (turn === 2) return [submit, { type: 'hang' }]
            if (turn === 3) return [{ type: 'wait', duration: 3000 }]
            return turn === 4 ? [submit] : []
          },
          { injectMidTurn: true },
        )
        yield* untilTask(id, (t) => t.runs[run]?.result != null)
        yield* comment(id, 'Keep it small.')
        yield* redirectTask({
          run,
          task: id,
          writer: 'person',
          actor: alice,
          text: 'Start over.',
        })
        const task = yield* untilTask(id, (t) => t.state === 'finished')
        assert.strictEqual(task.runs[run]?.state, 'succeeded')
        assert.lengthOf(sessions, 1)
        assert.strictEqual(sessions[0]?.interrupts, 1)
        assert.deepStrictEqual(sessions[0]?.joined, [])
        const messages = sessions[0]?.messages
        assert.lengthOf(messages ?? [], 4)
        assert.strictEqual(
          messages?.[2],
          'Comment from alice:\n\nKeep it small.\n\nRedirect from alice:\n\nStart over.',
        )
        assert.strictEqual(messages?.[3], messages?.[1])
        assert.isTrue(beats.some((b) => b.steering.length === 2))
        assert.deepStrictEqual(
          (yield* eventsOf(id)).find((e) => e.type === 'steering.delivered')
            ?.payload,
          {
            messages: [
              { id: 1, kind: 'comment', way: 'next_turn' },
              { id: 2, kind: 'redirect', way: 'next_turn' },
            ],
          },
        )
      }),
    ),
)

it.effect(
  'comments join a turn one receipt at a time and stop at a kept result',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const task = yield* asking()
        const { id, run } = task
        const reply = yield* Deferred.make<void>()
        const { sessions, beats, beat, received, state, finished } =
          yield* runDelivery(
            task,
            [
              { type: 'wait', duration: 6000 },
              submit,
              { type: 'wait', duration: 3000 },
            ],
            {
              injectMidTurn: true,
              hold: (n) => (n === 2 ? Deferred.await(reply) : Effect.void),
            },
          )
        yield* received(1)
        yield* comment(id, 'First.')
        yield* comment(id, 'Second.')
        assert.deepStrictEqual(
          (yield* beat).steering.map((m) => m.id),
          [1, 2],
        )
        yield* received(2, 'during_turn')
        yield* beat
        assert.deepStrictEqual(sessions[0]?.messages.slice(1), [
          'Comment from alice:\n\nFirst.',
        ])
        assert.isEmpty(beats.flatMap((b) => b.attempts[0]?.confirmed ?? []))
        yield* Deferred.succeed(reply, undefined)
        yield* received(3, 'during_turn')
        yield* TestClock.adjust(4000)
        yield* state('result')
        yield* comment(id, 'Later.')
        assert.deepStrictEqual(
          (yield* beat).steering.map((m) => m.id),
          [3],
        )
        yield* TestClock.adjust(3000)
        const done = yield* finished
        assert.strictEqual(done.runs[run]?.state, 'succeeded')
        assert.deepStrictEqual(sessions[0]?.joined, [
          'Comment from alice:\n\nFirst.',
          'Comment from alice:\n\nSecond.',
        ])
        assert.deepStrictEqual(
          (yield* eventsOf(id))
            .filter((e) => e.type === 'steering.delivered')
            .map((e) => e.payload),
          [
            {
              messages: [
                { id: 1, kind: 'comment', way: 'during_turn' },
                { id: 2, kind: 'comment', way: 'during_turn' },
              ],
            },
          ],
        )
      }),
    ),
)

const cancelled = { type: 'stop', reason: 'cancelled' } as const
it.effect.each([
  { step: ask, redirect: true },
  { step: submit, redirect: true },
  { step: cancelled, redirect: true },
  { step: cancelled, redirect: false },
])(
  'a pending comment after $step (redirect: $redirect)',
  ({ step, redirect }) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run, waiting } = yield* asking('4s')
        const reply = yield* Deferred.make<void>()
        const { sessions, beats } = yield* runWithFakes(
          (turn) =>
            turn === 1
              ? [{ type: 'wait', duration: 4000 }, step]
              : [{ type: 'hang' }],
          {
            injectMidTurn: true,
            harness: {
              delivery: (_, text) =>
                text.endsWith('Pending.') ? { reply } : {},
            },
          },
        )
        yield* untilTask(id, () => sessions[0]?.messages.length === 1)
        yield* comment(id, 'Pending.')
        yield* untilTask(id, () => sessions[0]?.joined.length === 1)
        if (step === ask) yield* waiting
        else if (step === submit)
          yield* untilTask(id, (t) => !!t.runs[run]?.result)
        else yield* TestClock.adjust(4000)
        yield* TestClock.adjust(500)
        assert.isFalse(sessions[0]?.ended)
        if (!redirect) {
          yield* Deferred.succeed(reply, undefined)
          const task = yield* untilTask(
            id,
            (t) => t.runs[run]?.state === 'failed',
          )
          assert.strictEqual(task.reason, 'run_failed:harness_error')
          assert.lengthOf(sessions[0]?.messages ?? [], 2)
          assert.strictEqual(sessions[0]?.interrupts, 0)
          return
        }
        yield* redirectTask({
          run,
          task: id,
          actor: alice,
          writer: 'person',
          text: 'Change.',
        })
        yield* untilTask(id, () =>
          beats.some((b) => b.steering.some((m) => m.kind === 'redirect')),
        )
        const active = beats.at(-1)?.attempts[0]?.activeMs ?? 0
        yield* TestClock.adjust(5000)
        const count = beats.length
        yield* untilTask(id, () => beats.length >= count + 2)
        assert.isFalse(sessions[0]?.ended)
        assert.isAtLeast(
          beats.at(-1)?.attempts[0]?.activeMs ?? 0,
          active + 4000,
        )
        yield* Deferred.succeed(reply, undefined)
        yield* TestClock.adjust(2000)
        assert.strictEqual(
          sessions[0]?.messages[2],
          'Redirect from alice:\n\nChange.',
        )
        assert.strictEqual(sessions[0]?.interrupts, 0)
        assert.isFalse(sessions[0]?.ended)
      }),
    ),
)

it.effect('a redirect bounds retrieval of a withdrawn comment receipt', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, run } = yield* asking()
      const insert = yield* Deferred.make<'insert' | 'reject' | 'cancel'>()
      const { sessions, beats } = yield* runWithFakes(
        [{ type: 'wait', duration: 3000 }, ask],
        {
          injectMidTurn: true,
          harness: {
            delivery: (_, text) =>
              text.endsWith('Pending.') ? { insert } : {},
          },
          adapter: (base) => ({
            ...base,
            start: (spec) =>
              Effect.map(base.start(spec), (session) => ({
                ...session,
                send: (text, key) =>
                  Effect.tap(session.send(text, key), (way) =>
                    way === 'not_delivered' ? Effect.never : Effect.void,
                  ),
              })),
          }),
        },
      )
      yield* untilTask(id, () => sessions[0]?.messages.length === 1)
      yield* comment(id, 'Pending.')
      yield* untilTask(id, () => sessions[0]?.attempts.length === 3)
      assert.strictEqual(
        sessions[0]?.attempts[1]?.key,
        sessions[0]?.attempts[2]?.key,
      )
      yield* redirectTask({
        run,
        task: id,
        actor: alice,
        writer: 'person',
        text: 'Change.',
      })
      yield* untilTask(id, () =>
        beats.some((b) => b.steering.some((m) => m.kind === 'redirect')),
      )
      yield* TestClock.adjust(15100)
      assert.isTrue(sessions[0]?.ended)
      yield* untilTask(id, () => sessions.length === 2)
      assert.isEmpty(
        (yield* eventsOf(id)).filter((e) => e.type === 'steering.delivered'),
      )
    }),
  ),
)

it.effect(
  'an accepted comment with a late receipt is not repeated with answers',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const task = yield* asking()
        const { id, answer } = task
        const message = 'Comment from alice:\n\nOnce.'
        const pending = yield* Deferred.make<void>()
        const idle = yield* Deferred.make<void>()
        const secondIdle = yield* Deferred.make<void>()
        const insert = yield* Deferred.make<'insert' | 'reject' | 'cancel'>()
        const reply = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const { sessions, offered, received, beat, state, finished } =
          yield* runDelivery(
            task,
            (turn) => (turn === 1 ? [ask] : turn === 2 ? [] : [submit]),
            {
              injectMidTurn: true,
              insertion: { message: 2, insert },
              hold: (n) => (n === 2 ? Deferred.await(reply) : Effect.void),
              adapter: (fake) => ({
                ...fake,
                start: (spec) => {
                  const tools: EngineTools = {
                    ...spec.tools,
                    call: Effect.fnUntraced(function* (name, args) {
                      if (name === ask.name) yield* Deferred.await(pending)
                      return yield* spec.tools.call(name, args)
                    }),
                  }
                  return Effect.map(
                    fake.start({ ...spec, tools }),
                    (session) => ({
                      ...session,
                      events: Stream.tap(session.events, (event) =>
                        event.type === 'turn_end'
                          ? Effect.andThen(
                              Deferred.succeed(
                                event.delivered === 1 ? idle : secondIdle,
                                undefined,
                              ),
                              Deferred.await(release),
                            )
                          : Effect.void,
                      ),
                    }),
                  )
                },
              }),
            },
          )
        yield* received(1)
        yield* comment(id, 'Once.')
        yield* beat
        yield* offered(2)
        assert.strictEqual(sessions[0]?.attempts[1]?.message, message)
        yield* Deferred.succeed(pending, undefined)
        yield* state('waiting')
        yield* Deferred.await(idle)
        yield* Deferred.succeed(insert, 'insert')
        yield* received(2)
        yield* Deferred.succeed(release, undefined)
        yield* Deferred.await(secondIdle)
        yield* Deferred.succeed(reply, undefined)
        yield* answer
        yield* beat
        yield* finished
        assert.lengthOf(sessions[0]?.messages ?? [], 3)
        assert.include(sessions[0]?.messages[2], '8080.')
        assert.notInclude(sessions[0]?.messages[2], 'Once.')
        // The comment started a separate turn before the reader saw the first idle.
        const turns = (yield* Metric.snapshot).filter(
          (m) => m.attributes?.operation === 'turn',
        )
        assert.lengthOf(turns, 1)
        assert.strictEqual(turns[0]?.attributes?.outcome, 'success')
        assert.deepInclude(turns[0]?.state, { count: 3 })
      }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
    ),
)

it.effect.each(['offered', 'sending'] as const)(
  'a comment %s across a question waits for the answers',
  (when) =>
    withStore(() =>
      Effect.gen(function* () {
        const task = yield* asking()
        const { id, answer } = task
        const form = yield* inProcess
        const release = yield* Deferred.make<void>()
        const insert = yield* Deferred.make<'insert' | 'reject' | 'cancel'>()
        const { sessions, received, offered, beat, state, finished } =
          yield* runDelivery(
            task,
            (turn) =>
              turn === 1 ? [{ type: 'wait', duration: 3000 }, ask] : [submit],
            {
              injectMidTurn: true,
              insertion:
                when === 'sending' ? { message: 2, insert } : undefined,
              overrides: {
                callTool: (input) =>
                  Effect.tap(form.callTool(input), () =>
                    input.tool === 'ask'
                      ? Deferred.await(release)
                      : Effect.void,
                  ),
              },
            },
          )
        yield* received(1)
        if (when === 'sending') {
          yield* comment(id, 'Wait.')
          yield* beat
          yield* offered(2)
        }
        yield* TestClock.adjust(when === 'sending' ? 2000 : 3000)
        yield* state('waiting')
        if (when === 'offered') yield* comment(id, 'Wait.')
        assert.deepStrictEqual(
          (yield* beat).steering.map((m) => m.id),
          [1],
        )
        yield* Deferred.succeed(release, undefined)
        if (when === 'sending') yield* received(2, 'not_delivered')
        yield* Deferred.succeed(insert, 'insert')
        yield* beat
        assert.lengthOf(sessions[0]?.messages ?? [], 1)
        yield* answer
        yield* beat
        yield* finished
        assert.match(
          sessions[0]?.messages[1] ?? '',
          /^Comment from alice:\n\nWait\.\n\n[\s\S]+8080\./,
        )
      }),
    ),
)

it.effect('a comment replaces a reminder still waiting for insertion', () =>
  withStore(() =>
    Effect.gen(function* () {
      const task = yield* asking()
      const { id, run } = task
      const insert = yield* Deferred.make<'insert' | 'reject' | 'cancel'>()
      const { sessions, offered, beat, finished } = yield* runDelivery(
        task,
        (turn) => (turn === 3 ? [submit] : []),
        {
          injectMidTurn: true,
          insertion: { message: 2, insert },
        },
      )
      yield* offered(2)
      yield* comment(id, 'Instead.')
      yield* beat
      const done = yield* finished
      assert.strictEqual(done.runs[run]?.state, 'succeeded')
      assert.strictEqual(
        sessions[0]?.messages[1],
        'Comment from alice:\n\nInstead.',
      )
      assert.lengthOf(sessions[0]?.messages ?? [], 3)
    }),
  ),
)

it.effect.each([0, 5000])(
  'a comment joins the reminder before a redirect with a %i ms receipt',
  (ackDelay) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run } = yield* asking()
        const { sessions, beats } = yield* runWithFakes(
          (turn) => (turn === 1 ? [] : [{ type: 'hang' }]),
          { injectMidTurn: true, ackDelay },
        )
        yield* untilTask(id, () => sessions[0]?.messages.length === 2, 'hold')
        yield* comment(id, 'Before.')
        yield* redirectTask({
          run,
          task: id,
          actor: alice,
          writer: 'person',
          text: 'Stop.',
        })
        yield* comment(id, 'After.')
        yield* TestClock.adjust(1000)
        yield* untilTask(
          id,
          () => beats.some((b) => b.steering.length === 3),
          'hold',
        )
        const offered = yield* Clock.currentTimeMillis
        yield* untilTask(
          id,
          () => (sessions[0]?.messages.length ?? 0) >= 4,
          'hold',
        )
        yield* beats.at(-1)?.settled ?? Effect.void
        yield* TestClock.adjust(1000)
        const confirmation = beats.find((b) =>
          b.attempts[0]?.confirmed?.some((m) => m.id === 1),
        )
        assert.isDefined(confirmation)
        assert.isBelow(confirmation.at - offered, 1500)

        // A catch-up heartbeat can bring the later comment into the same batch.
        const confirmed = () =>
          beats.flatMap((b) => b.attempts[0]?.confirmed ?? [])
        yield* untilTask(id, () => confirmed().length >= 3)
        const before = 'Comment from alice:\n\nBefore.'
        const after = 'Comment from alice:\n\nAfter.'
        assert.deepStrictEqual(sessions[0]?.messages.slice(2), [
          before,
          'Redirect from alice:\n\nStop.',
          after,
        ])
        assert.deepStrictEqual(sessions[0]?.joined, [before, after])
        assert.deepStrictEqual(confirmed(), [
          { id: 1, way: 'during_turn' },
          { id: 2, way: 'next_turn' },
          { id: 3, way: 'during_turn' },
        ])
      }),
    ),
)

it.effect(
  'a comment refused after the turn ends retries without confirming',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const task = yield* asking()
        const { id } = task
        const insert = yield* Deferred.make<'insert' | 'reject' | 'cancel'>()
        const { sessions, beat, offered, received, state } = yield* runDelivery(
          task,
          [{ type: 'wait', duration: 3000 }],
          {
            injectMidTurn: true,
            insertion: { message: 2, insert },
          },
        )
        yield* received(1)
        yield* comment(id, 'Continue.')
        yield* beat
        yield* offered(2)
        yield* TestClock.adjust(2000)
        yield* Deferred.succeed(insert, 'reject')
        yield* state('queued')
        const events = yield* eventsOf(id)
        assert.deepInclude(
          events.find((e) => e.type === 'run.retried')?.payload,
          { reason: 'could_not_run' },
        )
        assert.isFalse(events.some((e) => e.type === 'steering.delivered'))
        assert.isTrue(sessions[0]?.ended)
      }),
    ),
)

it.effect('a refusal ahead of the queued turn end also retries', () =>
  withStore(() =>
    Effect.gen(function* () {
      const task = yield* asking()
      const { id } = task
      const offered = yield* Deferred.make<string>()
      const ended = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const { sessions, received, beat, state } = yield* runDelivery(
        task,
        [{ ...permission, allow: [] }],
        {
          injectMidTurn: true,
          adapter: (fake) => ({
            ...fake,
            start: (spec) =>
              Effect.map(fake.start(spec), (session) => ({
                ...session,
                // Without the comment in flight, the reminder can be send two.
                decidePermission: (request, decision) =>
                  Effect.andThen(
                    Deferred.await(offered),
                    session.decidePermission(request, decision),
                  ),
                send: (text, key) =>
                  key.endsWith(':message:2')
                    ? Effect.gen(function* () {
                        yield* Deferred.succeed(offered, text)
                        yield* Deferred.await(ended)
                        return 'not_delivered' as const
                      })
                    : session.send(text, key),
                events: Stream.tap(session.events, (event) =>
                  event.type === 'turn_end'
                    ? Effect.andThen(
                        Deferred.succeed(ended, undefined),
                        Deferred.await(release),
                      )
                    : Effect.void,
                ),
              })),
          }),
        },
      )
      yield* received(1)
      yield* comment(id, 'Continue.')
      yield* beat
      yield* received(2, 'not_delivered')
      yield* Deferred.succeed(release, undefined)
      yield* state('queued')
      assert.lengthOf(sessions[0]?.messages ?? [], 1)
      assert.strictEqual(
        yield* Deferred.await(offered),
        'Comment from alice:\n\nContinue.',
      )
      const events = yield* eventsOf(id)
      assert.deepInclude(
        events.find((e) => e.type === 'run.retried')?.payload,
        { reason: 'could_not_run' },
      )
      assert.isFalse(events.some((e) => e.type === 'steering.delivered'))
    }),
  ),
)

it.effect.each([false, true])(
  'two turns can start before the reader sees the first idle (stream lost: %s)',
  (lost) =>
    withStore(() =>
      Effect.gen(function* () {
        const task = yield* asking()
        const { id } = task
        const release = yield* Deferred.make<void>()
        const { sessions, received, beat, state } = yield* runDelivery(
          task,
          (turn) => (turn === 3 ? [{ type: 'stop', reason: 'quota' }] : []),
          {
            injectMidTurn: true,
            adapter: (fake) => ({
              ...fake,
              start: (spec) =>
                Effect.map(fake.start(spec), (session) => ({
                  ...session,
                  events: lost
                    ? Stream.drain(Stream.fromEffect(Deferred.await(release)))
                    : Stream.tap(session.events, () => Deferred.await(release)),
                })),
            }),
          },
        )
        yield* received(1)
        yield* comment(id, 'First.')
        yield* beat
        yield* received(2)
        yield* comment(id, 'Second.')
        yield* beat
        yield* received(3)
        assert.deepStrictEqual(sessions[0]?.joined, [])
        yield* Deferred.succeed(release, undefined)
        assert.strictEqual(
          (yield* state('over')).reason,
          lost ? 'run_failed:harness_protocol' : 'run_failed:quota',
        )
        const turns = (yield* Metric.snapshot).filter(
          (m) => m.attributes?.operation === 'turn',
        )
        assert.lengthOf(turns, 1)
        assert.strictEqual(
          turns[0]?.attributes?.outcome,
          lost ? 'incomplete' : 'success',
        )
        assert.deepInclude(turns[0]?.state, { count: 3 })
      }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
    ),
)

it.effect(
  'an answer that joins a restart gets no turn even with a late receipt',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run, answer } = yield* asking()
        let replied = false
        const { sessions } = yield* runWithFakes(
          [
            ask,
            { type: 'idle', background: ['build'], after: 100 },
            { type: 'wait', duration: 2500 },
            submit,
          ],
          {
            injectMidTurn: true,
            ackDelay: 4000,
            server: {
              open: (call) =>
                ToolServer.inProcess.open((name, args) =>
                  Effect.map(call(name, args), (reply) => {
                    if (name === 'ask') replied = true
                    return reply
                  }),
                ),
            },
          },
        )
        // The question commits before the harness can schedule its restart.
        yield* untilTask(
          id,
          (t) => replied && t.runs[run]?.state === 'waiting',
          'hold',
        )
        yield* TestClock.adjust(500)
        yield* answer
        // Wait for insertion on the first heartbeat, not the delayed receipt.
        yield* TestClock.adjust(500)
        yield* untilTask(id, () => sessions[0]?.messages.length === 2, 'hold')
        yield* untilTask(id, (task) => task.state === 'finished')
        assert.lengthOf(sessions[0]?.joined ?? [], 1)
        const turns = (yield* Metric.snapshot).filter(
          (m) => m.attributes?.operation === 'turn',
        )
        assert.lengthOf(turns, 1)
        assert.deepInclude(turns[0]?.state, { count: 1 })
      }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
    ),
)

it.effect(
  'a result on restart cancels a queued reminder without adding a turn',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const task = yield* asking()
        const insert = yield* Deferred.make<'insert' | 'reject' | 'cancel'>()
        const { sessions, offered, withdrawn, finished } = yield* runDelivery(
          task,
          [{ type: 'idle', background: [], after: 1000 }, submit],
          {
            insertion: { message: 2, insert },
          },
        )
        yield* offered(2)
        yield* TestClock.adjust(1000)
        yield* withdrawn(2)
        yield* finished
        assert.lengthOf(sessions[0]?.messages ?? [], 1)
        const turns = (yield* Metric.snapshot).filter(
          (m) => m.attributes?.operation === 'turn',
        )
        assert.lengthOf(turns, 1)
        assert.deepInclude(turns[0]?.state, { count: 1 })
      }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
    ),
)

it.effect('a refused mid-turn comment adds no turn or output sample', () =>
  withStore(() =>
    Effect.gen(function* () {
      const task = yield* asking()
      const insert = yield* Deferred.make<'insert' | 'reject' | 'cancel'>()
      const { received, beat, finished } = yield* runDelivery(
        task,
        [{ type: 'wait', duration: 3000 }, submit],
        {
          injectMidTurn: true,
          insertion: { message: 2, insert },
        },
      )
      yield* received(1)
      yield* comment(task.id, 'Refused.')
      yield* beat
      yield* Deferred.succeed(insert, 'reject')
      yield* received(2, 'not_delivered')
      yield* TestClock.adjust(2000)
      yield* finished
      const metrics = yield* Metric.snapshot
      for (const operation of ['turn', 'first_output']) {
        const samples = metrics.filter(
          (m) => m.attributes?.operation === operation,
        )
        assert.lengthOf(samples, 1)
        assert.deepInclude(samples[0]?.state, { count: 1 })
      }
    }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
  ),
)

it.effect('a refused comment gets no confirmation with the next one', () =>
  withStore(() =>
    Effect.gen(function* () {
      const task = yield* asking()
      const { id } = task
      const insert = yield* Deferred.make<'insert' | 'reject' | 'cancel'>()
      const release = yield* Deferred.make<void>()
      const { sessions, beat, received, offered, finished } =
        yield* runDelivery(task, [{ ...permission, allow: [submit] }], {
          // A result accepted before the steering reply stops mid-turn delivery.
          adapter: holdPermission((answer) =>
            Effect.andThen(Deferred.await(release), answer),
          ),
          insertion: { message: 2, insert },
          injectMidTurn: true,
        })
      yield* received(1)
      yield* comment(id, 'Refused.')
      yield* comment(id, 'Accepted.')
      yield* beat
      yield* offered(2)
      assert.strictEqual(
        sessions[0]?.attempts[1]?.message,
        'Comment from alice:\n\nRefused.',
      )
      yield* Deferred.succeed(insert, 'reject')
      yield* received(3, 'during_turn')
      yield* Deferred.succeed(release, undefined)
      yield* finished
      assert.lengthOf(sessions[0]?.attempts ?? [], 3)
      assert.deepStrictEqual(sessions[0]?.joined, [
        'Comment from alice:\n\nAccepted.',
      ])
      assert.deepStrictEqual(
        (yield* eventsOf(id))
          .filter((e) => e.type === 'steering.delivered')
          .map((e) => e.payload),
        [{ messages: [{ id: 2, kind: 'comment', way: 'during_turn' }] }],
      )
    }),
  ),
)

it.effect(
  'a comment that crosses the end of the reminder starts a new turn',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const task = yield* asking()
        const { id } = task
        const insert = yield* Deferred.make<'insert' | 'reject' | 'cancel'>()
        const { sessions, beat, received, offered, finished } =
          yield* runDelivery(
            task,
            (turn) => {
              if (turn === 2) return [{ type: 'wait', duration: 2500 }]
              return turn === 4 ? [submit] : []
            },
            {
              injectMidTurn: true,
              insertion: { message: 3, insert },
            },
          )
        yield* received(2)
        yield* comment(id, 'Continue.')
        yield* beat
        yield* offered(3)
        yield* TestClock.adjust(1500)
        yield* Deferred.succeed(insert, 'insert')
        yield* received(3)
        yield* finished
        assert.strictEqual(
          sessions[0]?.messages[2],
          'Comment from alice:\n\nContinue.',
        )
        assert.strictEqual(sessions[0]?.messages[3], sessions[0]?.messages[1])
        assert.deepStrictEqual(
          (yield* eventsOf(id)).find((e) => e.type === 'steering.delivered')
            ?.payload,
          { messages: [{ id: 1, kind: 'comment', way: 'next_turn' }] },
        )
      }),
    ),
)

it.effect.each(['working', 'idle', 'idle split'] as const)(
  'comments start a fresh turn after the reminder (%s)',
  (state) =>
    withStore(() =>
      Effect.gen(function* () {
        const task = yield* asking()
        const { id } = task
        const split = state === 'idle split'
        const { sessions, beats, received, beat, finished } =
          yield* runDelivery(task, (turn) => {
            if (turn === 2 || (split && turn === 4))
              return state === 'working'
                ? [{ type: 'wait', duration: 5000 }]
                : [{ type: 'idle', background: ['build'] }]
            return turn === (split ? 6 : 4) ? [submit] : []
          })
        yield* received(2)
        yield* comment(id, 'First.')
        if (split) {
          yield* beat
          yield* received(4)
          assert.deepStrictEqual((yield* beat).attempts[0]?.confirmed, [
            { id: 1, way: 'next_turn' },
          ])
        }
        yield* comment(id, 'Second.')
        assert.deepStrictEqual(
          (yield* beat).steering.map((m) => m.id),
          split ? [2] : [1, 2],
        )
        assert.deepStrictEqual(
          beats.find((b) => b.steering.length)?.steering.map((m) => m.id),
          split ? [1] : [1, 2],
        )
        assert.strictEqual(
          beats.some((b) => b.steering.length === 2),
          !split,
        )
        if (state === 'working') {
          yield* TestClock.adjust(3999)
          assert.lengthOf(sessions[0]?.attempts ?? [], 2)
          yield* TestClock.adjust(1)
        }
        yield* finished
        const reminder = sessions[0]?.messages[1]
        const first = 'Comment from alice:\n\nFirst.'
        const second = 'Comment from alice:\n\nSecond.'
        assert.deepStrictEqual(
          sessions[0]?.messages.slice(2),
          split
            ? [first, reminder, second, reminder]
            : [`${first}\n\n${second}`, reminder],
        )
        assert.deepStrictEqual(
          beats.flatMap((b) => b.attempts[0]?.confirmed ?? []),
          [
            { id: 1, way: 'next_turn' },
            { id: 2, way: 'next_turn' },
          ],
        )
        const events = yield* eventsOf(id)
        assert.lengthOf(
          events.filter((e) => e.type === 'harness.notice'),
          split ? 3 : 2,
        )
        const one = { id: 1, kind: 'comment', way: 'next_turn' }
        const two = { id: 2, kind: 'comment', way: 'next_turn' }
        assert.deepStrictEqual(
          events
            .filter((e) => e.type === 'steering.delivered')
            .map((e) => e.payload),
          split
            ? [{ messages: [one] }, { messages: [two] }]
            : [{ messages: [one, two] }],
        )
      }),
    ),
)

for (const ackDelay of [0, 4000]) {
  it.effect.each([true, false])(
    `a reminder with a ${ackDelay} ms receipt waits only with background work (%s)`,
    (background) =>
      withStore(() =>
        Effect.gen(function* () {
          const { sessions, received, state } = yield* runDelivery(
            yield* asking(),
            (turn) =>
              turn === 1
                ? []
                : [
                    {
                      type: 'idle',
                      background: background ? ['build'] : [],
                      after: 100,
                    },
                    submit,
                  ],
            {
              hold: (n) =>
                ackDelay && n === 2
                  ? /* virtual timer: reminder receipt after the restart */ Effect.sleep(
                      ackDelay,
                    )
                  : Effect.void,
            },
          )
          yield* received(2)
          yield* TestClock.adjust(100)
          if (ackDelay) yield* TestClock.adjust(ackDelay - 100)
          const task = yield* state('over')
          assert.strictEqual(
            task.state,
            background ? 'finished' : 'needs_decision',
          )
          if (!background)
            assert.strictEqual(task.reason, 'run_failed:no_result')
          assert.lengthOf(sessions[0]?.messages ?? [], 2)
        }),
      ),
  )
}

it.effect('an unanswered question releases the only place at warm expiry', () =>
  withStore(() =>
    Effect.gen(function* () {
      const first = yield* asking('3s')
      let started = 0
      const { sessions } = yield* runWithFakes(
        () =>
          ++started === 1
            ? [
                ask,
                { type: 'idle', background: ['build'], after: 1000 },
                { type: 'notice', text: 'Logs ready.' },
                { type: 'hang' },
              ]
            : [submit],
        { places: 1 },
      )
      yield* first.waiting
      yield* TestClock.adjust('2 seconds')
      assert.isFalse(sessions[0]?.ended)
      yield* untilTask(first.id, (t) => t.runs[first.run]?.state === 'paused')
      assert.deepInclude(
        (yield* eventsOf(first.id)).find((e) => e.type === 'run.paused')
          ?.payload,
        { reason: 'warm_period' },
      )
      const next = yield* asking('3s')
      yield* untilTask(next.id, (t) => t.state === 'finished')
      assert.isTrue(sessions[0]?.ended)
      assert.lengthOf(sessions, 2)
    }),
  ),
)

it.effect(
  'a result queued behind an append before the claim returns still wins',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const a = yield* asking()
        const form = yield* inProcess
        const flush = yield* Deferred.make<void>()
        let claims = 0
        let writing = false
        yield* runWithFakes(
          [
            ask,
            { type: 'idle', background: ['build'], after: 2000 },
            { type: 'say', text: 'Built.' },
            { type: 'wait', duration: 1000 },
            submit,
            { type: 'hang' },
          ],
          {
            places: 1,
            overrides: {
              claim: (input) =>
                ++claims === 2
                  ? Effect.delay(form.claim(input), 3500)
                  : form.claim(input),
              append: (batch) => {
                if (!batch.events.some((e) => e.type === 'agent.message'))
                  return form.append(batch)
                writing = true
                return Effect.andThen(Deferred.await(flush), form.append(batch))
              },
            },
          },
        )
        yield* a.waiting
        const b = yield* asking()
        yield* untilTask(b.id, (t) => t.runs[b.run]?.state === 'running')
        assert.isTrue(writing)
        yield* Deferred.succeed(flush, undefined)
        yield* b.waiting
        const done = yield* untilTask(
          a.id,
          (t) => t.state === 'finished' || t.runs[a.run]?.state === 'paused',
        )
        assert.strictEqual(done.runs[a.run]?.state, 'succeeded')
      }),
    ),
)

it.effect.each(['pause', 'result'])(
  'a tool call after handoff cannot defeat the pending %s',
  (outcome) =>
    withStore(() =>
      Effect.gen(function* () {
        const a = yield* asking()
        const form = yield* inProcess
        const claiming = yield* Deferred.make<void>()
        const tools = yield* Deferred.make<EngineTools>()
        const release = yield* Deferred.make<void>()
        const flush = yield* Deferred.make<void>()
        const handoff = yield* Deferred.make<void>()
        let claims = 0
        let writing = false
        let attempted = false
        let calls = 0
        const { beats } = yield* runWithFakes(
          () =>
            claims === 1
              ? [
                  ask,
                  { type: 'idle', background: ['build'], after: 0 },
                  { type: 'say', text: 'Built.' },
                  submit,
                ]
              : [ask],
          {
            places: 1,
            adapter: (fake) => ({
              ...fake,
              start: (spec) =>
                Effect.gen(function* () {
                  if (claims !== 1) return yield* fake.start(spec)
                  yield* Deferred.succeed(tools, spec.tools)
                  const call: EngineTools['call'] = Effect.fnUntraced(
                    function* (name, args) {
                      if (name === submit.name) {
                        yield* Deferred.await(handoff)
                        attempted = true
                      }
                      return yield* spec.tools.call(name, args)
                    },
                  )
                  const session = yield* fake.start({
                    ...spec,
                    tools: { ...spec.tools, call },
                  })
                  return {
                    ...session,
                    events: Stream.tap(session.events, (event) =>
                      event.type === 'message'
                        ? Deferred.await(claiming)
                        : Effect.void,
                    ),
                  }
                }),
            }),
            overrides: {
              claim: (input) =>
                ++claims === 2
                  ? Effect.gen(function* () {
                      yield* Deferred.succeed(claiming, undefined)
                      yield* Deferred.await(release)
                      return yield* form.claim(input)
                    })
                  : form.claim(input),
              append: (batch) => {
                if (!batch.events.some((e) => e.type === 'agent.message'))
                  return form.append(batch)
                writing = true
                return Effect.andThen(Deferred.await(flush), form.append(batch))
              },
              callTool: (input) => {
                if (input.tool === submit.name) calls++
                return form.callTool(input)
              },
            },
          },
        )
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
        yield* a.waiting
        const b = yield* asking()
        yield* untilTask(a.id, () => writing)
        if (outcome === 'result') {
          const first = yield* Deferred.await(tools)
          yield* Effect.forkChild(first.call(submit.name, submit.args), {
            startImmediately: true,
          })
        }
        yield* Deferred.succeed(release, undefined)
        // The claim commits before the runner gets its reply. A heartbeat
        // for the replacement shows the runner has taken the place.
        yield* untilTask(b.id, () =>
          beats.some((beat) => beat.attempts.some(({ run }) => run === b.run)),
        )
        yield* Deferred.succeed(handoff, undefined)
        yield* untilTask(a.id, () => attempted)
        yield* Deferred.succeed(flush, undefined)
        yield* b.waiting
        const state = yield* untilTask(
          a.id,
          (t) => t.runs[a.run]?.state !== 'running',
        )
        assert.strictEqual(
          state.runs[a.run]?.state,
          outcome === 'result' ? 'succeeded' : 'paused',
        )
        assert.strictEqual(calls, outcome === 'result' ? 1 : 0)
      }),
    ),
)

it.effect.each(['early', 'late'])(
  'a restart blocks claims and frees the place after cleanup but before the report: %s result reply',
  (reply) =>
    withStore(() =>
      Effect.gen(function* () {
        const a = yield* asking()
        const form = yield* inProcess
        let claims = 0
        const release = yield* Deferred.make<void>()
        const cleaned = yield* Deferred.make<void>()
        const report = yield* Deferred.make<void>()
        const { sessions, sandboxes } = yield* runWithFakes(
          (_, __, session) =>
            session.keys[0] === `${a.run}:1:message:1`
              ? [
                  ask,
                  { type: 'idle', background: ['build'], after: 100 },
                  { type: 'say', text: 'Working.' },
                  { type: 'wait', duration: 3000 },
                  { type: 'idle', background: ['build'], after: 2000 },
                  submit,
                  { type: 'hang' },
                ]
              : [ask],
          {
            places: 1,
            sandboxCleanup: Deferred.await(cleaned),
            overrides: {
              claim: (input) =>
                ++claims === 2
                  ? Effect.andThen(Deferred.await(release), form.claim(input))
                  : form.claim(input),
              callTool: (input) =>
                Effect.tap(form.callTool(input), () =>
                  input.tool === 'submit_result' && reply === 'late'
                    ? Effect.sleep(1500)
                    : Effect.void,
                ),
              end: (input) =>
                Effect.andThen(Deferred.await(report), form.end(input)),
            },
          },
        )
        yield* Effect.addFinalizer(() => Deferred.succeed(cleaned, undefined))
        // Why hold: the session must restart before the first claim tick.
        yield* untilTask(
          a.id,
          (t) => t.runs[a.run]?.state === 'waiting',
          'hold',
        )
        const b = yield* asking()
        yield* TestClock.adjust(2200)
        assert.strictEqual(claims, 1)
        yield* untilTask(a.id, () => claims === 2)
        yield* untilTask(a.id, (t) => t.runs[a.run]?.result != null)
        yield* Deferred.succeed(release, undefined)
        yield* untilTask(b.id, () => sessions[0]?.ended === true)
        assert.lengthOf(sandboxes, 1)
        yield* Deferred.succeed(cleaned, undefined)
        yield* b.waiting
        assert.isTrue(sandboxes[0]?.ended)
        const c = yield* asking()
        yield* c.waiting
        assert.isTrue(sandboxes[1]?.ended)
        yield* Deferred.succeed(report, undefined)
        const done = yield* untilTask(a.id, (t) => t.state === 'finished')
        assert.strictEqual(done.runs[a.run]?.state, 'succeeded')
        assert.notInclude(
          (yield* eventsOf(a.id)).map((e) => e.type),
          'run.paused',
        )
      }),
    ),
)

it.effect.each(['empty', 'claimed'])(
  'holds an answer until a full runner gets its claim reply: %s',
  (reply) =>
    withStore(() =>
      Effect.gen(function* () {
        const a = yield* asking()
        const form = yield* inProcess
        const release = yield* Deferred.make<void>()
        let claims = 0
        const { sessions, beats } = yield* runWithFakes(
          (_, text) => (text.includes('8080.') ? [submit] : [ask]),
          {
            places: 1,
            overrides: {
              claim: (input) =>
                ++claims === 2
                  ? Effect.andThen(Deferred.await(release), form.claim(input))
                  : form.claim(input),
            },
          },
        )
        yield* a.waiting
        yield* untilTask(a.id, () => claims === 2)
        const b = reply === 'claimed' ? yield* asking() : undefined
        yield* comment(a.id, 'Keep this with the answer.')
        yield* a.answer
        yield* untilTask(a.id, () =>
          beats.some((beat) => beat.steering.length > 0),
        )
        yield* TestClock.adjust(500)
        assert.lengthOf(sessions[0]?.messages ?? [], 1)
        yield* Deferred.succeed(release, undefined)
        if (b) {
          yield* b.waiting
          assert.deepInclude(
            (yield* eventsOf(a.id)).find((e) => e.type === 'run.paused')
              ?.payload,
            { reason: 'place' },
          )
        }
        const done = yield* untilTask(a.id, (t) => t.state === 'finished')
        assert.deepInclude(done.runs[a.run], {
          attempt: b ? 2 : 1,
          state: 'succeeded',
        })
        assert.include(sessions.at(-1)?.messages[b ? 0 : 1], '8080.')
        assert.include(
          sessions.at(-1)?.messages[b ? 0 : 1],
          'Keep this with the answer.',
        )
      }),
    ),
)

it.effect(
  'an answer removed before the heartbeat stays out of both sessions',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run, waiting, answer } = yield* asking('3s')
        const form = yield* inProcess
        const removed = yield* Deferred.make<void>()
        let started = 0
        const { sessions } = yield* runWithFakes(
          () => (++started === 1 ? [ask] : [submit]),
          {
            places: 1,
            overrides: {
              // Why wait before the call: the heartbeat records the reader
              // even if the runner has yet to receive the reply.
              heartbeat: (beat) =>
                Effect.andThen(Deferred.await(removed), form.heartbeat(beat)),
            },
          },
        )
        yield* waiting
        yield* answer
        const event = (yield* readThread(yield* Database, id)).find(
          (e) => e.type === 'question.answered',
        )
        yield* removePayload(id, event?.cursor ?? '', 'Removed answer.', alice)
        yield* Deferred.succeed(removed, undefined)
        const done = yield* untilTask(id, (t) => t.state === 'finished')
        const events = yield* eventsOf(id)
        const removal = events.find((e) => e.type === 'payload.removed')
        assert.deepInclude(removal?.payload, {
          cursor: event?.cursor,
          runs: [],
        })
        assert.strictEqual(done.runs[run]?.attempt, 2)
        assert.lengthOf(sessions, 2)
        assert.lengthOf(sessions[0]?.messages ?? [], 1)
        assert.notInclude(sessions.flatMap((s) => s.messages).join(), '8080.')
        assert.notInclude(
          events.map((e) => e.type),
          'steering.delivered',
        )
      }),
    ),
)

it.effect(
  'a late end before the reminder cannot repeat a pending comment notice',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const task = yield* asking()
        const { id } = task
        const late = yield* Deferred.make<void>()
        const { sessions, received, beat, notice } = yield* runDelivery(
          task,
          (turn) => (turn === 1 ? [] : [{ type: 'wait', duration: 60000 }]),
          {
            adapter: (fake) => ({
              ...fake,
              start: (spec) =>
                Effect.map(fake.start(spec), (session) => ({
                  ...session,
                  events: Stream.flatMap(session.events, (event) =>
                    event.type === 'turn_end' && event.delivered === 1
                      ? Stream.concat(
                          Stream.succeed(event),
                          Stream.fromEffect(
                            Effect.as(Deferred.await(late), event),
                          ),
                        )
                      : Stream.succeed(event),
                  ),
                })),
            }),
          },
        )
        yield* received(2)
        yield* comment(id, 'Stay pending.')
        assert.deepStrictEqual(
          (yield* beat).steering.map((m) => m.id),
          [1],
        )
        yield* notice
        const reminder = {
          text: 'The turn ended without a result and without a question. Sent a reminder.',
        }
        yield* expectPendingNotice(id, notice, [reminder])
        yield* Deferred.succeed(late, undefined)
        yield* beat
        assert.deepStrictEqual(
          (yield* beat).steering.map((m) => m.id),
          [1],
        )
        yield* TestClock.adjust(12000)
        yield* beat
        assert.deepStrictEqual(yield* notices(id), [
          reminder,
          { text: pendingNotice },
        ])
        assert.strictEqual(sessions[0]?.interrupts, 0)
      }),
    ),
)

it.effect(
  'a background turn before reminder delivery does not count as its reply',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const task = yield* asking()
        const gate = yield* blockNotice(task.run)
        const { sessions, batches, received, finished } = yield* runDelivery(
          task,
          (turn) =>
            turn === 1
              ? [
                  { type: 'say', text: 'Starting.' },
                  { type: 'idle', background: ['build'], after: 100 },
                  { type: 'say', text: 'Built.' },
                ]
              : [submit],
          { overrides: { append: gate.append } },
        )
        yield* received(1)
        yield* TestClock.adjust(100)
        yield* gate.blocked
        yield* received(2)
        yield* gate.release
        yield* finished
        assert.lengthOf(sessions[0]?.messages ?? [], 2)
        assert.deepEqual(
          batches.flatMap((b) => b.events.map((e) => e.type)).slice(-3),
          ['agent.message', 'agent.message', 'harness.notice'],
        )
      }),
    ),
)

it.effect('queued restart output does not belong to the following answer', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, waiting, answer } = yield* asking()
      const release = yield* Deferred.make<void>()
      const { sessions } = yield* runWithFakes(
        (turn) =>
          turn === 1
            ? [
                ask,
                { type: 'idle', background: ['build'], after: 100 },
                { type: 'say', text: 'Built.' },
              ]
            : [submit],
        {
          adapter: (base) => ({
            ...base,
            start: (spec) =>
              Effect.map(base.start(spec), (session) => ({
                ...session,
                events: Stream.tap(session.events, (event) =>
                  event.type === 'message'
                    ? Deferred.await(release)
                    : Effect.void,
                ),
              })),
          }),
        },
      )
      yield* waiting
      yield* TestClock.adjust(500)
      yield* answer
      yield* untilTask(id, () => sessions[0]?.messages.length === 2)
      yield* Deferred.succeed(release, undefined)
      yield* untilTask(id, (t) => t.state === 'finished')
      const output = (yield* Metric.snapshot).filter(
        (m) => m.attributes?.operation === 'first_output',
      )
      assert.lengthOf(output, 1)
      assert.strictEqual(output[0]?.attributes?.outcome, 'incomplete')
      assert.deepInclude(output[0]?.state, { count: 2 })
    }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
  ),
)

it.effect('warm expiry waits for the final batch of the asking turn', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, run } = yield* asking('1s')
      const form = yield* inProcess
      yield* runWithFakes([ask, { type: 'say', text: 'Waiting.' }], {
        overrides: {
          append: (batch) =>
            batch.events.some((e) => e.type === 'agent.message')
              ? Effect.delay(form.append(batch), 2000)
              : form.append(batch),
        },
      })
      yield* untilTask(id, (t) => t.runs[run]?.state === 'paused')
      assert.include(
        (yield* eventsOf(id)).map((e) => e.type),
        'agent.message',
      )
    }),
  ),
)

it.effect(
  'a repeated idle before the question turn ends preserves the reminder timing',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, waiting, answer } = yield* asking()
        let sends = 0
        yield* runWithFakes(
          (turn) => (turn === 1 ? [] : turn === 2 ? [ask] : [submit]),
          {
            injectMidTurn: true,
            adapter: (base) => ({
              ...base,
              start: (spec) =>
                Effect.map(base.start(spec), (session) => ({
                  ...session,
                  send: (text, key) =>
                    Effect.tap(session.send(text, key), () =>
                      ++sends === 2 ? Effect.never : Effect.void,
                    ),
                  events: Stream.flatMap(session.events, (event) =>
                    event.type === 'turn_end' && event.delivered === 2
                      ? Stream.make({ ...event, delivered: 1 }, event)
                      : Stream.succeed(event),
                  ),
                })),
            }),
          },
        )
        yield* waiting
        yield* answer
        yield* untilTask(id, (t) => t.state === 'finished')
        const turns = (yield* Metric.snapshot).filter(
          (m) => m.attributes?.operation === 'turn',
        )
        assert.lengthOf(turns, 1)
        assert.deepInclude(turns[0]?.state, { count: 3 })
      }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
    ),
)

it.effect.each(['answer', 'reminder', 'injectable reminder'])(
  'an empty %s turn can end before its receipt',
  (kind) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run, waiting, answer } = yield* asking('3s')
        const { sessions } = yield* runWithFakes(
          (turn) =>
            kind !== 'answer'
              ? []
              : turn === 1
                ? [ask]
                : turn === 2
                  ? []
                  : [submit],
          { ackDelay: 4000, injectMidTurn: kind === 'injectable reminder' },
        )
        if (kind === 'answer') {
          yield* waiting
          yield* answer
        }
        yield* untilTask(id, (t) =>
          kind === 'answer'
            ? t.state === 'finished'
            : t.runs[run]?.state === 'failed',
        )
        const count = kind === 'answer' ? 3 : 2
        assert.lengthOf(sessions[0]?.messages ?? [], count)
        if (kind === 'injectable reminder') {
          const attempts = sessions[0]?.attempts ?? []
          assert.lengthOf(attempts, 3)
          assert.strictEqual(attempts[2]?.key, attempts[1]?.key)
        }
        const metrics = yield* Metric.snapshot
        for (const operation of ['turn', 'first_output']) {
          const samples = metrics.filter(
            (m) => m.attributes?.operation === operation,
          )
          assert.lengthOf(samples, 1)
          assert.strictEqual(
            samples[0]?.attributes?.outcome,
            operation === 'turn' ? 'success' : 'incomplete',
          )
          assert.deepInclude(samples[0]?.state, { count })
        }
      }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
    ),
)

it.effect.each(['submit', 'fail'])(
  'a self-start that ends with %s still confirms the preceding answer',
  (outcome) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run, waiting, answer } = yield* asking()
        const { sessions } = yield* runWithFakes(
          (turn) =>
            turn === 1
              ? [ask]
              : [
                  { type: 'idle', background: ['build'], after: 100 },
                  outcome === 'submit'
                    ? submit
                    : { type: 'fail', text: 'Stopped.' },
                ],
          { ackDelay: 2000 },
        )
        yield* waiting
        yield* answer
        yield* untilTask(id, (t) =>
          outcome === 'submit'
            ? t.state === 'finished'
            : t.runs[run]?.state === 'failed',
        )
        assert.lengthOf(sessions[0]?.messages ?? [], 2)
        assert.deepEqual(
          (yield* eventsOf(id))
            .filter((e) => e.type === 'steering.delivered')
            .map((e) => e.payload),
          [{ messages: [{ id: 1, kind: 'answers', way: 'next_turn' }] }],
        )
      }),
    ),
)

it.effect(
  'a late receipt cannot pause a new turn that asks while it is working',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run, waiting, answer } = yield* asking('3s')
        const form = yield* inProcess
        const order: string[] = []
        let sends = 0
        const lateReceipt = Effect.gen(function* () {
          yield* Effect.sleep(4000)
          order.push('receipt')
        })
        const { sessions } = yield* runWithFakes(
          (turn) =>
            turn === 1
              ? [ask]
              : [
                  { type: 'idle', background: ['build'], after: 100 },
                  ask,
                  { type: 'wait', duration: 6000 },
                ],
          {
            adapter: (base) => ({
              ...base,
              start: (spec) =>
                Effect.map(base.start(spec), (session) => ({
                  ...session,
                  send: (text, key) =>
                    Effect.tap(session.send(text, key), () =>
                      ++sends === 2 ? lateReceipt : Effect.void,
                    ),
                })),
            }),
            overrides: {
              callTool: (input) => {
                if (input.tool === ask.name) order.push('ask')
                return form.callTool(input)
              },
            },
          },
        )
        yield* waiting
        yield* answer
        yield* untilTask(id, () => sessions[0]?.messages.length === 2)
        yield* untilTask(id, (t) => t.questions[2]?.state === 'open')
        yield* TestClock.adjust(4500)
        assert.deepEqual(order, ['ask', 'ask', 'receipt'])
        assert.isFalse(sessions[0]?.ended)
        const end = yield* untilTask(id, (t) => t.runs[run]?.state === 'paused')
        assert.isAtLeast(end.runs[run]?.activeMs ?? 0, 6000)
        assert.lengthOf(sessions[0]?.messages ?? [], 2)
      }),
    ),
)

it.effect.each(['silent', 'visible'])(
  'a %s self-start that asks again waits for both answers',
  (mode) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, waiting, answer } = yield* asking()
        const askAgain = yield* Deferred.make<void>()
        let asks = 0
        const { sessions, beats } = yield* runWithFakes(
          (turn) =>
            turn === 1
              ? [
                  ask,
                  { type: 'idle', background: ['build'], after: 100 },
                  ...(mode === 'visible'
                    ? [{ type: 'say' as const, text: 'Build complete.' }]
                    : []),
                  ask,
                ]
              : mode === 'silent' && turn === 2
                ? []
                : [submit],
          {
            server: {
              open: (call) =>
                ToolServer.inProcess.open((name, args) =>
                  name === 'ask' && ++asks === 2
                    ? Effect.andThen(Deferred.await(askAgain), call(name, args))
                    : call(name, args),
                ),
            },
          },
        )
        yield* waiting
        yield* untilTask(id, () => asks === 2)
        yield* answer
        // Why queue first: once the runner learns of question two it holds
        // unqueued answers until they cover both questions.
        yield* untilTask(
          id,
          () =>
            beats.some((b) => b.steering.some((m) => m.kind === 'answers')) &&
            (mode === 'visible' || sessions[0]?.attempts.length === 2),
        )
        assert.lengthOf(sessions[0]?.messages ?? [], 1)
        yield* Deferred.succeed(askAgain, undefined)
        yield* untilTask(id, (t) => t.questions[2]?.state === 'open')
        yield* TestClock.adjust(2000)
        if (mode === 'silent') {
          yield* untilTask(id, () => sessions[0]?.messages.length === 2, 'hold')
          assert.include(sessions[0]?.messages[1], '8080.')
        }
        assert.lengthOf(sessions[0]?.messages ?? [], mode === 'silent' ? 2 : 1)
        yield* answerQuestion({
          task: id,
          writer: 'person',
          actor: alice,
          question: 2,
          text: '9000.',
        })
        yield* untilTask(id, (t) => t.state === 'finished')
        assert.include(sessions[0]?.messages[1], '8080.')
        assert.include(sessions[0]?.messages.at(-1), '9000.')
        assert.deepEqual(
          (yield* eventsOf(id))
            .filter((e) => e.type === 'steering.delivered')
            .flatMap((e) =>
              (e.payload as { messages: { id: number }[] }).messages.map(
                (m) => m.id,
              ),
            ),
          [1, 2],
        )
      }),
    ),
)

it.effect.each(['submit', 'ask'])(
  'a delayed answer receipt preserves a fast %s',
  (outcome) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run, waiting, answer } = yield* asking('4s')
        yield* runWithFakes(
          (turn) => (turn === 1 || outcome === 'ask' ? [ask] : [submit]),
          { ackDelay: 1000 },
        )
        yield* waiting
        yield* answer
        yield* untilTask(id, (t) =>
          outcome === 'submit'
            ? t.state === 'finished'
            : t.runs[run]?.state === 'paused',
        )
        assert.lengthOf(
          (yield* eventsOf(id)).filter((e) => e.type === 'steering.delivered'),
          1,
        )
      }),
    ),
)

it.effect.each(['blocked', 'refused'])(
  'a %s reminder releases the session for a retry',
  (failure) =>
    withStore(() =>
      Effect.gen(function* () {
        const task = yield* asking()
        const { id } = task
        const insert = yield* Deferred.make<'insert' | 'reject' | 'cancel'>()
        const { sessions, offered, state } = yield* runDelivery(task, [], {
          insertion: { message: 2, insert },
        })
        yield* offered(2)
        if (failure === 'blocked') {
          yield* TestClock.adjust(299999)
          assert.isFalse(sessions[0]?.ended)
          assert.isFalse(
            (yield* eventsOf(id)).some((e) => e.type === 'run.retried'),
          )
          yield* TestClock.adjust(1)
        } else yield* Deferred.succeed(insert, 'reject')
        yield* state('queued')
        assert.isTrue(sessions[0]?.ended)
        assert.deepInclude(
          (yield* eventsOf(id)).find((e) => e.type === 'run.retried')?.payload,
          { reason: 'could_not_run' },
        )
        const turns = (yield* Metric.snapshot).filter(
          (m) => m.attributes?.operation === 'turn',
        )
        assert.lengthOf(turns, 1)
        assert.deepInclude(turns[0]?.state, { count: 1 })
      }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
    ),
)

it.effect(
  'a reordered heartbeat delivers answers to the named attempt even during a silent turn',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const a = yield* asking()
        const b = yield* asking()
        const form = yield* inProcess
        const { sessions } = yield* runWithFakes(
          [
            ask,
            { type: 'idle', background: ['build'], after: 100 },
            { type: 'wait', duration: 7000 },
            submit,
          ],
          {
            places: 2,
            overrides: {
              heartbeat: (beat) =>
                Effect.map(form.heartbeat(beat), (replies) =>
                  replies.toReversed(),
                ),
            },
            injectMidTurn: true,
          },
        )
        yield* a.waiting
        yield* b.waiting
        yield* TestClock.adjust(500)
        yield* a.answer
        yield* untilTask(a.id, (t) => t.state === 'finished')
        const session = sessions.find(
          (s) => s.keys[0] === `${a.run}:1:message:1`,
        )
        assert.lengthOf(session?.joined ?? [], 1)
        assert.include(session?.joined[0], '8080.')
        assert.isEmpty(sessions.find((s) => s !== session)?.joined)
        const delivered = (yield* eventsOf(a.id)).find(
          (e) => e.type === 'steering.delivered',
        )
        assert.deepStrictEqual(delivered?.payload, {
          messages: [{ id: 1, kind: 'answers', way: 'during_turn' }],
        })
      }),
    ),
)

it.effect(
  'a result committed before expiry wins even when its reply comes later',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run } = yield* asking('3s')
        const form = yield* inProcess
        const { sessions } = yield* runWithFakes(
          [ask, { type: 'idle', background: ['build'], after: 2000 }, submit],
          {
            overrides: {
              callTool: (input) =>
                Effect.tap(form.callTool(input), () =>
                  input.tool === 'submit_result'
                    ? Effect.sleep(4000)
                    : Effect.void,
                ),
            },
          },
        )
        const done = yield* untilTask(id, (t) => t.state === 'finished')
        assert.deepInclude(done.runs[run], { state: 'succeeded', attempt: 1 })
        assert.lengthOf(sessions, 1)
        assert.notInclude(
          (yield* eventsOf(id)).map((e) => e.type),
          'run.released',
        )
      }),
    ),
)

it.effect(
  'an accepted answer survives a delayed clock read across expiry',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, waiting, answer } = yield* asking('3s')
        const clock = yield* Clock.Clock
        let delay = false
        let entered: number | null = null
        let returned: number | null = null
        const claims = { started: 0, empty: 0, pending: false }
        // Why: inProcess captures the clock when it makes the form.
        const { sessions } = yield* Effect.flatMap(inProcess, (form) =>
          runWithFakes(
            (turn) =>
              turn === 1 ? [ask] : [{ type: 'wait', duration: 5000 }, submit],
            {
              overrides: {
                // The runner serializes claims. A failed call is not an empty reply.
                claim: (input) =>
                  Effect.suspend(() => {
                    claims.started++
                    claims.pending = true
                    return form.claim(input)
                  }).pipe(
                    Effect.onExit((exit) =>
                      Effect.sync(() => {
                        claims.pending = false
                        if (exit._tag === 'Success' && !exit.value)
                          claims.empty++
                      }),
                    ),
                  ),
              },
              adapter: (fake) => ({
                ...fake,
                start: (spec) =>
                  Effect.map(fake.start(spec), (session) => ({
                    ...session,
                    send: (text, key) =>
                      Effect.tap(session.send(text, key), () =>
                        Effect.sync(() => {
                          delay = text.includes('8080.')
                        }),
                      ),
                  })),
              }),
            },
          ),
        ).pipe(
          Effect.provideService(Clock.Clock, {
            ...clock,
            currentTimeMillis: Effect.suspend(() => {
              if (!delay) return clock.currentTimeMillis
              delay = false
              entered = clock.currentTimeMillisUnsafe()
              return Effect.map(
                Effect.delay(clock.currentTimeMillis, 4000),
                (now) => {
                  returned = now
                  return now
                },
              )
            }),
          }),
        )
        // Why: reading the thread during polling would change the race.
        const stalled = (phase: 'initial' | 'completion') =>
          Effect.tapCause(() =>
            Effect.gen(function* () {
              const timing = currentTiming.getStore()
              if (!timing) return
              timing.wait = {
                phase,
                sessions: sessions.length,
                entered,
                returned,
                ...(phase === 'initial' &&
                  sessions.length === 0 && {
                    claims: { ...claims },
                  }),
                events: [],
              }
              const events = yield* readThread(yield* Database, id)
              timing.wait.events = events
                .slice(-16)
                .map((e) => e.type)
                .filter((type) => eventTypeOf(type))
            }).pipe(Effect.ignoreCause),
          )
        yield* waiting.pipe(stalled('initial'))
        yield* answer
        yield* untilTask(
          id,
          (t) => t.state === 'finished' || sessions.length > 1,
        ).pipe(stalled('completion'))
        assert.lengthOf(sessions, 1)
        assert.lengthOf(
          (yield* eventsOf(id)).filter((e) => e.type === 'steering.delivered'),
          1,
        )
      }),
    ),
)

it.effect.each(['blocked', 'refused'])(
  'a %s answer at expiry goes only to the next attempt',
  (failure) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run, waiting, answer } = yield* asking('4s')
        const { sessions, beats, nextBeat } = yield* delayedAsk(
          (_, prompt) =>
            prompt.includes('8080.')
              ? [submit]
              : [
                  ask,
                  { type: 'idle', background: ['build'], after: 100 },
                  { type: 'hang' },
                ],
          undefined,
          failure === 'refused'
            ? Effect.delay(Effect.succeed('not_delivered' as const), 200)
            : undefined,
        )
        yield* waiting
        yield* nextBeat
        yield* TestClock.adjust(100)
        yield* comment(id, 'With the answer.')
        yield* answer
        // Hold virtual time still while each heartbeat reads the answer.
        yield* TestClock.adjust(400)
        yield* nextBeat
        yield* TestClock.adjust(1000)
        yield* nextBeat
        yield* TestClock.adjust(2499)
        assert.isFalse(sessions[0]?.ended)
        yield* TestClock.adjust(1)
        assert.isTrue(sessions[0]?.ended)
        const done = yield* untilTask(id, (task) => task.state === 'finished')
        assert.strictEqual(done.runs[run]?.attempt, 2)
        assert.lengthOf(sessions[0]?.messages ?? [], 1)
        assert.include(sessions[1]?.messages[0], '8080.')
        assert.include(sessions[1]?.messages[0], 'With the answer.')
        assert.isAtLeast(beats.filter((b) => b.steering.length).length, 2)
        const events = yield* eventsOf(id)
        assert.notInclude(
          events.map((e) => e.type),
          'steering.delivered',
        )
        assert.deepInclude(
          events.find((e) => e.type === 'run.paused')?.payload,
          {
            reason: 'warm_period',
            active_ms: beats.find((b) => b.steering.length)?.attempts[0]
              ?.activeMs,
          },
        )
      }),
    ),
)

it.effect(
  'answers queued behind a silent background turn start once without a reminder',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, waiting, answer } = yield* asking()
        const { sessions, beats } = yield* runWithFakes((turn) =>
          turn === 1
            ? [
                ask,
                { type: 'idle', background: ['build'], after: 100 },
                { type: 'wait', duration: 4000 },
              ]
            : [{ type: 'say', text: 'Got the answer.' }, submit],
        )
        yield* waiting
        yield* TestClock.adjust(500)
        yield* answer
        yield* untilTask(id, (task) => task.state === 'finished')
        assert.lengthOf(sessions[0]?.messages ?? [], 2)
        assert.include(sessions[0]?.messages[1], '8080.')
        assert.isAtLeast(beats.filter((b) => b.steering.length).length, 2)
        const events = yield* eventsOf(id)
        assert.notInclude(
          events.map((e) => e.type),
          'harness.notice',
        )
        assert.lengthOf(
          events.filter((e) => e.type === 'steering.delivered'),
          1,
        )
      }),
    ),
)

it.effect(
  'cancelling an idle warm wait closes both scopes and confirms without charging idle time',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run, waiting } = yield* asking()
        const { sessions, sandboxes, beats } = yield* delayedAsk([ask])
        yield* waiting
        yield* TestClock.adjust(5000)
        assert.isFalse(sessions[0]?.ended)
        yield* cancelTask({ task: id, writer: 'person', actor: alice })
        const task = yield* untilTask(id, (t) => t.runs[run]?.over === true)
        assert.strictEqual(task.state, 'cancelled')
        assert.deepInclude(task.runs[run], {
          state: 'cancelled',
          holder: null,
          activeMs: beats.at(-1)?.attempts[0]?.activeMs,
        })
        assert.strictEqual(task.runs[run]?.activeMs, 1500)
        assert.isTrue(sessions[0]?.ended)
        assert.isTrue(sandboxes[0]?.ended)
        const events = yield* eventsOf(id)
        assert.deepInclude(events.find((e) => e.type === 'run.over')?.payload, {
          way: 'confirmed',
        })
        assert.notInclude(
          events.map((e) => e.type),
          'run.paused',
        )
      }),
    ),
)

it.effect('shutdown takes over a stuck redirect interrupt', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, run } = yield* asking()
      const { sessions, stop } = yield* runWithFakes([{ type: 'stuck' }])
      yield* untilTask(id, () => !!sessions[0]?.messages.length)
      yield* redirectTask({
        run,
        task: id,
        actor: alice,
        writer: 'person',
        text: 'Change direction.',
      })
      yield* untilTask(id, () => sessions[0]?.interrupts === 1)
      yield* TestClock.adjust(1000)
      yield* Effect.forkChild(stop, { startImmediately: true })
      yield* TestClock.adjust(16_000)
      const task = yield* untilTask(id, (t) => t.runs[run]?.state !== 'running')
      assert.strictEqual(task.reason, 'run_failed:interrupt_timeout')
      assert.strictEqual(task.runs[run]?.giveBacks, 0)
    }),
  ),
)

it.effect('the sixth failed redirect reaches the give-back limit', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, run } = yield* asking()
      const { sessions } = yield* runWithFakes([{ type: 'hang' }], {
        harness: { interrupt: false },
      })
      for (let attempt = 1; attempt <= 6; attempt++) {
        yield* untilTask(id, () => !!sessions[attempt - 1]?.messages.length)
        yield* redirectTask({
          run,
          task: id,
          actor: alice,
          writer: 'person',
          text: `Try ${attempt}.`,
        })
      }
      const task = yield* untilTask(id, (t) => t.state === 'needs_decision')
      assert.strictEqual(task.reason, 'run_failed:release_limit')
      assert.deepInclude(task.runs[run], {
        state: 'failed',
        giveBacks: 6,
        lostAttempts: 0,
      })
      assert.lengthOf(sessions, 6)
      const notices = (yield* eventsOf(id)).filter(
        (e) => e.type === 'harness.notice',
      )
      assert.match(JSON.stringify(notices.at(-1)?.payload), /unless .*limit/)
    }),
  ),
)

it.effect.each([true, false])(
  'a failed redirect gives the run back with held comments (interrupt: %s)',
  (interrupt) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run } = yield* asking()
        const transcripts = memoryTranscripts()
        const form = yield* inProcess
        const receipt = yield* Deferred.make<void>()
        let starts = 0
        let blocked = false
        const order: string[] = []
        const record = (step: string) =>
          Effect.sync(() => {
            order.push(step)
          })
        const { sessions, sandboxes, beats } = yield* runWithFakes(
          () =>
            ++starts === 1
              ? [
                  submit,
                  { type: 'say', text: 'Working.' },
                  { type: interrupt ? 'stuck' : 'hang' },
                ]
              : [{ type: 'wait', duration: 2000 }, submit],
          {
            harness: { interrupt },
            cleanup: record('session'),
            sandboxCleanup: record('sandbox'),
            transcripts: {
              ...transcripts,
              put: (attempt, bytes) =>
                Effect.tap(
                  transcripts.put(attempt, bytes),
                  record('transcript'),
                ),
            },
            overrides: {
              append: (batch) =>
                Effect.suspend(() => {
                  if (!batch.events.some((e) => e.type === 'agent.message'))
                    return form.append(batch)
                  if (!blocked) {
                    blocked = true
                    return Effect.never
                  }
                  order.push('events')
                  return Effect.tap(form.append(batch), Deferred.await(receipt))
                }),
              giveBack: (input) => {
                order.push('give-back')
                return form.giveBack(input)
              },
            },
          },
        )
        yield* untilTask(id, () => blocked)
        yield* comment(id, 'Keep the tests.')
        yield* redirectTask({
          run,
          task: id,
          actor: alice,
          writer: 'person',
          text: 'Change direction.',
        })
        if (interrupt) {
          yield* untilTask(id, () => sessions[0]?.interrupts === 1)
          yield* TestClock.adjust(14_000)
          assert.isFalse(sessions[0]?.ended)
        } else
          yield* untilTask(id, () =>
            beats.some((beat) =>
              beat.steering.some((m) => m.kind === 'redirect'),
            ),
          )
        yield* TestClock.adjust(2000)
        assert.isTrue(sessions[0]?.ended)
        assert.deepStrictEqual(order, ['events', 'session'])
        yield* Deferred.succeed(receipt, undefined)
        const done = yield* untilTask(
          id,
          (t) => t.state === 'finished' || t.state === 'needs_decision',
        )
        assert.strictEqual(done.state, 'finished')
        assert.deepInclude(done.runs[run], {
          state: 'succeeded',
          attempt: 2,
          giveBacks: 1,
          lostAttempts: 0,
        })
        assert.deepStrictEqual(order.slice(0, 5), [
          'events',
          'session',
          'sandbox',
          'transcript',
          'give-back',
        ])
        assert.lengthOf(sessions, 2)
        assert.isTrue(sandboxes[0]?.ended)
        assert.strictEqual(sessions[0]?.interrupts, interrupt ? 1 : 0)
        assert.lengthOf(sessions[0]?.messages ?? [], 1)
        assert.match(
          sessions[1]?.messages[0] ?? '',
          /Keep the tests\.[\s\S]*Change direction\./,
        )
        assert.isFalse(
          beats.some(
            (b) => b.attempts[0]?.attempt === 2 && b.steering.length > 0,
          ),
        )
        const events = yield* eventsOf(id)
        assert.isFalse(events.some((e) => e.type === 'steering.delivered'))
        assert.deepStrictEqual(
          events
            .map((e) => e.type)
            .filter(
              (type) => type === 'harness.notice' || type === 'run.released',
            ),
          ['harness.notice', 'run.released'],
        )
        const notices = events.filter((e) => e.type === 'harness.notice')
        assert.match(
          JSON.stringify(notices[0]?.payload),
          interrupt
            ? /did not end after the interrupt.*starts again with the redirect/
            : /cannot be interrupted.*starts again with the redirect/,
        )
      }),
    ),
)

it.effect(
  'an unconfirmed redirect that ended a wait pauses a restarted turn',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run, waiting } = yield* asking()
        let starts = 0
        const { sessions, batches } = yield* runWithFakes(
          () => {
            if (++starts === 1) return [{ type: 'hang' }]
            if (starts === 2)
              return [
                ask,
                { type: 'idle', background: ['build'], after: 1000 },
                { type: 'say', text: 'Restarted.' },
                { type: 'hang' },
              ]
            return [submit]
          },
          { harness: { interrupt: false } },
        )
        const by = { task: id, actor: alice, writer: 'person' } as const
        yield* untilTask(id, () => !!sessions[0]?.messages.length)
        yield* redirectTask({ run, ...by, text: 'Ask about the port.' })
        assert.strictEqual((yield* waiting).runs[run]?.giveBacks, 1)
        // Why: heartbeats can arrive while the session is still idle.
        yield* untilTask(id, () =>
          batches.some(
            (b) =>
              b.attempt === 2 &&
              b.events.some((e) => e.type === 'agent.message'),
          ),
        )
        yield* redirectTask({ run, ...by, text: 'Use port 8080.' })
        const done = yield* untilTask(id, (t) => t.state === 'finished')
        assert.deepInclude(done.runs[run], {
          attempt: 3,
          giveBacks: 0,
          lostAttempts: 0,
        })
        assert.include(sessions[2]?.messages[0] ?? '', 'Use port 8080.')
        const events = yield* eventsOf(id)
        assert.deepInclude(
          events.find((e) => e.type === 'run.paused')?.payload,
          { reason: 'released' },
        )
        assert.lengthOf(
          events.filter((e) => e.type === 'run.released'),
          1,
        )
        assert.isFalse(events.some((e) => e.type === 'steering.delivered'))
      }),
    ),
)

it.effect.each([false, true])(
  'a redirect ends a wait with held comments (restart: %s)',
  (restart) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run } = yield* asking()
        const { sessions, beats } = yield* runWithFakes(
          (turn) =>
            turn === 1
              ? [
                  ask,
                  { type: 'idle', background: ['build'], after: 2000 },
                  { type: 'say', text: 'Restarted.' },
                  { type: 'hang', background: ['test'] },
                ]
              : [{ type: 'wait', duration: 5000 }, submit],
          {
            injectMidTurn: true,
            ackDelay: 2500,
            harness: { interrupt: restart },
          },
        )
        yield* untilTask(
          id,
          observed('heldWait.waiting', (t) => t.runs[run]?.state === 'waiting'),
        )
        if (restart)
          yield* untilTask(
            id,
            observed('heldWait.fourthHeartbeat', () => beats.length >= 4),
          )
        yield* comment(id, 'Hold this.')
        yield* redirectTask({
          run,
          task: id,
          actor: alice,
          writer: 'person',
          text: 'Change direction.',
        })
        yield* untilTask(
          id,
          observed(
            'heldWait.secondMessage',
            () => sessions[0]?.messages.length === 2,
          ),
        )
        const sent = yield* Clock.currentTimeMillis
        const done = yield* untilTask(
          id,
          observed('heldWait.finished', (t) => t.state === 'finished'),
        )
        assert.strictEqual(done.runs[run]?.state, 'succeeded')
        assert.isAtLeast(done.runs[run]?.activeMs ?? 0, 5000)
        assert.lengthOf(sessions, 1)
        assert.strictEqual(sessions[0]?.interrupts, restart ? 1 : 0)
        assert.deepEqual(
          (yield* eventsOf(id))
            .filter((e) => e.type === 'harness.notice')
            .map((e) => e.payload),
          [
            {
              text: `Still running after the redirect: ${restart ? 'test' : 'build'}.`,
            },
          ],
        )
        const redirect = beats
          .flatMap((b) => b.steering)
          .find((m) => m.kind === 'redirect')
        assert.strictEqual(
          sessions[0]?.messages[1],
          `Comment from alice:\n\nHold this.\n\n${redirect?.text}`,
        )
        assert.isAtLeast(
          (beats.find((b) => b.attempts[0]?.confirmed?.length)?.at ?? 0) - sent,
          2400,
        )
        assert.deepStrictEqual(
          (yield* eventsOf(id)).find((e) => e.type === 'steering.delivered')
            ?.payload,
          {
            messages: [
              { id: 1, kind: 'comment', way: 'next_turn' },
              { id: 2, kind: 'redirect', way: 'next_turn' },
            ],
          },
        )
      }),
    ),
)

it.effect(
  'repeated offers carry held comments once in front of the answers',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run, waiting, answer } = yield* asking()
        const { sessions, beats } = yield* runWithFakes((turn) =>
          turn === 1
            ? [ask, { type: 'wait', duration: 4000 }]
            : turn === 2
              ? [ask]
              : [{ type: 'wait', duration: 2000 }, submit],
        )
        yield* waiting
        const by = { task: id, writer: 'person', actor: alice } as const
        yield* commentTask({ ...by, text: 'Keep it small.' })
        yield* answer
        yield* untilTask(id, (t) => t.questions[2]?.state === 'open')
        yield* redirectTask({ run, ...by, text: 'Change direction.' })
        const done = yield* untilTask(id, (t) => t.state === 'finished')
        assert.strictEqual(done.runs[run]?.state, 'succeeded')
        assert.lengthOf(sessions[0]?.messages ?? [], 3)
        const answers = beats
          .flatMap((b) => b.steering)
          .find((m) => m.kind === 'answers')
        assert.strictEqual(
          sessions[0]?.messages[1],
          `Comment from alice:\n\nKeep it small.\n\n${answers?.text}`,
        )
        const kinds = beats.flatMap((b) => b.steering.map((m) => m.kind))
        assert.isAtLeast(kinds.filter((kind) => kind === 'answers').length, 2)
        assert.includeMembers(kinds, ['comment', 'redirect'])
        assert.deepStrictEqual(
          beats.flatMap((b) => b.attempts[0]?.confirmed ?? []),
          [
            { id: 1, way: 'next_turn' },
            { id: 2, way: 'next_turn' },
            { id: 3, way: 'next_turn' },
          ],
        )
      }),
    ),
)

it.effect(
  'a question resets the reminder and even a short last turn confirms its answers',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, waiting, answer } = yield* asking()
        const { sessions } = yield* runWithFakes((turn) =>
          turn === 2 ? [ask] : turn === 4 ? [submit] : [],
        )
        yield* waiting
        yield* answer
        yield* untilTask(id, (t) => t.state === 'finished')
        const messages = sessions[0]?.messages
        assert.lengthOf(messages ?? [], 4)
        assert.include(
          messages?.[1],
          'You ended your turn without handing in a result.',
        )
        assert.include(messages?.[1], '"additionalProperties": false')
        assert.include(messages?.[2], '8080.')
        assert.strictEqual(messages?.[3], messages?.[1])
        const events = yield* eventsOf(id)
        assert.lengthOf(
          events.filter((e) => e.type === 'harness.notice'),
          2,
        )
        assert.lengthOf(
          events.filter((e) => e.type === 'steering.delivered'),
          1,
        )
      }),
    ),
)

it.effect(
  'an answer crossing expiry queues the run, by give-back if the pause is refused',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        for (const confirmed of [false, true]) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const { id, run, waiting, answer } = yield* asking('2s')
              const transcripts = memoryTranscripts()
              const reports: string[] = []
              const form = yield* inProcess
              const expired = yield* Deferred.make<void>()
              const { sessions } = yield* runWithFakes(
                (_, prompt) => (prompt.includes('8080.') ? [submit] : [ask]),
                {
                  places: 1,
                  transcripts,
                  overrides: {
                    // Why: retries can start during setup and reach the runner
                    // with the answer before the warm period ends.
                    heartbeat: (beat) =>
                      Effect.andThen(
                        Deferred.await(expired),
                        form.heartbeat(beat),
                      ),
                    pause: (input) => {
                      if (transcripts.read(input)) reports.push('pause')
                      return Effect.andThen(
                        Deferred.succeed(expired, undefined),
                        form.pause(input),
                      )
                    },
                    giveBack: (input) => {
                      if (transcripts.read(input)) reports.push('giveBack')
                      return form.giveBack(input)
                    },
                  },
                },
              )
              yield* waiting
              yield* answer
              if (confirmed) {
                const attempt = { run, attempt: 1, activeMs: 0 }
                yield* heartbeat({ attempts: [attempt] })
                yield* heartbeat({
                  attempts: [
                    { ...attempt, confirmed: [{ id: 1, way: 'next_turn' }] },
                  ],
                })
              }
              const done = yield* untilTask(id, (t) => t.state === 'finished')
              assert.strictEqual(done.runs[run]?.attempt, 2)
              assert.deepStrictEqual(
                reports,
                confirmed ? ['pause', 'giveBack'] : ['pause'],
              )
              assert.lengthOf(sessions[0]?.messages ?? [], 1)
              assert.include(sessions[1]?.messages[0], '8080.')
              assert.include(
                (yield* eventsOf(id)).map((e) => e.type),
                confirmed ? 'run.released' : 'run.paused',
              )
            }),
          )
        }
      }),
    ),
)

// The question commits before the harness gets its reply. Keep database time
// out of the measurement and cross a heartbeat with the turn still active.
const delayedAsk = Effect.fnUntraced(function* (
  steps: Parameters<typeof runWithFakes>[0],
  warmPeriod?: number,
  secondSend?: Effect.Effect<'not_delivered'>,
) {
  const form = yield* inProcess
  const committed = yield* Deferred.make<void>()
  const replies = yield* Queue.unbounded<void>()
  const runner = yield* runWithFakes(steps, {
    warmPeriod,
    ...(secondSend && { secondSend }),
    overrides: {
      heartbeat: (beat) =>
        Effect.tap(form.heartbeat(beat), () => Queue.offer(replies, undefined)),
      callTool: (input) =>
        Effect.tap(form.callTool(input), () =>
          input.tool === 'ask'
            ? Effect.andThen(
                Deferred.succeed(committed, undefined),
                /* virtual timer: keep the question active through a heartbeat */ Effect.sleep(
                  1500,
                ),
              )
            : Effect.void,
        ),
    },
  })
  yield* Deferred.await(committed)
  yield* TestClock.adjust(1500)
  assert.strictEqual(runner.beats[0]?.attempts[0]?.activeMs, 1000)
  return { ...runner, nextBeat: Queue.take(replies) }
})

it.effect(
  'each one-millisecond renewal costs a millisecond on both the task and the run',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run } = yield* asking('3s')
        const { beats, batches } = yield* delayedAsk([
          ask,
          { type: 'idle', background: ['build'], after: 2000 },
          { type: 'say', text: 'Built.' },
          { type: 'wait', duration: 1 },
          { type: 'idle', background: ['test'], after: 2000 },
          { type: 'say', text: 'Tested.' },
          { type: 'wait', duration: 1 },
          { type: 'idle', background: ['empty'], after: 2000 },
        ])
        // Why: the runner sends one heartbeat at a time. A slow reply can
        // hide an idle interval. The clock steps from 1.5 to 6.5 seconds,
        // crossing the heartbeat samples at 2, 4 and 6 seconds.
        for (let second = 2; second <= 6; second++) {
          yield* beats.at(-1)?.settled ?? Effect.void
          yield* TestClock.adjust(1000)
          // Why: at 4.5 seconds the reader may still be flushing the first
          // message. It can't observe the next turn until the append returns.
          if (second === 4)
            yield* untilTask(
              id,
              () =>
                batches.some((b) =>
                  b.events.some((e) => e.type === 'agent.message'),
                ),
              'hold',
            )
        }
        const end = yield* untilTask(id, (t) => t.runs[run]?.state === 'paused')
        assert.strictEqual(end.runs[run]?.activeMs, 1502)
        assert.strictEqual(end.activeMs, 1502)
        assert.deepEqual(
          [...new Set(beats.map((b) => b.attempts[0]?.activeMs))],
          [1000, 1500, 1501, 1502],
        )
      }),
    ),
)

it.effect.each(['empty', 'instant message'])(
  'an %s self-start cannot renew a wait without active time',
  (kind) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run } = yield* asking('3s')
        const { sessions, beats, batches, nextBeat } = yield* delayedAsk([
          ask,
          { type: 'idle', background: ['build'], after: 1000 },
          { type: 'idle', background: ['test'], after: 1000 },
          ...(kind === 'empty'
            ? []
            : [{ type: 'say' as const, text: 'Nothing changed.' }]),
          { type: 'idle', background: ['check'], after: 2000 },
          submit,
        ])
        // Why: polling can spend the warm period while the first reply is
        // pending. Let the next heartbeat sample idle time before polling.
        yield* nextBeat
        yield* TestClock.adjust(500)
        yield* nextBeat
        yield* untilTask(id, (t) => t.runs[run]?.state === 'waiting', 'hold')
        if (kind === 'instant message') {
          // Why: the reader must finish the append before it can report idle.
          // Advancing time during that write would charge the instant turn.
          yield* TestClock.adjust(1500)
          yield* untilTask(
            id,
            () =>
              batches.some((b) =>
                b.events.some((e) => e.type === 'agent.message'),
              ),
            'hold',
          )
        }
        const end = yield* untilTask(
          id,
          (t) => t.runs[run]?.state === 'paused' || t.state === 'finished',
        )
        assert.isTrue(sessions[0]?.ended)
        assert.include(
          (yield* eventsOf(id)).map((e) => e.type),
          'run.paused',
        )
        assert.strictEqual(end.runs[run]?.activeMs, 1500)
        assert.deepEqual(
          [...new Set(beats.map((b) => b.attempts[0]?.activeMs))],
          [1000, 1500],
        )
      }),
    ),
)

it.effect(
  'a turn that starts itself costs time, resets the wait and can hand in a result',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run } = yield* asking('3s')
        const { sessions, beats, nextBeat } = yield* delayedAsk([
          ask,
          { type: 'idle', background: ['build'], after: 2000 },
          { type: 'say', text: 'Build finished.' },
          { type: 'wait', duration: 2000 },
          { type: 'idle', background: ['check'], after: 2000 },
          submit,
        ])
        // Let the second heartbeat observe the first idle interval.
        yield* nextBeat
        yield* TestClock.adjust(500)
        yield* nextBeat
        // Stop at submission so database latency adds no active time.
        yield* TestClock.adjust(5500)
        const done = yield* untilTask(id, (t) => t.state === 'finished', 'hold')
        assert.strictEqual(done.runs[run]?.state, 'succeeded')
        assert.strictEqual(beats[1]?.attempts[0]?.activeMs, 1500)
        assert.isAtLeast(done.runs[run]?.activeMs ?? 0, 3500)
        assert.isBelow(done.runs[run]?.activeMs ?? 0, 4500)
        assert.lengthOf(sessions[0]?.messages ?? [], 1)
        assert.deepInclude(yield* eventsOf(id), {
          type: 'agent.message',
          payload: { text: 'Build finished.' },
        })
      }),
    ),
)

it.effect(
  'answers start one turn in the warm session and only work costs time',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run, answer } = yield* asking()
        // Observe replies at the harness, after the runner has handled them.
        const received = new Set<string>()
        const { sessions, beats } = yield* runWithFakes(
          (turn) =>
            turn === 1
              ? [
                  { type: 'wait', duration: 1500 },
                  ask,
                  { type: 'idle', background: ['build'] },
                ]
              : [
                  { type: 'wait', duration: 1000 },
                  submit,
                  { type: 'wait', duration: 1500 },
                ],
          {
            adapter: (fake) => ({
              ...fake,
              start: (spec) =>
                fake.start({
                  ...spec,
                  tools: {
                    ...spec.tools,
                    call: (name, args) =>
                      Effect.map(spec.tools.call(name, args), (reply) => {
                        received.add(name)
                        return reply
                      }),
                  },
                }),
            }),
          },
        )
        yield* untilTask(id, () => !!sessions[0]?.messages.length, 'hold')
        yield* TestClock.adjust(1500)
        yield* untilTask(
          id,
          (t) => received.has('ask') && t.runs[run]?.state === 'waiting',
          'hold',
        )
        yield* beats.at(-1)?.settled ?? Effect.void
        yield* TestClock.adjust(500)
        for (let second = 0; second < 4; second++) {
          yield* beats.at(-1)?.settled ?? Effect.void
          yield* TestClock.adjust(1000)
        }
        yield* beats.at(-1)?.settled ?? Effect.void
        yield* answer
        // The next heartbeat and one second of work use the full two seconds.
        yield* TestClock.adjust(1000)
        yield* untilTask(id, () => sessions[0]?.messages.length === 2, 'hold')
        yield* TestClock.adjust(1000)
        yield* untilTask(
          id,
          (t) => received.has('submit_result') && t.runs[run]?.result != null,
          'hold',
        )
        yield* TestClock.adjust(1500)
        const done = yield* untilTask(id, (t) => t.state === 'finished', 'hold')
        assert.strictEqual(done.runs[run]?.state, 'succeeded')
        assert.lengthOf(sessions, 1)
        const sent = beats.findIndex((b) => b.steering.length > 0)
        assert.deepStrictEqual(sessions[0]?.messages.slice(1), [
          beats[sent]?.steering[0]?.text,
        ])
        assert.deepStrictEqual(
          beats.slice(sent + 1).flatMap((b) => b.attempts[0]?.confirmed ?? []),
          [{ id: 1, way: 'next_turn' }],
        )
        assert.deepStrictEqual(
          (yield* eventsOf(id))
            .filter((e) => e.type === 'steering.delivered')
            .map((e) => e.payload),
          [{ messages: [{ id: 1, kind: 'answers', way: 'next_turn' }] }],
        )
        assert.strictEqual(beats[sent - 1]?.attempts[0]?.activeMs, 1500)
        assert.strictEqual(beats[sent]?.attempts[0]?.activeMs, 1500)
        assert.strictEqual(done.runs[run]?.activeMs, 4000)
      }),
    ),
)

it.effect.each([
  { source: 'environment', warm: '5s', provider: 3000, ms: 5000 },
  { source: 'provider', warm: undefined, provider: 4000, ms: 4000 },
  { source: 'default', warm: undefined, provider: undefined, ms: 600000 },
])(
  'pauses after the $source warm period and resumes from the thread',
  ({ warm, provider, ms }) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, run, waiting, answer } = yield* asking(warm)
        const { sessions, sandboxes, beats } = yield* delayedAsk(
          (_, prompt) =>
            prompt.includes('8080.')
              ? [submit]
              : [
                  ask,
                  { type: 'wait', duration: 1000 },
                  { type: 'idle', background: ['build'] },
                ],
          provider,
        )
        yield* waiting
        yield* TestClock.adjust(1000)
        const idle = yield* Clock.currentTimeMillis
        yield* untilTask(id, () => (beats.at(-1)?.at ?? 0) > idle)
        yield* TestClock.adjust(
          idle + ms - 1 - (yield* Clock.currentTimeMillis),
        )
        assert.isFalse(sessions[0]?.ended)
        assert.isFalse(sandboxes[0]?.ended)
        yield* TestClock.adjust(1)
        assert.isTrue(sessions[0]?.ended)
        assert.isTrue(sandboxes[0]?.ended)
        const paused = yield* untilTask(
          id,
          (t) => t.runs[run]?.state === 'paused',
        )
        assert.strictEqual(paused.state, 'waiting')
        const active = beats.at(-1)?.attempts[0]?.activeMs
        assert.strictEqual(active, 2500)
        assert.deepInclude(
          (yield* eventsOf(id)).find((e) => e.type === 'run.paused')?.payload,
          { reason: 'warm_period', active_ms: active },
        )
        yield* answer
        const done = yield* untilTask(id, (t) => t.state === 'finished')
        assert.deepInclude(done.runs[run], { attempt: 2, state: 'succeeded' })
        assert.lengthOf(sessions, 2)
        assert.include(sessions[1]?.messages[0], 'Which port?')
        assert.include(sessions[1]?.messages[0], '8080.')
      }),
    ),
)
