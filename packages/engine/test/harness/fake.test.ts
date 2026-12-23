import { assert, it } from '@effect/vitest'
import {
  Cause,
  Clock,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Scope,
  Stream,
} from 'effect'
import { TestClock } from 'effect/testing'
import { fakeHarnessAdapter } from '../../src/harness/fake.ts'
import type {
  EngineTools,
  HarnessAdapter,
  HarnessEvent,
} from '../../src/harness/types.ts'
import { fakeSandboxProvider } from '../../src/sandbox/fake.ts'
import { awaiting, firstPrompt } from '../helpers/receipts.ts'

const tools: EngineTools = {
  address: 'http://localhost',
  token: 'test',
  tools: [],
  connected: Effect.never,
  call: () => Effect.die('unexpected call'),
}

const spec = Effect.gen(function* () {
  const provider = yield* fakeSandboxProvider({ name: 'fake' })
  const sandbox = yield* provider.create({ id: 'session' })
  return { sandbox, instructions: 'Check', delegation: false, env: {}, tools }
})

it.effect(
  'a thrown script assertion reaches the sender, queued and later sends and the reader',
  () =>
    Effect.gen(function* () {
      const defect = new Error('unexpected turn')
      const fake = yield* fakeHarnessAdapter({
        script: () => {
          throw defect
        },
      })
      const session = yield* fake.start(yield* spec)
      const first = yield* Effect.forkScoped(
        Effect.exit(session.send('go', 'a')),
        { startImmediately: true },
      )
      const queued = yield* Effect.forkScoped(
        Effect.exit(session.send('more', 'b')),
        { startImmediately: true },
      )
      for (const exit of [
        yield* Fiber.join(first),
        yield* Fiber.join(queued),
        yield* Effect.exit(session.send('later', 'c')),
        yield* Effect.exit(Stream.runDrain(session.events)),
      ]) {
        if (exit._tag === 'Success') assert.fail('expected the script defect')
        assert.strictEqual(Cause.squash(exit.cause), defect)
      }
    }),
)

it.effect(
  'an error stop leaves the stream open but a broken adapter fails it and pending calls',
  () =>
    Effect.gen(function* () {
      const fake = yield* fakeHarnessAdapter({
        script: (turn) =>
          turn === 1
            ? [{ type: 'stop', reason: 'error' }]
            : [
                { type: 'wait', duration: '1 second' },
                { type: 'break', reason: 'protocol' },
              ],
      })
      const session = yield* fake.start(yield* spec)
      yield* session.send('go', 'a')
      assert.deepStrictEqual(
        yield* Stream.runCollect(Stream.take(session.events, 1)),
        [{ type: 'turn_end', delivered: 1, reason: 'error', background: [] }],
      )
      yield* session.send('more', 'b')
      const held = yield* Effect.forkScoped(
        Effect.flip(session.send('waiting', 'c')),
        { startImmediately: true },
      )
      yield* TestClock.adjust('1 second')
      const fault = yield* Effect.flip(Stream.runDrain(session.events))
      assert.strictEqual(fault._tag, 'HarnessError')
      assert.strictEqual(fault.reason, 'protocol')
      assert.strictEqual(yield* Fiber.join(held), fault)
      assert.strictEqual(yield* Effect.flip(session.send('late', 'd')), fault)
      assert.strictEqual(yield* Effect.flip(session.interrupt()), fault)
      assert.strictEqual(
        yield* Effect.flip(session.decidePermission('p', 'deny')),
        fault,
      )
      assert.deepStrictEqual(fake.record[0]?.messages, ['go', 'more'])
    }),
)

it.effect(
  'idle accepts a prompt and resumes the remaining steps only after the named delay',
  () =>
    Effect.gen(function* () {
      const fake = yield* fakeHarnessAdapter({
        script: (turn) =>
          turn === 1
            ? [
                { type: 'idle', background: ['checks'], after: '1 minute' },
                { type: 'say', text: 'checks passed' },
                { type: 'idle', background: ['watch'] },
                { type: 'say', text: 'never' },
              ]
            : [{ type: 'say', text: 'another turn' }],
      })
      const scope = yield* Scope.make()
      const session = yield* Scope.provide(scope)(fake.start(yield* spec))
      const events: HarnessEvent[] = []
      const reader = yield* Effect.forkScoped(
        Stream.runForEach(session.events, (event) =>
          Effect.sync(() => {
            events.push(event)
          }),
        ),
      )
      yield* session.send('go', 'a')
      assert.strictEqual(yield* session.send('more', 'b'), 'next_turn')
      yield* TestClock.adjust('59 seconds')
      assert.deepStrictEqual(events, [
        {
          type: 'turn_end',
          delivered: 1,
          reason: 'end',
          background: ['checks'],
        },
        { type: 'message', text: 'another turn' },
        { type: 'turn_end', delivered: 2, reason: 'end', background: [] },
      ])
      yield* TestClock.adjust('1 second')
      assert.lengthOf(events, 5)
      yield* Scope.close(scope, Exit.void)
      yield* Fiber.join(reader)
      assert.deepStrictEqual(events.slice(3), [
        { type: 'message', text: 'checks passed' },
        {
          type: 'turn_end',
          delivered: 2,
          reason: 'end',
          background: ['watch'],
          unprompted: true,
        },
      ])
      assert.deepStrictEqual(fake.record[0]?.messages, ['go', 'more'])
    }),
)

it.effect(
  'a due restart keeps its place ahead of the next prompt while messages can still join',
  () =>
    Effect.gen(function* () {
      const fake = yield* fakeHarnessAdapter({
        injectMidTurn: true,
        script: (turn) => {
          if (turn === 1)
            return [
              { type: 'idle', background: ['checks'], after: '1 second' },
              { type: 'say', text: 'checks passed' },
            ]
          if (turn === 2) return [{ type: 'hang' }]
          return [{ type: 'say', text: 'next prompt' }]
        },
      })
      const session = yield* fake.start(yield* spec)
      yield* session.send('go', 'a')
      yield* session.send('read', 'b')
      yield* TestClock.adjust('2 seconds')
      assert.strictEqual(yield* session.send('note', 'c'), 'during_turn')
      const queued = yield* Effect.forkScoped(session.send('next', 'd'), {
        startImmediately: true,
      })
      yield* session.interrupt()
      assert.strictEqual(yield* Fiber.join(queued), 'next_turn')
      const events = yield* Stream.runCollect(Stream.take(session.events, 6))
      assert.deepStrictEqual(
        events.filter((event) => event.type === 'message'),
        [
          { type: 'message', text: 'checks passed' },
          { type: 'message', text: 'next prompt' },
        ],
      )
    }),
)

it.effect('queueing a send does not insert it or confirm it', () =>
  Effect.gen(function* () {
    const insert = yield* Deferred.make<'insert' | 'reject' | 'cancel'>()
    const fake = yield* fakeHarnessAdapter({
      injectMidTurn: true,
      delivery: (key) => (key === 'b' ? { insert } : {}),
      script: () => [{ type: 'hang' }],
    })
    const session = yield* fake.start(yield* spec)
    yield* session.send('go', 'a')
    const send = () =>
      Effect.forkScoped(session.send('note', 'b'), { startImmediately: true })
    const first = yield* send()
    const repeat = yield* send()
    yield* TestClock.adjust('1 second')
    assert.deepStrictEqual(fake.record[0]?.keys, ['a'])
    assert.deepStrictEqual(fake.record[0]?.attempts, [
      { message: 'go', key: 'a' },
      { message: 'note', key: 'b' },
      { message: 'note', key: 'b' },
    ])
    assert.isUndefined(first.pollUnsafe())
    assert.isUndefined(repeat.pollUnsafe())
    yield* Deferred.succeed(insert, 'insert')
    assert.strictEqual(yield* Fiber.join(first), 'during_turn')
    assert.strictEqual(yield* Fiber.join(repeat), 'during_turn')
    assert.strictEqual(yield* session.send('note', 'c'), 'during_turn')
    assert.deepStrictEqual(fake.record[0]?.joined, ['note', 'note'])
    assert.deepStrictEqual(fake.record[0]?.keys, ['a', 'b', 'c'])
  }),
)

it.effect(
  'interrupting a send after insertion preserves its reply for a repeat',
  () =>
    Effect.gen(function* () {
      const reply = yield* Deferred.make<void>()
      const inserted = yield* Deferred.make<void>()
      const key = 'run:2:message:1'
      const prompt = firstPrompt('run', 2, { reply })
      const fake = yield* fakeHarnessAdapter({
        delivery: prompt.delivery,
        script: (_, __, record) => {
          if (record.keys[0] === key) Deferred.doneUnsafe(inserted, Effect.void)
          return [{ type: 'hang' }]
        },
      })
      const adapter = prompt.adapter(fake)
      const previous = yield* adapter.start(yield* spec)
      const session = yield* adapter.start(yield* spec)
      const accepted = yield* Effect.forkScoped(prompt.accepted, {
        startImmediately: true,
      })
      assert.strictEqual(
        yield* previous.send('go', 'run:1:message:1'),
        'next_turn',
      )
      assert.isUndefined(accepted.pollUnsafe(), 'another attempt')
      const first = yield* Effect.forkScoped(session.send('go', key))
      yield* awaiting(`insertion ${key}`, Deferred.await(inserted))
      yield* prompt.offered
      assert.strictEqual(yield* Clock.currentTimeMillis, 0, 'prompt inserted')
      assert.isUndefined(accepted.pollUnsafe(), 'inserted without a reply')
      yield* Fiber.interrupt(first)
      yield* Deferred.succeed(reply, undefined)
      assert.strictEqual(yield* session.send('go', key), 'next_turn')
      yield* Fiber.join(accepted)
      assert.deepStrictEqual(fake.record[1]?.keys, [key])
    }),
)

it.effect.each(['reject', 'cancel'] as const)(
  '%s before insertion leaves no prompt',
  (decision) =>
    Effect.gen(function* () {
      const insert = yield* Deferred.make<'insert' | 'reject' | 'cancel'>()
      const fake = yield* fakeHarnessAdapter({
        delivery: () => ({ insert }),
        script: () => [],
      })
      const session = yield* fake.start(yield* spec)
      const send = yield* Effect.forkScoped(session.send('go', 'a'), {
        startImmediately: true,
      })
      yield* Deferred.succeed(insert, decision)
      assert.strictEqual(yield* Fiber.join(send), 'not_delivered')
      assert.strictEqual(yield* session.send('go', 'a'), 'not_delivered')
      assert.isEmpty(fake.record[0]?.messages)
    }),
)

it.effect(
  'a late reply survives a permission decision, idle and an interrupt of resumed work',
  () =>
    Effect.gen(function* () {
      const reply = yield* Deferred.make<void>()
      const fake = yield* fakeHarnessAdapter({
        injectMidTurn: true,
        delivery: (key) => (key === 'b' ? { reply } : {}),
        script: () => [
          {
            type: 'permission',
            id: 'p',
            kind: 'edit',
            subject: 'draft',
            title: 'write',
            allow: [],
            deny: [{ type: 'fail', text: 'denied' }],
          },
          { type: 'idle', background: ['checks'], after: '1 second' },
          { type: 'say', text: 'resumed' },
          { type: 'hang' },
        ],
      })
      const session = yield* fake.start(yield* spec)
      assert.strictEqual(yield* session.send('go', 'a'), 'next_turn')
      const take = () => Stream.runCollect(Stream.take(session.events, 1))
      const request = (yield* take())[0]
      assert(request?.type === 'permission')
      const note = yield* Effect.forkScoped(session.send('note', 'b'), {
        startImmediately: true,
      })
      yield* TestClock.adjust('1 second')
      assert.deepStrictEqual(fake.record[0]?.joined, ['note'])
      assert.isUndefined(note.pollUnsafe())
      yield* session.decidePermission(request.id, 'allow')
      assert.deepStrictEqual(yield* take(), [
        {
          type: 'turn_end',
          reason: 'end',
          delivered: 2,
          background: ['checks'],
        },
      ])
      yield* TestClock.adjust('1 second')
      assert.deepStrictEqual(yield* take(), [
        { type: 'message', text: 'resumed' },
      ])
      yield* session.interrupt()
      assert.deepStrictEqual(yield* take(), [
        {
          type: 'turn_end',
          reason: 'cancelled',
          delivered: 2,
          background: [],
          unprompted: true,
        },
      ])
      assert.isUndefined(note.pollUnsafe())
      yield* Deferred.succeed(reply, undefined)
      assert.strictEqual(yield* Fiber.join(note), 'during_turn')
      assert.deepStrictEqual(fake.record[0]?.keys, ['a', 'b'])
    }),
)

it.effect.each(['harness_gone', 'protocol', 'close'] as const)(
  '%s after insertion releases every sender without confirming',
  (end) =>
    Effect.gen(function* () {
      const reply = yield* Deferred.make<void>()
      const fake = yield* fakeHarnessAdapter({
        delivery: () => ({ reply }),
        script: () => [
          { type: 'say', text: 'working' },
          { type: 'wait', duration: '1 second' },
          end === 'close' ? { type: 'hang' } : { type: 'break', reason: end },
        ],
      })
      const scope = yield* Scope.make()
      const session = yield* Scope.provide(scope)(fake.start(yield* spec))
      const send = () =>
        Effect.forkScoped(Effect.exit(session.send('go', 'a')), {
          startImmediately: true,
        })
      const first = yield* send()
      const repeat = yield* send()
      assert.deepStrictEqual(
        yield* Stream.runCollect(Stream.take(session.events, 1)),
        [{ type: 'message', text: 'working' }],
      )
      yield* TestClock.adjust('1 second')
      yield* Scope.close(scope, Exit.void)
      yield* Deferred.succeed(reply, undefined)
      const fault =
        end === 'close'
          ? undefined
          : yield* Effect.flip(Stream.runDrain(session.events))
      if (fault) assert.strictEqual(fault.reason, end)
      for (const caller of [first, repeat]) {
        const result = yield* Fiber.join(caller)
        if (fault) assert.strictEqual(yield* Effect.flip(result), fault)
        else assert.strictEqual(yield* result, 'not_delivered')
      }
      assert.deepStrictEqual(fake.record[0]?.keys, ['a'])
    }),
)

it.effect(
  'closing before insertion releases both senders and discards a late insertion',
  () =>
    Effect.gen(function* () {
      const insert = yield* Deferred.make<'insert' | 'reject' | 'cancel'>()
      const fake = yield* fakeHarnessAdapter({
        delivery: () => ({ insert }),
        script: () => [],
      })
      const scope = yield* Scope.make()
      const session = yield* Scope.provide(scope)(fake.start(yield* spec))
      const send = () =>
        Effect.forkScoped(session.send('go', 'a'), { startImmediately: true })
      const first = yield* send()
      const repeat = yield* send()
      yield* TestClock.adjust('1 second')
      assert.isUndefined(first.pollUnsafe())
      assert.isUndefined(repeat.pollUnsafe())
      yield* Scope.close(scope, Exit.void)
      assert.strictEqual(yield* Fiber.join(first), 'not_delivered')
      assert.strictEqual(yield* Fiber.join(repeat), 'not_delivered')
      yield* Deferred.succeed(insert, 'insert')
      yield* TestClock.adjust('1 second')
      assert.deepStrictEqual(fake.record[0]?.messages, [])
      assert.deepStrictEqual(fake.record[0]?.keys, [])
    }),
)

it.effect('closing releases a pending reply before slow cleanup finishes', () =>
  Effect.gen(function* () {
    const reply = yield* Deferred.make<void>()
    const cleanup = yield* Deferred.make<void>()
    const fake = yield* fakeHarnessAdapter({
      cleanup: Deferred.await(cleanup),
      delivery: () => ({ reply }),
      script: () => [],
    })
    const scope = yield* Scope.make()
    const session = yield* Scope.provide(scope)(fake.start(yield* spec))
    const send = yield* Effect.forkScoped(session.send('go', 'a'))
    yield* Stream.runDrain(Stream.take(session.events, 1))
    const close = yield* Effect.forkScoped(Scope.close(scope, Exit.void))
    yield* TestClock.adjust('1 second')
    const beforeCleanup = send.pollUnsafe()
    yield* Deferred.succeed(cleanup, undefined)
    yield* Fiber.join(close)
    assert.deepStrictEqual(beforeCleanup, Exit.succeed('not_delivered'))
  }),
)

it.effect('a hanging turn accepts an interrupt as soon as send answers', () =>
  Effect.gen(function* () {
    const fake = yield* fakeHarnessAdapter({
      injectMidTurn: true,
      script: (turn) =>
        turn === 1 ? [{ type: 'hang', background: ['checks'] }] : [],
    })
    const session = yield* fake.start(yield* spec)
    assert.strictEqual(yield* session.send('go', 'a'), 'next_turn')
    yield* session.interrupt()
    assert.strictEqual(yield* session.send('more', 'b'), 'next_turn')
    assert.deepStrictEqual(
      yield* Stream.runCollect(Stream.take(session.events, 2)),
      [
        {
          type: 'turn_end',
          delivered: 1,
          reason: 'cancelled',
          background: ['checks'],
        },
        { type: 'turn_end', delivered: 2, reason: 'end', background: [] },
      ],
    )
    assert.deepStrictEqual(fake.record[0]?.keys, ['a', 'b'])
  }),
)

it.effect('concurrent sends join the first turn when it hangs', () =>
  Effect.gen(function* () {
    const fake = yield* fakeHarnessAdapter({
      injectMidTurn: true,
      script: () => [{ type: 'hang' }],
    })
    const session = yield* fake.start(yield* spec)
    const first = yield* Effect.forkScoped(session.send('go', 'a'), {
      startImmediately: true,
    })
    const second = yield* Effect.forkScoped(session.send('note', 'b'), {
      startImmediately: true,
    })
    assert.strictEqual(yield* Fiber.join(first), 'next_turn')
    yield* TestClock.adjust('1 minute')
    assert.isDefined(second.pollUnsafe())
    assert.strictEqual(yield* Fiber.join(second), 'during_turn')
    assert.deepStrictEqual(fake.record[0]?.joined, ['note'])
  }),
)

it.effect(
  'a message joins a waiting turn once without advancing its number',
  () =>
    Effect.gen(function* () {
      const fake = yield* fakeHarnessAdapter({
        injectMidTurn: true,
        script: (turn) => [
          { type: 'wait', duration: '1 minute' },
          { type: 'say', text: `turn ${turn}` },
        ],
      })
      assert.isTrue(fake.capabilities.injectMidTurn)
      const session = yield* fake.start(yield* spec)
      yield* session.send('go', 'a')
      const events = yield* Effect.forkScoped(
        Stream.runCollect(Stream.take(session.events, 4)),
      )
      yield* TestClock.adjust('59 seconds')
      assert.strictEqual(yield* session.send('note', 'b'), 'during_turn')
      yield* TestClock.adjust('1 second')
      assert.strictEqual(yield* session.send('again', 'b'), 'during_turn')
      assert.strictEqual(yield* session.send('more', 'c'), 'next_turn')
      yield* TestClock.adjust('1 minute')
      assert.deepStrictEqual(yield* Fiber.join(events), [
        { type: 'message', text: 'turn 1' },
        { type: 'turn_end', delivered: 2, reason: 'end', background: [] },
        { type: 'message', text: 'turn 2' },
        { type: 'turn_end', delivered: 3, reason: 'end', background: [] },
      ])
      assert.deepStrictEqual(fake.record[0]?.joined, ['note'])
      assert.deepStrictEqual(fake.record[0]?.messages, ['go', 'note', 'more'])
      assert.deepStrictEqual(fake.record[0]?.keys, ['a', 'b', 'c'])
    }),
)

it.effect(
  'an interrupt releases held sends in order, once per key, and closing releases the rest',
  () =>
    Effect.gen(function* () {
      const fake = yield* fakeHarnessAdapter({
        script: (turn, message) => [
          { type: 'say', text: `${turn}: ${message}` },
          turn === 1 ? { type: 'hang' } : { type: 'stuck' },
        ],
      })
      const scope = yield* Scope.make()
      const session = yield* Scope.provide(scope)(fake.start(yield* spec))
      yield* session.send('go', 'a')
      const hold = (message: string, key: string) =>
        Effect.forkScoped(session.send(message, key), {
          startImmediately: true,
        })
      const second = yield* hold('second', 'b')
      const retry = yield* hold('again', 'b')
      const last = yield* hold('last', 'c')
      yield* TestClock.adjust('1 minute')
      assert.isUndefined(second.pollUnsafe())
      assert.isUndefined(retry.pollUnsafe())
      yield* session.interrupt()
      assert.strictEqual(yield* Fiber.join(second), 'next_turn')
      assert.strictEqual(yield* Fiber.join(retry), 'next_turn')
      yield* session.interrupt()
      yield* TestClock.adjust('1 minute')
      assert.isUndefined(last.pollUnsafe())
      assert.deepStrictEqual(
        yield* Stream.runCollect(Stream.take(session.events, 3)),
        [
          { type: 'message', text: '1: go' },
          {
            type: 'turn_end',
            delivered: 1,
            reason: 'cancelled',
            background: [],
          },
          { type: 'message', text: '2: second' },
        ],
      )
      yield* Scope.close(scope, Exit.void)
      assert.strictEqual(yield* Fiber.join(last), 'not_delivered')
      assert.strictEqual(yield* session.send('late', 'd'), 'not_delivered')
      assert.strictEqual(yield* session.send('repeat', 'a'), 'next_turn')
      assert.deepStrictEqual(fake.record[0]?.messages, ['go', 'second'])
      assert.deepStrictEqual(fake.record[0]?.keys, ['a', 'b'])
      assert.isTrue(fake.record[0]?.ended)
    }),
)

it.effect(
  'only the matching permission decision selects a branch and a failure ends the turn',
  () =>
    Effect.gen(function* () {
      const request = {
        type: 'permission',
        id: 'a',
        kind: 'edit',
        subject: 'draft',
        title: 'write',
      } as const
      const fake = yield* fakeHarnessAdapter({
        script: () => [
          {
            ...request,
            allow: [{ type: 'say', text: 'allowed' }],
            deny: [{ type: 'fail', text: 'denied' }],
          },
          { type: 'say', text: 'done' },
        ],
      })
      const session = yield* fake.start(yield* spec)
      for (const decision of ['deny', 'allow'] as const) {
        yield* session.send('go', decision)
        const [event] = yield* Stream.runCollect(Stream.take(session.events, 1))
        assert(event?.type === 'permission')
        assert.deepStrictEqual(event, { ...request, id: event.id })
        yield* session.decidePermission(
          'other',
          decision === 'deny' ? 'allow' : 'deny',
        )
        yield* session.decidePermission(event.id, decision)
        const expected: HarnessEvent[] =
          decision === 'deny'
            ? [
                {
                  type: 'turn_end',
                  delivered: 1,
                  reason: 'error',
                  detail: 'denied',
                  background: [],
                },
              ]
            : [
                { type: 'message', text: 'allowed' },
                { type: 'message', text: 'done' },
                {
                  type: 'turn_end',
                  delivered: 2,
                  reason: 'end',
                  background: [],
                },
              ]
        assert.deepStrictEqual(
          yield* Stream.runCollect(
            Stream.take(session.events, expected.length),
          ),
          expected,
        )
      }
    }),
)

it.effect(
  'reports only the supplied data and ends once for every stop reason',
  () =>
    Effect.gen(function* () {
      const resetAt = '2026-12-12T13:00:00Z'
      const input = yield* spec
      for (const reason of [
        'end',
        'cancelled',
        'refused',
        'limit',
        'login',
        'quota',
        'owner_limit',
        'rate_limit',
        'overloaded',
        'unreachable',
        'unsupported',
        'error',
      ] as const) {
        const fake = yield* fakeHarnessAdapter({
          script: () => [
            { type: 'notice', text: 'shortening' },
            { type: 'compact', summary: 'notes' },
            { type: 'compact' },
            { type: 'usage', tokens: [] },
            { type: 'stop', reason, detail: 'done', resetAt },
            { type: 'say', text: 'too late' },
          ],
        })
        const session = yield* fake.start(input)
        yield* session.send('go', 'one')
        assert.deepStrictEqual(
          yield* Stream.runCollect(Stream.take(session.events, 5)),
          [
            { type: 'notice', text: 'shortening' },
            { type: 'compaction', summary: 'notes' },
            { type: 'compaction' },
            { type: 'usage', tokens: [] },
            {
              type: 'turn_end',
              delivered: 1,
              reason,
              detail: 'done',
              resetAt,
              background: [],
            },
          ],
        )
      }
    }),
)

it.effect(
  'only the selected start fails, with the reason and its evidence',
  () =>
    Effect.gen(function* () {
      const input = yield* spec
      const cause = new Error('missing program')
      for (const failure of [
        { reason: 'harness_version' },
        { reason: 'tool_server' },
        {
          reason: 'mode_not_confirmed',
          requestedMode: 'ask',
          foundMode: 'auto',
        },
        { reason: 'not_started', cause },
      ] as const) {
        const fake = yield* fakeHarnessAdapter({
          script: () => [],
          failStart: { ...failure, start: 2 },
        })
        yield* fake.start(input)
        const error = yield* Effect.flip(fake.start(input))
        assert.strictEqual(error._tag, 'HarnessStartError')
        assert.strictEqual(error.reason, failure.reason)
        if (failure.reason === 'mode_not_confirmed') {
          assert.strictEqual(error.requestedMode, 'ask')
          assert.strictEqual(error.foundMode, 'auto')
        }
        if (failure.reason === 'not_started')
          assert.strictEqual(error.cause, cause)
        yield* fake.start(input)
        assert.lengthOf(fake.record, 2)
      }
    }),
)

it.effect(
  'starts without a connection and keeps both streams open until the session ends',
  () =>
    Effect.gen(function* () {
      const provider = yield* fakeSandboxProvider({ name: 'fake' })
      const sandbox = yield* provider.create({ id: 'one' })
      const fake = yield* fakeHarnessAdapter({
        script: (turn, message, session) => [
          {
            type: 'say',
            text: `${turn}: ${message}\n${session.env.STAGE} in ${session.config}`,
          },
        ],
      })
      const adapter: HarnessAdapter = fake
      const scope = yield* Scope.make()
      const session = yield* Scope.provide(scope)(
        adapter.start({
          sandbox,
          instructions: 'Check',
          delegation: false,
          env: { STAGE: 'build' },
          tools,
        }),
      )
      assert.deepStrictEqual(fake.record, [
        {
          env: { STAGE: 'build' },
          delegation: false,
          config: sandbox.config,
          attempts: [],
          messages: [],
          joined: [],
          keys: [],
          interrupts: 0,
          ended: false,
        },
      ])
      const raw = yield* Effect.forkScoped(Stream.runCollect(session.raw))
      assert.strictEqual(yield* session.send('go', 'k'), 'next_turn')
      const expected: HarnessEvent[] = [
        { type: 'message', text: `1: go\nbuild in ${sandbox.config}` },
        { type: 'turn_end', reason: 'end', background: [], delivered: 1 },
      ]
      const events = yield* Stream.runCollect(Stream.take(session.events, 2))
      assert.deepStrictEqual(events, expected)
      assert.isUndefined(raw.pollUnsafe())
      yield* Scope.close(scope, Exit.void)
      assert.deepStrictEqual(yield* Stream.runCollect(session.events), [])
      assert.strictEqual(
        Buffer.concat(yield* Fiber.join(raw)).toString(),
        expected.map((event) => `${JSON.stringify(event)}\n`).join(''),
      )
      assert.deepStrictEqual(fake.record, [
        {
          env: { STAGE: 'build' },
          delegation: false,
          config: sandbox.config,
          attempts: [{ message: 'go', key: 'k' }],
          messages: ['go'],
          joined: [],
          keys: ['k'],
          interrupts: 0,
          ended: true,
        },
      ])
    }),
)

it.effect(
  'declares its capabilities and reports versions only when configured',
  () =>
    Effect.gen(function* () {
      const script = () => []
      const adapter: HarnessAdapter = yield* fakeHarnessAdapter({
        script,
        name: 'acme',
        versions: ['acme@1', 'wrapper@2'],
      })
      assert.strictEqual(adapter.name, 'acme')
      assert.deepStrictEqual(adapter.versions, ['acme@1', 'wrapper@2'])
      assert.strictEqual(adapter.engineTools, 'call')
      assert.strictEqual(adapter.skillsFolder, 'skills')
      assert.deepStrictEqual(adapter.capabilities, {
        resume: false,
        injectMidTurn: false,
        interrupt: true,
        permissionRequests: true,
        usage: true,
        isolatedSettings: true,
        modelRoute: false,
        clientTools: false,
        backgroundList: true,
        compaction: true,
        subAgents: false,
      })
      const plain: HarnessAdapter = yield* fakeHarnessAdapter({ script })
      assert.strictEqual(plain.name, 'fake')
      assert.isUndefined(plain.versions)
    }),
)

it.effect(
  'accepts the prompt before the tool replies and resumes in order even on refusal',
  () =>
    Effect.gen(function* () {
      const provider = yield* fakeSandboxProvider({ name: 'fake' })
      const sandbox = yield* provider.create({ id: 'tools' })
      const called = yield* Deferred.make<{ name: string; args: unknown }>()
      const reply = yield* Deferred.make<void>()
      const adapter: HarnessAdapter = yield* fakeHarnessAdapter({
        script: () => [
          { type: 'say', text: 'checking' },
          { type: 'call', name: 'post_update', args: { text: 'ready' } },
          {
            type: 'tool_call',
            id: 'a',
            kind: 'read',
            title: 'notes',
            subAgent: 'alice',
          },
          {
            type: 'tool_call',
            id: 'b',
            kind: 'edit',
            title: 'draft',
            startOnly: true,
          },
        ],
      })
      const session = yield* adapter.start({
        sandbox,
        instructions: 'Check',
        delegation: false,
        env: {},
        tools: {
          ...tools,
          call: (name, args) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(called, { name, args })
              yield* Deferred.await(reply)
              return { ok: false, fault: 'limit', message: 'full' } as const
            }),
        },
      })
      assert.strictEqual(yield* session.send('go', 'k'), 'next_turn')
      const events = yield* Effect.forkScoped(
        Stream.runCollect(Stream.take(session.events, 5)),
        { startImmediately: true },
      )
      assert.deepStrictEqual(yield* Deferred.await(called), {
        name: 'post_update',
        args: { text: 'ready' },
      })
      assert.isUndefined(events.pollUnsafe())
      yield* Deferred.succeed(reply, undefined)
      assert.deepStrictEqual(yield* Fiber.join(events), [
        { type: 'message', text: 'checking' },
        {
          type: 'tool_call',
          id: 'a',
          kind: 'read',
          title: 'notes',
          subAgent: 'alice',
          status: 'started',
        },
        {
          type: 'tool_call',
          id: 'a',
          kind: 'read',
          title: 'notes',
          subAgent: 'alice',
          status: 'completed',
        },
        {
          type: 'tool_call',
          id: 'b',
          kind: 'edit',
          title: 'draft',
          status: 'started',
        },
        { type: 'turn_end', delivered: 1, reason: 'end', background: [] },
      ])
    }),
)

it.effect('an interrupt ends a turn waiting for a tool exactly once', () =>
  Effect.gen(function* () {
    const provider = yield* fakeSandboxProvider({ name: 'fake' })
    const sandbox = yield* provider.create({ id: 'cancel' })
    const adapter: HarnessAdapter = yield* fakeHarnessAdapter({
      script: () => [
        { type: 'call', name: 'get_task', args: {} },
        { type: 'say', text: 'too late' },
      ],
    })
    const called = yield* Deferred.make<void>()
    const session = yield* Effect.scoped(
      Effect.gen(function* () {
        const active = yield* adapter.start({
          sandbox,
          instructions: 'Check',
          delegation: false,
          env: {},
          tools: {
            ...tools,
            call: () =>
              Effect.andThen(Deferred.succeed(called, undefined), Effect.never),
          },
        })
        yield* active.send('go', 'one')
        yield* Deferred.await(called)
        yield* active.interrupt()
        yield* active.interrupt()
        return active
      }),
    )
    assert.deepStrictEqual(yield* Stream.runCollect(session.events), [
      { type: 'turn_end', delivered: 1, reason: 'cancelled', background: [] },
    ])
  }),
)
