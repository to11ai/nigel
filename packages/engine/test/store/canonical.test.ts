import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import {
  canonical,
  canonicalExceeds,
  unsafeNumberAt,
  withHalvesReplaced,
  zeroCharacterAt,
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
    // The pointer holds U+FFFD for a zero character too, so the error can
    // be stored.
    [
      'a half below a name with a zero character',
      { 'x\u0000': ['\ud83d'] },
      '/x\ufffd/0',
    ],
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
        const mended = yield* withHalvesReplaced(value)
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

  // Why: two names that differ only in a half of a character pair would
  // become one name, and one of the two members would be lost in silence.
  it.effect(
    'refuses to replace halves when two names become the same name',
    () =>
      Effect.gen(function* () {
        for (const value of [
          { 'x\ud800': 1, 'x\udfff': 2 },
          { list: [{ 'x\ufffd': 1, 'x\ud800': 2 }] },
        ]) {
          const error = yield* Effect.flip(withHalvesReplaced(value))
          assert.strictEqual(error._tag, 'CanonicalError')
          assert.match(error.at, /\/x\ufffd$/)
          assert.include(error.message, 'same name')
        }
        // Two names that stay apart are kept.
        assert.deepStrictEqual(
          yield* withHalvesReplaced({ 'x\ud800': 1, 'y\udfff': 2 }),
          { 'x\ufffd': 1, 'y\ufffd': 2 },
        )
      }),
  )

  describe('a value that nests maps and lists', () => {
    // `levels` lists inside one another around the number 1, or maps and
    // lists in turn.
    const nested = (levels: number, maps = false) => {
      let value: unknown = 1
      for (let level = levels; level >= 1; level--) {
        value = maps && level % 2 === 0 ? { m: value } : [value]
      }
      return value
    }

    it.effect('64 deep has a canonical form', () =>
      Effect.gen(function* () {
        assert.strictEqual(
          yield* canonical(nested(64)),
          `${'['.repeat(64)}1${']'.repeat(64)}`,
        )
        assert.deepStrictEqual(
          yield* withHalvesReplaced(nested(64, true)),
          nested(64, true),
        )
      }),
    )

    it.effect('65 deep is refused with CanonicalError at the 65th level', () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(canonical(nested(65)))
        assert.strictEqual(error._tag, 'CanonicalError')
        assert.strictEqual(error.at, '/0'.repeat(64))
        assert.include(error.message, '64')
        const maps = yield* Effect.flip(canonical(nested(65, true)))
        assert.strictEqual(maps.at, '/0/m'.repeat(32))
        const replaced = yield* Effect.flip(withHalvesReplaced(nested(65)))
        assert.strictEqual(replaced._tag, 'CanonicalError')
        assert.strictEqual(replaced.at, '/0'.repeat(64))
      }),
    )

    // Why: a walk that goes down level by level would run out of stack, and
    // the caller would get a defect in the place of the error.
    it.effect(
      '100,000 deep is refused like 65, and nothing runs out of stack',
      () =>
        Effect.gen(function* () {
          const deep = nested(100_000)
          const error = yield* Effect.flip(canonical(deep))
          assert.strictEqual(error._tag, 'CanonicalError')
          assert.strictEqual(error.at, '/0'.repeat(64))
          const replaced = yield* Effect.flip(withHalvesReplaced(deep))
          assert.strictEqual(replaced._tag, 'CanonicalError')
          // The helper for numbers does not look below the 64th level.
          assert.isUndefined(unsafeNumberAt(deep))
          assert.isUndefined(unsafeNumberAt(nestedUnsafe(65)))
          assert.strictEqual(unsafeNumberAt(nestedUnsafe(64)), '/0'.repeat(64))
        }),
    )

    // `levels` lists inside one another around a number that is not safe.
    const nestedUnsafe = (levels: number) => {
      let value: unknown = 2 ** 53
      for (let level = 0; level < levels; level++) value = [value]
      return value
    }
  })

  describe('the place of the first zero character', () => {
    it('is the text alone, or the pointer of the text in a value', () => {
      assert.deepStrictEqual(zeroCharacterAt('a\u0000b'), {
        at: '',
        keys: [],
        name: false,
      })
      assert.deepStrictEqual(
        zeroCharacterAt({ b: ['x', 'a\u0000'], a: 'fine' }),
        { at: '/b/1', keys: ['b', 1], name: false },
      )
    })

    it('is the pointer of the map whose name holds it, which holds none itself', () => {
      assert.deepStrictEqual(zeroCharacterAt({ a: { 'k\u0000': 1 } }), {
        at: '/a',
        keys: ['a'],
        name: true,
      })
      assert.deepStrictEqual(zeroCharacterAt({ '\u0000': { x: '\u0000' } }), {
        at: '',
        keys: [],
        name: true,
      })
    })

    it('takes the members in the canonical order and escapes the names', () => {
      assert.deepStrictEqual(
        zeroCharacterAt({ b: '\u0000', 'a/~': ['x', '\u0000'] }),
        { at: '/a~1~0/1', keys: ['a/~', 1], name: false },
      )
    })

    it('tells the place of an item in a list from a name that is a number', () => {
      assert.deepStrictEqual(
        zeroCharacterAt({ by: { 1: ['x', '\u0000'] } })?.keys,
        ['by', '1', 1],
      )
    })

    it('is nothing for a value without one', () => {
      for (const value of ['a b', 0, null, { a: ['x', { b: 'y' }], c: 1 }]) {
        assert.isUndefined(zeroCharacterAt(value))
      }
    })
  })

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

    it('writes U+FFFD for a zero character of a name in the pointer', () => {
      assert.strictEqual(unsafeNumberAt({ 'a\u0000': [1e30] }), '/a\ufffd/0')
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

describe('whether the canonical form of a value passes a limit, without the form', () => {
  const bytesOf = (value: unknown) =>
    Effect.map(canonical(value), (form) => Buffer.byteLength(form, 'utf8'))

  it.effect(
    'agrees with the form of plain text, on both sides of its size',
    () =>
      Effect.gen(function* () {
        for (const value of [
          { text: 'x'.repeat(100) },
          ['a', { b: ['c', 1], d: {} }, 2],
          'x',
          {},
        ]) {
          const size = yield* bytesOf(value)
          assert.isFalse(canonicalExceeds(value, size))
          assert.isTrue(canonicalExceeds(value, size - 1))
        }
      }),
  )

  it.effect('never says that a value passes a limit that its form keeps', () =>
    Effect.gen(function* () {
      for (const value of [
        { text: 'é\u20ac\ud83d\ude00', quote: '"\n\u0001' },
        [-0.5, 1e21, true, false, null, 123456789],
        { left: undefined, kept: 'x', 'a name': [] },
        { '': { '': { '': [] } } },
      ]) {
        assert.isFalse(canonicalExceeds(value, yield* bytesOf(value)))
      }
    }),
  )

  it('counts a member that is undefined as nothing, as the form leaves it out', () => {
    assert.isFalse(canonicalExceeds({ ['n'.repeat(1000)]: undefined, a: 1 }, 7))
    assert.isTrue(canonicalExceeds({ ['n'.repeat(1000)]: 1, a: 1 }, 7))
  })

  it('ends for a value that holds itself, and for one that nests too deep', () => {
    const circle: Array<unknown> = []
    circle.push(circle, circle)
    assert.isTrue(canonicalExceeds(circle, 1000))
    let deep: unknown = 'x'.repeat(5000)
    for (let level = 0; level < 100; level++) deep = [deep]
    // The form refuses such a value, and nothing below the limit of the
    // nesting is read.
    assert.isFalse(canonicalExceeds(deep, 1000))
  })
})
