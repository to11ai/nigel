import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import {
  type ExpressionVariables,
  evaluateCondition,
  evaluateText,
  evaluateValue,
} from '../../src/definition/expression.ts'

// Evaluating an expression is an effect. A fault fails it with one tagged
// error and a code, and is never read as false.

const variables = (
  more: {
    readonly results?: Record<string, unknown>
    readonly labels?: ReadonlyArray<string>
    readonly visits?: Record<string, number>
    readonly result?: unknown
  } = {},
): ExpressionVariables => ({
  task: {
    labels: more.labels ?? [],
    visits: more.visits ?? {},
    results: more.results ?? {},
  },
  ...(more.result === undefined ? {} : { result: more.result }),
})

// A list of that many numbers.
const numbers = (count: number) => Array.from({ length: count }, (_, i) => i)

it.effect(
  'an optional read replaces a missing value but keeps a final null',
  () =>
    Effect.gen(function* () {
      const input = variables({
        result: { link: null, flags: [false] },
        results: { other: numbers(1001) },
      })
      assert.isNull(yield* evaluateValue('result.?link.orValue("")', input))
      assert.strictEqual(
        yield* evaluateText('result.?link.url.orValue("none")', input),
        'none',
      )
      assert.isFalse(
        yield* evaluateCondition(
          'result.?unset.or(result.flags[?0]).orValue(true)',
          input,
        ),
      )
      for (const stage of ['.?plan', '[?"plan"]']) {
        assert.isFalse(
          yield* evaluateCondition(
            `task.results${stage}.summary.hasValue()`,
            input,
          ),
        )
      }
      const fault = yield* Effect.flip(evaluateValue('result.?link', input))
      assert.strictEqual(fault.code, 'type_mismatch')
    }),
)

it.effect(
  'an optional step distinguishes a wrong kind from a missing value',
  () =>
    Effect.gen(function* () {
      const field = 'result.payload.?merged.orValue(false)'
      const index = 'result.items[?0].orValue("")'
      for (const [payload, kind] of [
        ['yes', 'a text'],
        [1, 'a whole number'],
        [1.5, 'a number with a fraction'],
        [false, 'true or false'],
        [true, 'true or false'],
        [[], 'a list'],
      ] as const) {
        const input = variables({ result: { payload } })
        for (const text of [field, 'result.?payload.?merged.orValue(false)']) {
          const fault = yield* Effect.flip(evaluateCondition(text, input))
          assert.strictEqual(fault.code, 'type_mismatch')
          assert.include(fault.message, `.?merged reads a field of ${kind}`)
        }
      }
      const fault = yield* Effect.flip(
        evaluateText(index, variables({ result: { items: 'abc' } })),
      )
      assert.strictEqual(fault.code, 'type_mismatch')
      assert.include(fault.message, '[?0]')
      assert.include(fault.message, 'a text')
      for (const payload of [null, {}, { merged: false }]) {
        assert.isFalse(
          yield* evaluateCondition(field, variables({ result: { payload } })),
        )
      }
      for (const items of [null, []]) {
        assert.strictEqual(
          yield* evaluateText(index, variables({ result: { items } })),
          '',
        )
      }
    }),
)

describe('a conditional inside a conditional', () => {
  // Each expression with what it gives for the five values, as the same
  // conditional gives it in TypeScript.
  type Values = Readonly<Record<'a' | 'b' | 'c' | 'd' | 'e', boolean>>
  const cases: ReadonlyArray<readonly [string, (values: Values) => boolean]> = [
    [
      'result.a ? (result.b ? result.c : result.d) : result.e',
      ({ a, b, c, d, e }) => (a ? (b ? c : d) : e),
    ],
    [
      'result.a ? result.b ? result.c : result.d : result.e',
      ({ a, b, c, d, e }) => (a ? (b ? c : d) : e),
    ],
    [
      '(result.a ? result.b : result.c) ? result.d : result.e',
      ({ a, b, c, d, e }) => ((a ? b : c) ? d : e),
    ],
    [
      'result.a ? result.b : (result.c ? result.d : result.e)',
      ({ a, b, c, d, e }) => (a ? b : c ? d : e),
    ],
    [
      'result.a ? result.b : result.c ? result.d : result.e',
      ({ a, b, c, d, e }) => (a ? b : c ? d : e),
    ],
  ]
  for (const [text, expected] of cases) {
    it.effect(`${text} gives the same for each of the 32 values`, () =>
      Effect.gen(function* () {
        for (let bits = 0; bits < 32; bits++) {
          const on = (bit: number) => ((bits >> bit) & 1) === 1
          const result = { a: on(0), b: on(1), c: on(2), d: on(3), e: on(4) }
          assert.strictEqual(
            yield* evaluateCondition(text, variables({ result })),
            expected(result),
            JSON.stringify(result),
          )
        }
      }),
    )
  }
})

describe('the expressions of the example of the design', () => {
  it.effect('evaluate with result', () =>
    Effect.gen(function* () {
      assert.isTrue(
        yield* evaluateCondition(
          'result.payload.merged',
          variables({ result: { payload: { merged: true } } }),
        ),
      )
      assert.isTrue(
        yield* evaluateCondition(
          '!result.blocking',
          variables({ result: { blocking: false } }),
        ),
      )
      assert.isFalse(
        yield* evaluateCondition(
          'result.stuck',
          variables({ result: { stuck: false } }),
        ),
      )
      assert.strictEqual(
        yield* evaluateValue(
          'result.pr_url',
          variables({
            result: { pr_url: 'https://example.com/acme/api/changes/1' },
          }),
        ),
        'https://example.com/acme/api/changes/1',
      )
    }),
  )

  it.effect('evaluate with task.results.<stage>', () =>
    Effect.gen(function* () {
      const task = variables({
        results: {
          implement: { commit: 'a1b2c3', pr_url: 'https://example.com/1' },
          plan_approval: { approved: true, rejected: false },
        },
      })
      assert.strictEqual(
        yield* evaluateValue('task.results.implement.commit', task),
        'a1b2c3',
      )
      assert.isTrue(
        yield* evaluateCondition('task.results.plan_approval.approved', task),
      )
    }),
  )
})

describe('whole numbers', () => {
  it.effect('task.visits.plan + 1 == 2 is true', () =>
    Effect.gen(function* () {
      assert.isTrue(
        yield* evaluateCondition(
          'task.visits.plan + 1 == 2',
          variables({ visits: { plan: 1 } }),
        ),
      )
    }),
  )

  it.effect(
    'that come out are plain numbers, also inside a list and a map',
    () =>
      Effect.gen(function* () {
        const task = variables({ visits: { plan: 1, check: 2 } })
        assert.strictEqual(
          yield* evaluateValue('task.visits.plan + 1', task),
          2,
        )
        assert.deepStrictEqual(
          yield* evaluateValue(
            '{"a": [task.visits.plan, task.visits.check]}',
            task,
          ),
          { a: [1, 2] },
        )
      }),
  )

  it.effect('compare by value with a number that has a fraction', () =>
    Effect.gen(function* () {
      const task = variables({ result: { count: 2, ratio: 2.5 } })
      assert.isTrue(yield* evaluateCondition('result.count == 2.0', task))
      assert.isFalse(
        yield* evaluateCondition('result.count == result.ratio', task),
      )
      assert.isTrue(
        yield* evaluateCondition('result.count < result.ratio', task),
      )
    }),
  )
})

describe('a fault is never read as false', () => {
  it.effect('a missing key fails with evaluation', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        evaluateCondition('result.riskey == "low"', variables({ result: {} })),
      )
      assert.strictEqual(error._tag, 'ExpressionError')
      assert.strictEqual(error.code, 'evaluation')
      assert.include(error.message, 'riskey')
    }),
  )

  it.effect(
    'a condition whose value is a number fails with type_mismatch',
    () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          evaluateCondition(
            'result.count',
            variables({ result: { count: 2 } }),
          ),
        )
        assert.strictEqual(error._tag, 'ExpressionError')
        assert.strictEqual(error.code, 'type_mismatch')
        assert.include(error.message, 'a whole number')
      }),
  )

  it.effect(
    '== and != between a whole number and a text fail with type_mismatch',
    () =>
      Effect.gen(function* () {
        const task = variables({ result: { count: 2 } })
        for (const text of [
          'result.count == "2"',
          'result.count != "2"',
          '"2" == result.count',
        ]) {
          const error = yield* Effect.flip(evaluateCondition(text, task))
          assert.strictEqual(error.code, 'type_mismatch', text)
          assert.include(error.message, 'a whole number', text)
          assert.include(error.message, 'a text', text)
        }
      }),
  )

  it.effect(
    '== and != between a whole number and a text fail inside a macro',
    () =>
      Effect.gen(function* () {
        const task = variables({ result: { items: [1, 2] } })
        for (const text of [
          'result.items.exists(i, i == "2")',
          'result.items.all(i, i != "2")',
        ]) {
          const error = yield* Effect.flip(evaluateCondition(text, task))
          assert.strictEqual(error.code, 'type_mismatch', text)
        }
      }),
  )

  it.effect(
    '== and != between a list or a map that holds a whole number and one that holds a text fail with type_mismatch',
    () =>
      Effect.gen(function* () {
        const task = variables({ result: { l: [2], m: { a: 2 } } })
        for (const text of [
          'result.l == ["2"]',
          'result.l != ["2"]',
          '["2"] == result.l',
          'result.m == {"a": "2"}',
          'result.m != {"a": "2"}',
          '[result.l] == [["2"]]',
        ]) {
          const error = yield* Effect.flip(evaluateCondition(text, task))
          assert.strictEqual(error.code, 'type_mismatch', text)
          assert.include(error.message, 'a whole number', text)
          assert.include(error.message, 'a text', text)
        }
      }),
  )

  it.effect(
    'in between a text and a list of whole numbers fails with type_mismatch',
    () =>
      Effect.gen(function* () {
        const task = variables({ result: { l: [2], m: { a: 2 } } })
        for (const text of ['"2" in result.l', '["2"] in [result.l]']) {
          const error = yield* Effect.flip(evaluateCondition(text, task))
          assert.strictEqual(error.code, 'type_mismatch', text)
        }
      }),
  )

  it.effect(
    'inside a list or a map, numbers compare by value and null compares with every type',
    () =>
      Effect.gen(function* () {
        const task = variables({
          result: { l: [2], m: { a: 2 }, n: [null], labels: ['bug'] },
        })
        for (const [text, value] of [
          ['result.l == [2.0]', true],
          ['result.m == {"a": 2.0}', true],
          ['result.l == [3]', false],
          ['result.l != [2, 3]', true],
          ['2.0 in result.l', true],
          ['"a" in result.m', true],
          ['"b" in result.m', false],
          ['result.n == ["x"]', false],
          ['null in result.l', false],
          ['"bug" in result.labels', true],
          ['result.l == []', false],
        ] as const) {
          assert.strictEqual(yield* evaluateCondition(text, task), value, text)
        }
      }),
  )

  it.effect('null compares with a text', () =>
    Effect.gen(function* () {
      const task = variables({ result: { note: null } })
      assert.isFalse(yield* evaluateCondition('result.note == "x"', task))
      assert.isTrue(yield* evaluateCondition('result.note != "x"', task))
    }),
  )

  // What `nigel validate` promises for a field that can be null: its guard
  // may stand on either side of the read.
  it.effect(
    'a comparison with null guards a read on either side of && and ||',
    () =>
      Effect.gen(function* () {
        const none = variables({ result: { pull_request: null, count: null } })
        const some = variables({
          result: { pull_request: { url: 'https://example.com/1' }, count: 2 },
        })
        for (const [text, whenNull] of [
          [
            'result.pull_request != null && result.pull_request.url != ""',
            false,
          ],
          [
            'result.pull_request.url != "" && result.pull_request != null',
            false,
          ],
          [
            'result.pull_request == null || result.pull_request.url != ""',
            true,
          ],
          [
            'result.pull_request.url != "" || null == result.pull_request',
            true,
          ],
          [
            '(result.pull_request == null ? "" : result.pull_request.url) != ""',
            false,
          ],
          ['result.count in [1, 2]', false],
        ] as const) {
          assert.strictEqual(
            yield* evaluateCondition(text, none),
            whenNull,
            text,
          )
          assert.isTrue(yield* evaluateCondition(text, some), text)
        }
      }),
  )

  it.effect('a read through null without its guard fails', () =>
    Effect.gen(function* () {
      const none = variables({ result: { pull_request: null, flag: null } })
      for (const text of ['result.pull_request.url != ""', '!result.flag']) {
        const error = yield* Effect.flip(evaluateCondition(text, none))
        assert.include(['evaluation', 'type_mismatch'], error.code, text)
      }
    }),
  )

  it.effect('an expression that does not parse fails with parse', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        evaluateCondition('result.(', variables({ result: {} })),
      )
      assert.strictEqual(error.code, 'parse')
    }),
  )

  it.effect('an expression over its limit of size fails with limit', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        evaluateCondition(`true ||${' '.repeat(1_990)}true`, variables()),
      )
      assert.strictEqual(error.code, 'limit')
    }),
  )
})

describe('has()', () => {
  it.effect('is false for a stage without a result', () =>
    Effect.gen(function* () {
      assert.isFalse(
        yield* evaluateCondition('has(task.results.review)', variables()),
      )
    }),
  )
})

describe('the lists that an expression reads', () => {
  it.effect('a list of 1,000 items is walked through', () =>
    Effect.gen(function* () {
      assert.isTrue(
        yield* evaluateCondition(
          'result.items.all(i, i >= 0)',
          variables({ result: { items: numbers(1_000) } }),
        ),
      )
    }),
  )

  it.effect(
    'a list of 1,001 items fails with limit, and the message names the list',
    () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          evaluateCondition(
            'result.report.items.all(i, i >= 0)',
            variables({ result: { report: { items: numbers(1_001) } } }),
          ),
        )
        assert.strictEqual(error.code, 'limit')
        assert.include(error.message, 'result.report.items')
      }),
  )

  it.effect('a list of 1,001 items in task.results.<stage> fails', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        evaluateCondition(
          'has(task.results.review)',
          variables({ results: { review: { findings: numbers(1_001) } } }),
        ),
      )
      assert.strictEqual(error.code, 'limit')
      assert.include(error.message, 'task.results.review.findings')
    }),
  )

  it.effect(
    'a list of 1,001 items in a result that the expression does not read does no harm',
    () =>
      Effect.gen(function* () {
        assert.isTrue(
          yield* evaluateCondition(
            'task.results.plan.plan == "x"',
            variables({
              results: {
                plan: { plan: 'x' },
                review: { findings: numbers(1_001) },
              },
            }),
          ),
        )
      }),
  )

  it.effect(
    'a read written with brackets walks only the result that it names',
    () =>
      Effect.gen(function* () {
        assert.isTrue(
          yield* evaluateCondition(
            'task["results"]["plan"].plan == "x"',
            variables({
              results: {
                plan: { plan: 'x' },
                review: { findings: numbers(1_001) },
              },
            }),
          ),
        )
      }),
  )

  it.effect(
    'a list of 1,001 items in task.labels that the expression does not read does no harm',
    () =>
      Effect.gen(function* () {
        const labels = numbers(1_001).map((i) => `l${i}`)
        assert.isTrue(
          yield* evaluateCondition(
            'task.results.plan.plan == "x"',
            variables({ labels, results: { plan: { plan: 'x' } } }),
          ),
        )
      }),
  )

  it.effect('task.labels has the same limit', () =>
    Effect.gen(function* () {
      const labels = numbers(1_001).map((i) => `l${i}`)
      const error = yield* Effect.flip(
        evaluateCondition('"bug" in task.labels', variables({ labels })),
      )
      assert.strictEqual(error.code, 'limit')
      assert.include(error.message, 'task.labels')
      assert.isFalse(
        yield* evaluateCondition(
          '"bug" in task.labels',
          variables({ labels: labels.slice(0, 1_000) }),
        ),
      )
    }),
  )
})

describe('matches(text, pattern)', () => {
  it.effect('is true when the pattern is found somewhere in the text', () =>
    Effect.gen(function* () {
      const task = variables({ result: { title: 'fix: the parser' } })
      assert.isTrue(
        yield* evaluateCondition('matches(result.title, "the p")', task),
      )
      assert.isTrue(
        yield* evaluateCondition('matches(result.title, "^fix:")', task),
      )
      assert.isFalse(
        yield* evaluateCondition('matches(result.title, "^the")', task),
      )
    }),
  )

  it.effect('works inside a macro', () =>
    Effect.gen(function* () {
      const task = variables({ labels: ['bug', 'area:engine'] })
      assert.isTrue(
        yield* evaluateCondition(
          'task.labels.exists(l, matches(l, "^area:"))',
          task,
        ),
      )
      assert.isFalse(
        yield* evaluateCondition(
          'task.labels.all(l, matches(l, "^area:"))',
          task,
        ),
      )
    }),
  )

  it.effect('reads a text of 1,000 characters', () =>
    Effect.gen(function* () {
      assert.isTrue(
        yield* evaluateCondition(
          'matches(result.text, "a$")',
          variables({ result: { text: `${'é'.repeat(999)}a` } }),
        ),
      )
    }),
  )

  it.effect('on a text of 1,001 characters fails with limit', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        evaluateCondition(
          'matches(result.text, "a")',
          variables({ result: { text: 'a'.repeat(1_001) } }),
        ),
      )
      assert.strictEqual(error._tag, 'ExpressionError')
      assert.strictEqual(error.code, 'limit')
      assert.strictEqual(
        error.message,
        'matches reads a text of at most 1,000 characters, and this one has 1,001',
      )
    }),
  )

  it.effect('on a value that is no text fails with type_mismatch', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        evaluateCondition(
          'matches(result.count, "1")',
          variables({ result: { count: 1 } }),
        ),
      )
      assert.strictEqual(error._tag, 'ExpressionError')
      assert.strictEqual(error.code, 'type_mismatch')
    }),
  )

  it.effect(
    '^(a|aa)+$ on a text of 1,000 characters that does not fit ends in milliseconds',
    () =>
      Effect.gen(function* () {
        const started = performance.now()
        assert.isFalse(
          yield* evaluateCondition(
            'matches(result.text, "^(a|aa)+$")',
            variables({ result: { text: `${'a'.repeat(999)}b` } }),
          ),
        )
        assert.isBelow(performance.now() - started, 100)
      }),
  )

  it.effect.each([
    ['the form of the library', 'result.text.matches("a")'],
    [
      'the form of the library inside a macro',
      'task.labels.exists(l, l.matches("a"))',
    ],
    ['a pattern that is no literal', 'matches(result.text, result.pattern)'],
    ['a pattern built with +', 'matches(result.text, "a" + "b")'],
    ['a repetition inside a repetition', 'matches(result.text, "(a+)+")'],
    ['a back-reference', 'matches(result.text, "(a)\\\\1")'],
    ['a look-ahead', 'matches(result.text, "a(?=b)")'],
  ] as const)('refuses %s, also when validation never read it', ([, text]) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        evaluateCondition(
          text,
          variables({ result: { text: 'ab', pattern: 'a' }, labels: ['a'] }),
        ),
      )
      assert.strictEqual(error._tag, 'ExpressionError')
      assert.strictEqual(error.code, 'parse')
    }),
  )
})

describe('the deadline of an evaluation', () => {
  it.effect(
    'three macros inside one another over 1,000 items end with timeout',
    () =>
      Effect.gen(function* () {
        const labels = numbers(1_000).map((i) => `l${i}`)
        const started = performance.now()
        const error = yield* Effect.flip(
          evaluateCondition(
            'task.labels.all(a, task.labels.all(b, task.labels.all(c, a != "")))',
            variables({ labels }),
          ),
        )
        assert.strictEqual(error.code, 'timeout')
        assert.isBelow(performance.now() - started, 3_000)
      }),
  )
})

describe('evaluating a text', () => {
  it.effect('gives the text when the value is text', () =>
    Effect.gen(function* () {
      assert.strictEqual(
        yield* evaluateText(
          'task.results.implement.commit',
          variables({ results: { implement: { commit: 'a1b2c3' } } }),
        ),
        'a1b2c3',
      )
      assert.strictEqual(
        yield* evaluateText(
          'string(task.visits.plan)',
          variables({ visits: { plan: 2 } }),
        ),
        '2',
      )
    }),
  )

  it.effect(
    'a text that nigel cannot store fails the evaluation: a zero character, or half of a character pair',
    () =>
      Effect.gen(function* () {
        const result = { name: 'a\ud800', names: ['fine', 'b\u0000'] }
        for (const [text, words] of [
          // An escape of the expression, which the file holds as plain text.
          ['"a\\x00b"', 'a zero character'],
          ['"a" + "\\u0000"', 'a zero character'],
          ['result.name', 'half of a character pair'],
        ] as const) {
          const error = yield* Effect.flip(
            evaluateText(text, variables({ result })),
          )
          assert.strictEqual(error._tag, 'ExpressionError', text)
          assert.strictEqual(error.code, 'evaluation', text)
          assert.strictEqual(
            error.message,
            `a text that an expression gives holds ${words}, which nigel cannot store`,
            text,
          )
        }
        // A text inside a list that the evaluation gives is refused too.
        const inside = yield* Effect.flip(
          evaluateValue('result.names', variables({ result })),
        )
        assert.strictEqual(inside.code, 'evaluation')
        // A condition that reads such a text gives no text, and is judged.
        assert.isTrue(
          yield* evaluateCondition('result.name != "b"', variables({ result })),
        )
        // A whole character pair and another control character are text.
        assert.strictEqual(
          yield* evaluateText('"\\U0001F600\\a"', variables()),
          '\u{1F600}\u0007',
        )
      }),
  )

  it.effect(
    'a value that is no text fails with type_mismatch, which names its type, and is never written out',
    () =>
      Effect.gen(function* () {
        const result = {
          count: 2,
          ratio: 0.5,
          done: true,
          items: ['a'],
          report: { a: 'b' },
          nothing: null,
        }
        for (const [text, words] of [
          ['result.count', 'a whole number'],
          ['result.ratio', 'a number with a fraction'],
          ['result.done', 'true or false'],
          ['result.items', 'a list'],
          ['result.report', 'a map'],
          ['result.nothing', 'null'],
        ] as const) {
          const error = yield* Effect.flip(
            evaluateText(text, variables({ result })),
          )
          assert.strictEqual(error._tag, 'ExpressionError', text)
          assert.strictEqual(error.code, 'type_mismatch', text)
          assert.include(error.message, words, text)
        }
      }),
  )

  it.effect(
    'a field of the payload of a signal gate that holds a whole number fails, and inside string(...) gives the text',
    () =>
      Effect.gen(function* () {
        const task = variables({
          results: { merged: { payload: { number: 42 } } },
        })
        const error = yield* Effect.flip(
          evaluateText('task.results.merged.payload.number', task),
        )
        assert.strictEqual(error.code, 'type_mismatch')
        assert.include(error.message, 'a whole number')
        assert.strictEqual(
          yield* evaluateText(
            'string(task.results.merged.payload.number)',
            task,
          ),
          '42',
        )
      }),
  )

  it.effect(
    'a text of 32 KB is given, and one of a byte more fails with limit and is never cut',
    () =>
      Effect.gen(function* () {
        const kb32 = 32 * 1024
        assert.strictEqual(
          yield* evaluateText(
            'result.text',
            variables({ result: { text: 'a'.repeat(kb32) } }),
          ),
          'a'.repeat(kb32),
        )
        const error = yield* Effect.flip(
          evaluateText(
            'result.text',
            variables({ result: { text: 'a'.repeat(kb32 + 1) } }),
          ),
        )
        assert.strictEqual(error._tag, 'ExpressionError')
        assert.strictEqual(error.code, 'limit')
        assert.include(error.message, '32 KB')
      }),
  )

  it.effect(
    'every text that a value gives has the same limit: alone, in a list, in a map and as a key',
    () =>
      Effect.gen(function* () {
        const kb32 = 32 * 1024
        const fits = variables({ result: { text: 'a'.repeat(kb32) } })
        const over = variables({ result: { text: 'a'.repeat(kb32 + 1) } })
        for (const text of [
          'result.text',
          '[result.text]',
          '{"k": [result.text]}',
          '{result.text: 1}',
        ]) {
          yield* evaluateValue(text, fits)
          const error = yield* Effect.flip(evaluateValue(text, over))
          assert.strictEqual(error.code, 'limit', text)
          assert.include(error.message, '32 KB', text)
        }
      }),
  )

  it.effect('the limit counts the bytes of the text in UTF-8', () =>
    Effect.gen(function* () {
      // "€" takes 3 bytes: 10,922 of them are 32,766 bytes, 10,923 are
      // 32,769.
      assert.strictEqual(
        (yield* evaluateText(
          'result.text',
          variables({ result: { text: '€'.repeat(10_922) } }),
        )).length,
        10_922,
      )
      const error = yield* Effect.flip(
        evaluateText(
          'result.text',
          variables({ result: { text: '€'.repeat(10_923) } }),
        ),
      )
      assert.strictEqual(error.code, 'limit')
    }),
  )
})
