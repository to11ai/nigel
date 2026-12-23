import { assert, it } from '@effect/vitest'
import { Effect, Exit, Fiber, Scope, Stream } from 'effect'
import type { HarnessEvent, Session } from '../../src/harness/types.ts'

export const isPendingKey = (key: string) =>
  key === 'note' || key === 'boundary'

export interface SteeringFixture {
  readonly session: Session
  /** One snapshot per inference, with the user messages in conversation order. */
  readonly requests: ReadonlyArray<ReadonlyArray<string>>
  readonly submitted: Effect.Effect<string>
  /** Drain work up to the next controlled wait, including the event reader. */
  readonly settle: Effect.Effect<void>
  readonly release: Effect.Effect<void>
  /** Finish the tool scenario only after inspecting the follow-up inference. */
  readonly finish: Effect.Effect<void>
  readonly idleSnapshots: Effect.Effect<number>
  readonly acknowledge: Effect.Effect<void>
  readonly insert: Effect.Effect<void>
}

type Scenario =
  | 'tool'
  | 'generation'
  | 'permission'
  | 'late reply'
  | 'ignored interrupt'
  | 'exit'
  | 'rejection'
  | 'duplicate idle'

type Start<E> = (
  scenario: Scenario,
) => Effect.Effect<SteeringFixture, E, Scope.Scope>

function opener<E>(start: Start<E>) {
  return Effect.fnUntraced(function* (scenario: Scenario) {
    const scope = yield* Scope.fork(yield* Effect.scope)
    const fixture = yield* Scope.provide(scope)(start(scenario))
    const { session, settle, requests } = fixture
    const events: HarnessEvent[] = []
    const reader = yield* Effect.forkScoped(
      Stream.runForEach(session.events, (event) =>
        Effect.sync(() => {
          events.push(event)
        }),
      ),
    )
    yield* settle
    assert.isEmpty(requests)
    assert.strictEqual(
      yield* session.send('check the draft', 'prompt'),
      'next_turn',
    )
    yield* settle
    assert.deepStrictEqual(requests, [['check the draft']])
    const ends = () =>
      events
        .filter((event) => event.type === 'turn_end')
        .map((event) => [event.reason, event.delivered])
    assert.isEmpty(ends())
    const tools = () => events.filter((event) => event.type === 'tool_call')
    const pendingSend = Effect.fnUntraced(function* (
      message: string,
      key: string,
    ) {
      const pending = yield* Effect.forkScoped(session.send(message, key), {
        startImmediately: true,
      })
      assert.strictEqual(yield* fixture.submitted, key)
      return pending
    })
    return { ...fixture, events, ends, reader, tools, scope, pendingSend }
  })
}

function insertionContract<E>(start: Start<E>) {
  const open = opener(start)
  deliveryOutcomes(start)

  it.effect(
    'a comment joins once while the original tool runs to completion',
    () =>
      Effect.gen(function* () {
        const { pendingSend, tools, ends, requests, settle, release, finish } =
          yield* open('tool')
        const calls = () => tools().map((event) => [event.id, event.status])
        const id = tools()[0]?.id
        assert.deepStrictEqual(calls(), [[id, 'started']])
        const note = yield* pendingSend('include the appendix', 'note')
        yield* settle
        assert.deepStrictEqual(calls(), [[id, 'started']])
        assert.isEmpty(ends())
        yield* release
        yield* settle
        assert.deepStrictEqual(calls(), [
          [id, 'started'],
          [id, 'completed'],
        ])
        assert.isEmpty(ends())
        const history = ['check the draft', 'include the appendix']
        assert.deepStrictEqual(requests.slice(-2), [history, history])
        yield* finish
        yield* settle
        assert.deepStrictEqual(ends(), [['end', 2]])
        assert.strictEqual(yield* Fiber.join(note), 'during_turn')
        for (const request of requests)
          assert.isAtMost(
            request.filter((text) => text === 'include the appendix').length,
            1,
          )
      }),
  )

  it.effect(
    'messages during generation stay in order and a repeated key inserts once',
    () =>
      Effect.gen(function* () {
        const { session, events, ends, requests, settle, release } =
          yield* open('generation')
        assert.isTrue(events.some((event) => event.type === 'message'))
        for (const [text, key] of [
          ['first', 'b'],
          ['first', 'b'],
          ['second', 'c'],
        ] as const)
          assert.strictEqual(yield* session.send(text, key), 'during_turn')
        yield* settle
        assert.isEmpty(ends())
        yield* release
        yield* settle
        assert.deepStrictEqual(ends(), [['end', 3]])
        assert.deepStrictEqual(requests.at(-1), [
          'check the draft',
          'first',
          'second',
        ])
      }),
  )

  it.effect(
    'a comment does not decide permission and its pending reply does not block a decision',
    () =>
      Effect.gen(function* () {
        const { session, pendingSend, events, ends, settle, acknowledge } =
          yield* open('permission')
        const request = events.find((event) => event.type === 'permission')
        assert.isDefined(request)
        const note = yield* pendingSend('keep the draft', 'note')
        yield* settle
        assert.isEmpty(ends())
        assert.isUndefined(note.pollUnsafe())
        yield* session.decidePermission(request.id, 'deny')
        yield* settle
        assert.deepStrictEqual(ends(), [['end', 2]])
        assert.isUndefined(note.pollUnsafe())
        yield* acknowledge
        assert.strictEqual(yield* Fiber.join(note), 'during_turn')
      }),
  )
}

export function steeringContract<E>(start: Start<E>) {
  insertionContract(start)
  const open = opener(start)
  it.effect(
    'interrupt overtakes a pending reply and its late arrival cannot end the replacement',
    () =>
      Effect.gen(function* () {
        const {
          session,
          pendingSend,
          tools,
          ends,
          requests,
          settle,
          acknowledge,
          release,
        } = yield* open('late reply')
        const note = yield* pendingSend('keep the draft', 'note')
        const repeat = yield* Effect.forkScoped(
          session.send('keep the draft', 'note'),
        )
        yield* settle
        assert.isUndefined(note.pollUnsafe())
        assert.isUndefined(repeat.pollUnsafe())
        assert.deepStrictEqual(
          tools().map((event) => event.status),
          ['started'],
        )
        yield* session.interrupt()
        yield* settle
        assert.deepStrictEqual(ends(), [['cancelled', 2]])
        assert.isFalse(tools().some((event) => event.status === 'completed'))
        assert.isUndefined(note.pollUnsafe())
        assert.strictEqual(
          yield* session.send('replace it', 'redirect'),
          'next_turn',
        )
        yield* acknowledge
        for (const send of [note, repeat])
          assert.strictEqual(yield* Fiber.join(send), 'during_turn')
        yield* settle
        assert.deepStrictEqual(ends(), [['cancelled', 2]])
        assert.deepStrictEqual(requests.at(-1), [
          'check the draft',
          'keep the draft',
          'replace it',
        ])
        yield* release
        yield* settle
        assert.deepStrictEqual(ends(), [
          ['cancelled', 2],
          ['end', 3],
        ])
      }),
  )

  it.effect(
    'an ignored interrupt leaves work active until close releases a lost acknowledgement',
    () =>
      Effect.gen(function* () {
        const { session, pendingSend, tools, ends, settle, scope, reader } =
          yield* open('ignored interrupt')
        const note = yield* pendingSend('keep the draft', 'note')
        yield* settle
        assert.deepStrictEqual(
          tools().map((event) => event.status),
          ['started'],
        )
        yield* session.interrupt()
        yield* settle
        assert.isEmpty(ends())
        assert.isUndefined(note.pollUnsafe())
        yield* Scope.close(scope, Exit.void)
        assert.strictEqual(yield* Fiber.join(note), 'not_delivered')
        yield* Fiber.join(reader)
        assert.isFalse(tools().some((event) => event.status === 'completed'))
      }),
  )
}

function deliveryOutcomes<E>(start: Start<E>) {
  const open = opener(start)
  it.effect(
    'process exit fails the stream and an unacknowledged insertion without claiming rejection',
    () =>
      Effect.gen(function* () {
        const { session, pendingSend, settle, release, reader, ends } =
          yield* open('exit')
        const note = yield* pendingSend('keep the draft', 'note')
        yield* settle
        assert.isUndefined(note.pollUnsafe())
        yield* release
        yield* settle
        assert.isEmpty(ends())
        for (const operation of [
          Fiber.join(note),
          Fiber.join(reader),
          session.send('keep the draft', 'note'),
        ]) {
          const error = yield* Effect.flip(operation)
          assert.strictEqual(error._tag, 'HarnessError')
          assert.strictEqual(error.reason, 'harness_gone')
        }
      }),
  )

  it.effect(
    'confirmed rejection keeps the message out even after the turn ends',
    () =>
      Effect.gen(function* () {
        const { session, settle, release, requests, ends } =
          yield* open('rejection')
        assert.strictEqual(
          yield* session.send('discard', 'rejected'),
          'not_delivered',
        )
        yield* release
        yield* settle
        assert.deepStrictEqual(ends(), [['end', 1]])
        assert.strictEqual(
          yield* session.send('discard', 'rejected'),
          'not_delivered',
        )
        yield* settle
        for (const history of requests)
          assert.deepStrictEqual(history, ['check the draft'])
      }),
  )

  it.effect(
    'duplicate idle ends one turn and insertion after idle starts the next',
    () =>
      Effect.gen(function* () {
        const {
          pendingSend,
          settle,
          release,
          insert,
          requests,
          ends,
          idleSnapshots,
        } = yield* open('duplicate idle')
        const pending = yield* pendingSend('after idle', 'boundary')
        yield* settle
        assert.isUndefined(pending.pollUnsafe())
        yield* release
        yield* settle
        assert.deepStrictEqual(ends(), [['end', 1]])
        assert.strictEqual(yield* idleSnapshots, 2)
        assert.isUndefined(pending.pollUnsafe())
        for (const history of requests)
          assert.deepStrictEqual(history, ['check the draft'])
        yield* insert
        assert.strictEqual(yield* Fiber.join(pending), 'next_turn')
        yield* settle
        assert.deepStrictEqual(ends(), [['end', 1]])
        assert.deepStrictEqual(requests.at(-1), [
          'check the draft',
          'after idle',
        ])
        yield* release
        yield* settle
        assert.deepStrictEqual(ends(), [
          ['end', 1],
          ['end', 2],
        ])
      }),
  )
}
