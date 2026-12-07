import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { Actor, Event, Trust } from '../../src/store/event.ts'

const event: Event = {
  task: 'tsk_01m904g9m0fparxt416r4hcvvb',
  cursor: 'e2.a80a2346',
  class: 'process',
  type: 'run.started',
  v: 1,
  run: 'run_01m904j938e4ysf3bc1z9s07zj',
  attempt: 1,
  actor: { kind: 'engine', id: 'engine' },
  trust: 'external',
  payload: {},
  salt: '000102030405060708090a0b0c0d0e0f',
  payload_hash: 'a'.repeat(64),
  prev_hash: '0'.repeat(64),
  hash_v: 1,
  hash: 'b'.repeat(64),
  at: '2026-01-01T00:00:01.000Z',
}

const decode = Schema.decodeUnknownEffect(Event)

describe('the shapes of an event', () => {
  it.effect('an event of a run decodes as it is', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* decode(event), event)
    }),
  )

  it.effect(
    'an event without a run, an attempt and a salt has no such members',
    () =>
      Effect.gen(function* () {
        const { run: _run, attempt: _attempt, salt: _salt, ...bare } = event
        const decoded = yield* decode(bare)
        assert.deepStrictEqual(decoded, bare)
        assert.isFalse(
          'run' in decoded || 'attempt' in decoded || 'salt' in decoded,
        )
      }),
  )

  const wrong: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ['an actor of another kind', { actor: { kind: 'robot', id: 'r' } }],
    ['an actor without an id', { actor: { kind: 'user' } }],
    ['another trust level', { trust: 'admin' }],
    ['another class', { class: 'other' }],
    [
      'a task that is not a task id',
      { task: 'run_01m904j938e4ysf3bc1z9s07zj' },
    ],
    ['a run that is not a run id', { run: 'tsk_01m904g9m0fparxt416r4hcvvb' }],
    ['an attempt of 0', { attempt: 0 }],
    ['a salt of 15 bytes', { salt: '000102030405060708090a0b0c0d0e' }],
    ['a hash in upper case', { hash: 'B'.repeat(64) }],
    ['a time in another form', { at: '2026-01-01T00:00:01Z' }],
  ]

  for (const [what, change] of wrong) {
    it.effect(`refuses ${what}`, () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(decode({ ...event, ...change }))
        assert.strictEqual(error._tag, 'SchemaError')
      }),
    )
  }

  it('an actor and a trust level are schemas of their own', () => {
    const actor = { kind: 'user', id: 'alice', name: 'alice' } as const
    assert.deepStrictEqual(Schema.decodeSync(Actor)(actor), actor)
    assert.deepStrictEqual(
      ['person', 'agent', 'external'].map((level) =>
        Schema.decodeUnknownSync(Trust)(level),
      ),
      ['person', 'agent', 'external'],
    )
    assert.deepStrictEqual(
      ['user', 'service', 'agent', 'engine', 'runner', 'outside'].map(
        (kind) => Schema.decodeUnknownSync(Actor)({ kind, id: 'x' }).kind,
      ),
      ['user', 'service', 'agent', 'engine', 'runner', 'outside'],
    )
  })
})
