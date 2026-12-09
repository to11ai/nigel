import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { gateDigest } from '../../src/engine/digest.ts'
import { sha256 } from '../../src/store/hash.ts'

const task = 'tsk_01m904g9m0fparxt416r4hcvvb'

describe('the digest of a gate', () => {
  it.effect(
    'is the SHA-256 of the task, the gate, the entry and the subject, and nothing else',
    () =>
      Effect.gen(function* () {
        const opening = {
          task,
          stage: 'plan',
          gate: 'plan_approval',
          entry: 1,
          subject: { summary: 'x' },
        }
        const digest = yield* gateDigest(opening)
        assert.match(digest, /^[0-9a-f]{64}$/u)
        assert.strictEqual(
          digest,
          sha256(
            `{"entry":1,"gate":"plan_approval","subject":{"summary":"x"},"task":"${task}"}`,
          ),
        )
      }),
  )

  it.effect('holds the subject of a signal gate as null', () =>
    Effect.gen(function* () {
      assert.strictEqual(
        yield* gateDigest({ task, gate: 'merged', entry: 2, subject: null }),
        sha256(`{"entry":2,"gate":"merged","subject":null,"task":"${task}"}`),
      )
    }),
  )

  it.effect('differs for the same subject at another entry', () =>
    Effect.gen(function* () {
      const digestAt = (entry: number) =>
        gateDigest({ task, gate: 'plan_approval', entry, subject: 'plan' })
      assert.notStrictEqual(yield* digestAt(1), yield* digestAt(2))
    }),
  )
})
