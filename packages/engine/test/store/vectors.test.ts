import { readFileSync } from 'node:fs'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { gateDigest } from '../../src/engine/digest.ts'
import { canonical } from '../../src/store/canonical.ts'
import { cursorOf } from '../../src/store/cursor.ts'
import { HashedEvent } from '../../src/store/event.ts'
import { eventHash, payloadHash, sha256 } from '../../src/store/hash.ts'

// The vectors ship with the schemas of the events. They were worked out apart
// from this code, so a vector that fails shows a fault of the code.
const vectors = JSON.parse(
  readFileSync(
    new URL('../../schemas/events/vectors.json', import.meta.url),
    'utf8',
  ),
)

describe('the test vectors', () => {
  for (const [index, vector] of vectors.canonical.entries()) {
    it.effect(`canonical form ${index + 1} holds`, () =>
      Effect.gen(function* () {
        assert.strictEqual(yield* canonical(vector.value), vector.canonical)
      }),
    )
  }

  for (const [index, vector] of vectors.payload_hash.entries()) {
    it.effect(`payload hash ${index + 1} holds`, () =>
      Effect.gen(function* () {
        assert.strictEqual(
          yield* payloadHash(vector.salt, vector.payload),
          vector.payload_hash,
        )
      }),
    )
  }

  for (const [index, vector] of vectors.hash.entries()) {
    it.effect(`event hash ${index + 1} holds`, () =>
      Effect.gen(function* () {
        assert.strictEqual(yield* eventHash(vector.event), vector.hash)
      }),
    )

    it(`event ${index + 1} has the shape of the fields that a hash covers`, () => {
      assert.deepStrictEqual(
        Schema.decodeUnknownSync(HashedEvent)(vector.event, {
          onExcessProperty: 'error',
        }),
        vector.event,
      )
    })

    it(`the cursor of event ${index + 1} holds`, () => {
      assert.strictEqual(
        cursorOf(vector.event.task, index + 1),
        vector.event.cursor,
      )
    })
  }

  for (const [index, vector] of vectors.gate_digest.entries()) {
    it.effect(`gate digest ${index + 1} holds`, () =>
      Effect.gen(function* () {
        assert.strictEqual(yield* canonical(vector.input), vector.canonical)
        assert.strictEqual(sha256(vector.canonical), vector.digest)
        assert.strictEqual(yield* gateDigest(vector.input), vector.digest)
      }),
    )
  }

  it('there are the vectors of the spec', () => {
    assert.deepStrictEqual(
      [
        vectors.canonical,
        vectors.payload_hash,
        vectors.hash,
        vectors.gate_digest,
      ].map((list) => list.length),
      [2, 2, 3, 3],
    )
  })

  it('the first two gate digests differ only in the entry', () => {
    const [first, second] = vectors.gate_digest
    assert.deepStrictEqual(
      { ...second.input, entry: first.input.entry },
      first.input,
    )
    assert.notStrictEqual(second.input.entry, first.input.entry)
  })

  it('each gate digest covers a salt of 16 bytes', () => {
    for (const { input, canonical } of vectors.gate_digest) {
      assert.match(input.salt, /^[0-9a-f]{32}$/u)
      assert.include(canonical, `"salt":"${input.salt}"`)
    }
  })

  it('each event vector names the hash of the one before it', () => {
    const [first, second, third] = vectors.hash
    assert.strictEqual(first.event.prev_hash, '0'.repeat(64))
    assert.strictEqual(second.event.prev_hash, first.hash)
    assert.strictEqual(third.event.prev_hash, second.hash)
  })
})
