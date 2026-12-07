import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import {
  canonical,
  unsafeNumberAt,
  withHalvesReplaced,
} from '../../src/store/canonical.ts'

describe('the canonical form', () => {
  it.effect(
    'sorts the members of an object at every depth and writes no white space',
    () =>
      Effect.gen(function* () {
        const text = yield* canonical({
          zeta: [{ y: 2, x: [{ b: true, a: null }] }, 'a b'],
          alpha: { gamma: 'g', beta: -0.5 },
        })
        assert.strictEqual(
          text,
          '{"alpha":{"beta":-0.5,"gamma":"g"},"zeta":[{"x":[{"a":null,"b":true}],"y":2},"a b"]}',
        )
      }),
  )

  it.effect(
    'sorts names by UTF-16 code unit, as RFC 8785 section 3.2.3 shows',
    () =>
      Effect.gen(function* () {
        const text = yield* canonical({
          '\u20ac': 'Euro Sign',
          '\r': 'Carriage Return',
          '\ufb33': 'Hebrew Letter Dalet With Dagesh',
          '1': 'One',
          '\ud83d\ude00': 'Emoji: Grinning Face',
          '\u0080': 'Control',
          '\u00f6': 'Latin Small Letter O With Diaeresis',
        })
        assert.deepStrictEqual(
          [...text.matchAll(/"([^"]*)":/gu)].map(([, name]) => name),
          ['\\r', '1', '\u0080', '\u00f6', '\u20ac', '\ud83d\ude00', '\ufb33'],
        )
      }),
  )

  it.effect('leaves out a member that is undefined', () =>
    Effect.gen(function* () {
      const text = yield* canonical({ b: undefined, a: { c: undefined } })
      assert.strictEqual(text, '{"a":{}}')
    }),
  )

  const refused: ReadonlyArray<readonly [string, unknown, string]> = [
    ['NaN', { a: Number.NaN }, '/a'],
    ['Infinity', { a: [1, Number.POSITIVE_INFINITY] }, '/a/1'],
    ['-Infinity', Number.NEGATIVE_INFINITY, ''],
    ['a bigint', { a: { b: 1n } }, '/a/b'],
    ['a high half in a string', { text: 'a\ud83db' }, '/text'],
    ['a low half in a string', { text: 'a\ude00' }, '/text'],
    ['a high half at the end of a string', 'end\ud83d', ''],
    // The pointer itself holds U+FFFD for the half, so the error can be
    // written as JSON.
    ['a half in a name', { 'x\ud83d': 1 }, '/x\ufffd'],
    ['a half inside a list', { list: ['ok', ['\ude00\ud83d']] }, '/list/1/0'],
    ['a name with ~ and / escaped in the pointer', { 'a/b~c': 1n }, '/a~1b~0c'],
    ['undefined in a list', [1, undefined], '/1'],
    ['undefined alone', undefined, ''],
    ['a function', { f: () => 1 }, '/f'],
    ['a symbol', { s: Symbol('s') }, '/s'],
    ['an object that is not plain', { at: new Date(0) }, '/at'],
  ]

  for (const [what, value, at] of refused) {
    it.effect(`refuses ${what} with CanonicalError at its place`, () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(canonical(value))
        assert.strictEqual(error._tag, 'CanonicalError')
        assert.strictEqual(error.at, at)
      }),
    )
  }

  it.effect('keeps a whole character pair in a string and in a name', () =>
    Effect.gen(function* () {
      const text = yield* canonical({ '\ud83d\ude00': ['\ud83d\ude00'] })
      assert.strictEqual(text, '{"\ud83d\ude00":["\ud83d\ude00"]}')
    }),
  )

  it.effect(
    'takes a value whose halves of a character pair were replaced',
    () =>
      Effect.gen(function* () {
        const value = {
          'x\ud83d': ['a\ude00b', { 'ok😀': 'end\ud83d', n: 1, t: true }],
          z: null,
        }
        const mended = withHalvesReplaced(value)
        assert.deepStrictEqual(mended, {
          'x�': ['a�b', { 'ok😀': 'end�', n: 1, t: true }],
          z: null,
        })
        assert.strictEqual(
          yield* canonical(mended),
          '{"x�":["a�b",{"n":1,"ok😀":"end�","t":true}],"z":null}',
        )
      }),
  )

  describe('the pointer of the first number that is not the same in every language', () => {
    it('is the place of 2^53', () => {
      assert.strictEqual(unsafeNumberAt({ a: 1, b: [2 ** 53] }), '/b/0')
    })

    it('is the place of 9007199254740993 read from JSON', () => {
      const value = JSON.parse('{"count":9007199254740993}')
      assert.strictEqual(unsafeNumberAt(value), '/count')
    })

    it('is the place of 1e30', () => {
      assert.strictEqual(unsafeNumberAt([{ x: -1.5 }, { y: 1e30 }]), '/1/y')
    })

    it('is nothing for a value with only safe numbers', () => {
      const value = {
        max: 2 ** 53 - 1,
        min: -(2 ** 53 - 1),
        fraction: 1.5,
        small: 1e-30,
        text: '9007199254740993',
      }
      assert.strictEqual(unsafeNumberAt(value), undefined)
    })

    it('is the place of a number that is not finite, or of a value alone', () => {
      assert.strictEqual(unsafeNumberAt({ a: Number.NaN }), '/a')
      assert.strictEqual(unsafeNumberAt(-(2 ** 60)), '')
    })

    it('takes the members in the canonical order and escapes the names', () => {
      assert.strictEqual(
        unsafeNumberAt({ b: 1e30, 'a/~': [1, 1e30] }),
        '/a~1~0/1',
      )
    })
  })

  it.effect('takes an object without a prototype', () =>
    Effect.gen(function* () {
      const value = Object.assign(Object.create(null), { b: 1, a: 2 })
      assert.strictEqual(yield* canonical(value), '{"a":2,"b":1}')
    }),
  )
})
