import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { gateDigest } from '../../src/engine/digest.ts'
import { sha256 } from '../../src/store/hash.ts'

const task = 'tsk_01m904g9m0fparxt416r4hcvvb'
const salt = '000102030405060708090a0b0c0d0e0f'

describe('the digest of a gate', () => {
  it.effect(
    'is the SHA-256 of the task, the gate, the entry, the subject and the salt, and nothing else',
    () =>
      Effect.gen(function* () {
        const opening = {
          task,
          stage: 'plan',
          gate: 'plan_approval',
          entry: 1,
          subject: { summary: 'x' },
          salt,
        }
        const digest = yield* gateDigest(opening)
        assert.match(digest, /^[0-9a-f]{64}$/u)
        assert.strictEqual(
          digest,
          sha256(
            `{"entry":1,"gate":"plan_approval","salt":"${salt}","subject":{"summary":"x"},"task":"${task}"}`,
          ),
        )
      }),
  )

  it.effect('holds the subject of a signal gate as null', () =>
    Effect.gen(function* () {
      assert.strictEqual(
        yield* gateDigest({
          task,
          gate: 'merged',
          entry: 2,
          subject: null,
          salt,
        }),
        sha256(
          `{"entry":2,"gate":"merged","salt":"${salt}","subject":null,"task":"${task}"}`,
        ),
      )
    }),
  )

  it.effect('differs for the same subject at another entry', () =>
    Effect.gen(function* () {
      const digestAt = (entry: number) =>
        gateDigest({
          task,
          gate: 'plan_approval',
          entry,
          subject: 'plan',
          salt,
        })
      assert.notStrictEqual(yield* digestAt(1), yield* digestAt(2))
    }),
  )

  it.effect('differs for the same opening with another salt', () =>
    Effect.gen(function* () {
      const digestWith = (other: string) =>
        gateDigest({
          task,
          gate: 'plan_approval',
          entry: 1,
          subject: 'plan',
          salt: other,
        })
      assert.notStrictEqual(
        yield* digestWith(salt),
        yield* digestWith('f0e1d2c3b4a5968778695a4b3c2d1e0f'),
      )
    }),
  )
})
