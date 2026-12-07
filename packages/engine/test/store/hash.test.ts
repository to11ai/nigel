import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { Event } from '../../src/store/event.ts'
import {
  eventHash,
  newSalt,
  payloadHash,
  sha256,
} from '../../src/store/hash.ts'

const event: Event = {
  hash_v: 1,
  task: 'tsk_01m904g9m0fparxt416r4hcvvb',
  cursor: 'e1.d127d3b8',
  class: 'process',
  type: 'comment.added',
  v: 1,
  actor: { kind: 'user', id: 'alice', name: 'alice' },
  trust: 'person',
  payload: { text: 'x' },
  salt: '000102030405060708090a0b0c0d0e0f',
  payload_hash:
    'f88da2334636ce18918dd75f76ca074287c35785aa4fc800b4f6ec7795312547',
  prev_hash: '0'.repeat(64),
  hash: 'cc3ae60580a7dcef3de07ed9f3cad8c942f19a06582fe06d40ff13c0be006965',
  at: '2026-01-01T00:00:00.000Z',
}

describe('the hashes', () => {
  it('the SHA-256 of a text is that of its UTF-8 bytes', () => {
    assert.strictEqual(
      sha256(''),
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    )
    assert.strictEqual(
      sha256('{"text":"x"}'),
      'fcd1ccec08db6f78a81fee6c26da9e6b8d0d3ba58b4403713fffebcfaa6cf119',
    )
  })

  it.effect('a salt is 16 random bytes as 32 hex characters', () =>
    Effect.gen(function* () {
      const salts = new Set<string>()
      for (let made = 0; made < 100; made++) {
        const salt = yield* newSalt
        assert.match(salt, /^[0-9a-f]{32}$/u)
        salts.add(salt)
      }
      assert.strictEqual(salts.size, 100)
    }),
  )

  it.effect(
    'the hash of a payload is not the hash of its canonical form alone',
    () =>
      Effect.gen(function* () {
        const hash = yield* payloadHash('000102030405060708090a0b0c0d0e0f', {
          text: 'x',
        })
        assert.notStrictEqual(
          hash,
          'fcd1ccec08db6f78a81fee6c26da9e6b8d0d3ba58b4403713fffebcfaa6cf119',
        )
        assert.notStrictEqual(
          hash,
          yield* payloadHash('ffeeddccbbaa99887766554433221100', { text: 'x' }),
        )
      }),
  )

  it.effect(
    'the hash of a payload that the canonical form refuses is a CanonicalError',
    () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          payloadHash('000102030405060708090a0b0c0d0e0f', { text: 'a\ud83d' }),
        )
        assert.strictEqual(error._tag, 'CanonicalError')
        assert.strictEqual(error.at, '/text')
      }),
  )

  it.effect(
    'the hash of an event leaves out the payload, the salt and the hash',
    () =>
      Effect.gen(function* () {
        const { payload: _payload, salt: _salt, hash: _hash, ...hashed } = event
        const removed = {
          ...hashed,
          payload: { removed: { at: event.at, by: 'alice', reason: 'leak' } },
          hash: '1'.repeat(64),
        }
        assert.strictEqual(yield* eventHash(event), event.hash)
        assert.strictEqual(yield* eventHash(hashed), event.hash)
        assert.strictEqual(yield* eventHash(removed), event.hash)
      }),
  )

  it.effect('the hash of an event covers each of its other fields', () =>
    Effect.gen(function* () {
      const changes: ReadonlyArray<Partial<Event>> = [
        { cursor: 'e2.a80a2346' },
        { type: 'comment.changed' },
        { v: 2 },
        { run: 'run_01m904j938e4ysf3bc1z9s07zj' },
        { attempt: 1 },
        { actor: { kind: 'user', id: 'alice' } },
        { trust: 'external' },
        { payload_hash: '0'.repeat(64) },
        { prev_hash: '1'.repeat(64) },
        { at: '2026-01-01T00:00:00.001Z' },
      ]
      for (const change of changes) {
        assert.notStrictEqual(
          yield* eventHash({ ...event, ...change }),
          event.hash,
          JSON.stringify(change),
        )
      }
    }),
  )
})
