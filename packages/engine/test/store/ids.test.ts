import { assert, describe, it } from '@effect/vitest'
import { DateTime, Effect } from 'effect'
import { decodeId, isId, newId } from '../../src/store/ids.ts'

describe('an id', () => {
  it('the example id of the design decodes to its UUID and its time', () => {
    const decoded = decodeId('tsk_01m904g9m0fparxt416r4hcvvb')
    assert.deepStrictEqual(decoded && { ...decoded, time: undefined }, {
      kind: 'tsk',
      uuid: '01a24048-2680-7d95-8ee8-813609166f6b',
      time: undefined,
    })
    assert.strictEqual(
      decoded && DateTime.formatIso(decoded.time),
      '2026-12-04T09:00:00.000Z',
    )
  })

  it.effect('is its kind, `_` and 26 characters for the time it is given', () =>
    Effect.gen(function* () {
      const time = DateTime.makeUnsafe('2026-12-04T09:00:00.000Z')
      for (const kind of ['prj', 'tsk', 'run'] as const) {
        const id = yield* newId(kind, time)
        assert.match(id, new RegExp(`^${kind}_[0-9a-hjkmnp-tv-z]{26}$`, 'u'))
        assert.strictEqual(id.slice(4, 14), '01m904g9m0')
        assert.strictEqual(decodeId(id)?.kind, kind)
        assert.isTrue(
          DateTime.Equivalence(decodeId(id)?.time as DateTime.Utc, time),
        )
        // The version 7, and the variant of RFC 9562.
        assert.match(
          decodeId(id)?.uuid as string,
          /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
        )
      }
    }),
  )

  it.effect('ids sort by their time, and two ids of one moment differ', () =>
    Effect.gen(function* () {
      const times = [
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.001Z',
        '2026-12-04T09:00:00.000Z',
        '2031-06-30T12:00:00.000Z',
      ].map((text) => DateTime.makeUnsafe(text))
      const ids = []
      for (const time of times.toReversed()) ids.push(yield* newId('tsk', time))
      assert.deepStrictEqual(ids.toSorted(), ids.toReversed())

      const moment = times[0] as DateTime.Utc
      const same = new Set<string>()
      for (let made = 0; made < 100; made++) {
        same.add(yield* newId('run', moment))
      }
      assert.strictEqual(same.size, 100)
    }),
  )

  it('says whether a text is an id of a kind', () => {
    const id = 'tsk_01m904g9m0fparxt416r4hcvvb'
    assert.isTrue(isId('tsk', id))
    assert.isFalse(isId('run', id))
    assert.isFalse(isId('prj', id))
    const not = [
      'tsk_01m904g9m0fparxt416r4hcvv', // one character short
      'tsk_01m904g9m0fparxt416r4hcvvbb', // one character long
      'TSK_01m904g9m0fparxt416r4hcvvb', // upper case
      'tsk_01M904G9M0FPARXT416R4HCVVB', // upper case
      'tsk_01m904g9m0fparxt416r4hcvvu', // u is not in the alphabet
      'tsk-01m904g9m0fparxt416r4hcvvb', // another separator
      'tsk_81m904g9m0fparxt416r4hcvvb', // more than 128 bits
      'tsk_01m904g9m0fparxt416r4hcvvb ', // white space
      'tsk_00000000000000000000000000', // not version 7
      'usr_01m904g9m0fparxt416r4hcvvb', // another kind
    ]
    assert.deepStrictEqual(
      not.filter((text) => isId('tsk', text)),
      [],
    )
  })
})
