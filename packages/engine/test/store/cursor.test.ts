import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { cursorOf, positionOf } from '../../src/store/cursor.ts'

const task = 'tsk_01m904g9m0fparxt416r4hcvvb'
const other = 'tsk_01m904j938e4ysf3bc1z9s07zj'

describe('a cursor', () => {
  it.effect('gives back the position that it was made from', () =>
    Effect.gen(function* () {
      for (const position of [1, 35, 36, 500, 1_000_000, 2 ** 53 - 1]) {
        const cursor = cursorOf(task, position)
        assert.match(cursor, /^e[0-9a-z]+\.[0-9a-f]{8}$/u)
        assert.strictEqual(yield* positionOf(task, cursor), position)
      }
    }),
  )

  it('is not the same for two tasks', () => {
    assert.notStrictEqual(cursorOf(task, 7), cursorOf(other, 7))
  })

  it.effect('of another task is refused with CursorError', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(positionOf(other, cursorOf(task, 7)))
      assert.strictEqual(error._tag, 'CursorError')
    }),
  )

  const wrong = [
    ['a wrong check part', 'e1.00000000'],
    ['a check part of another position', `e2.${cursorOf(task, 1).slice(3)}`],
    ['an empty string', ''],
    ['no check part', 'e1'],
    ['a check part of 7 characters', 'e1.d127d3b'],
    ['a check part in upper case', 'e1.D127D3B8'],
    ['another prefix', 'x1.d127d3b8'],
    ['a position in upper case', 'eA.d127d3b8'],
    ['a position with a leading zero', 'e01.d127d3b8'],
    ['white space', ' e1.d127d3b8'],
    ['a position beyond the safe integers', 'ezzzzzzzzzzzzz.d127d3b8'],
  ] as const

  for (const [what, cursor] of wrong) {
    it.effect(`with ${what} is refused with CursorError`, () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(positionOf(task, cursor))
        assert.strictEqual(error._tag, 'CursorError')
      }),
    )
  }
})
