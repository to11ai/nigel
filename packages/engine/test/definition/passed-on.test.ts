import { describe, expect, test } from 'vitest'
import { validateDefinition } from '../../src/definition/validate.ts'
import { changed } from '../helpers/changed.ts'

// A read below a form that passes the items of a list on is checked like a
// read below the list: `filter`, `+`, `? :`, a list and a map written in
// the expression, `map(s, <a chain of s>)` and `cel.bind` of any of them.
// A read below a form that is not followed is reported as unchecked.

const codes = [
  'unknown_name',
  'field_not_required',
  'field_can_be_null',
  'type_mismatch',
  'read_unchecked',
]

const plan = '/process/stages/planning/loop/stages/plan'

const text = { type: 'string' }
const integer = { type: 'integer' }

// The result of `plan`: `steps` is a list of objects that can be `null`,
// each of which requires `url` and `inner` and declares `file` without
// requiring it. `other` is a list of objects that cannot be `null`, with
// `url` of the type given, `file` a text and `count` a whole number.
function result(otherUrl: unknown = integer) {
  const inner = {
    type: 'object',
    required: ['name'],
    properties: { name: text },
  }
  const list = (items: unknown) => ({ type: 'array', maxItems: 20, items })
  return {
    type: 'object',
    required: ['plan', 'total', 'steps', 'other', 'scores'],
    properties: {
      plan: text,
      total: integer,
      steps: list({
        type: ['object', 'null'],
        required: ['url', 'inner'],
        properties: { url: text, file: text, inner },
      }),
      other: list({
        type: 'object',
        required: ['url', 'file', 'count', 'inner'],
        properties: { url: otherUrl, file: text, count: integer, inner },
      }),
      scores: list({
        type: 'object',
        required: ['url'],
        properties: { url: { type: 'number' } },
      }),
    },
  }
}

// The example with this result of `plan` and this `passes`.
async function passes(expression: string, otherUrl?: unknown) {
  const files = await changed(
    'project.yaml',
    '            result:\n              type: object\n              required: [plan]\n              properties:\n                plan: { type: string }\n',
    `            result: ${JSON.stringify(result(otherUrl))}\n            passes: ${JSON.stringify(expression)}\n`,
  )
  return validateDefinition(files).problems.filter((problem) =>
    codes.includes(problem.code),
  )
}

// The codes of the problems, each with its level and path.
async function found(expression: string, otherUrl?: unknown) {
  return (await passes(expression, otherUrl)).map(
    ({ level, code, path }) => `${level} ${code} ${path}`,
  )
}

const error = (code: string) => `error ${code} ${plan}/passes`

describe('the expressions of the fault', () => {
  test.each([
    [
      'result.steps.filter(s, true).all(t, t.ulr != "")',
      // The item that `filter(s, true)` keeps can still be null.
      ['unknown_name', 'field_can_be_null'],
    ],
    [
      'result.steps.filter(s, true).all(t, t.file != "")',
      ['field_not_required', 'field_can_be_null'],
    ],
    ['result.steps.filter(s, true).all(t, t.url != "")', ['field_can_be_null']],
    ['result.steps.filter(s, s != null).all(t, t.ulr != "")', ['unknown_name']],
    ['result.steps.filter(s, s != null).all(t, t.url > 3)', ['type_mismatch']],
    [
      '(result.steps + result.other).all(t, t.url > 3)',
      // The item of `steps` can be null.
      ['type_mismatch', 'field_can_be_null'],
    ],
    [
      'cel.bind(x, result.steps.filter(s, true), x[0].url != "")',
      ['field_can_be_null'],
    ],
    ['(true ? result.steps : result.steps)[0].ulr != ""', null],
    ['[result.steps][0][0].ulr != ""', null],
    ['{"a": result.steps}["a"][0].ulr != ""', null],
    ['result.steps.map(s, s).all(t, t.ulr != "")', null],
  ])('%s', async (expression, wanted) => {
    const problems = await found(expression)
    if (wanted === null) {
      expect(problems).toContain(error('unknown_name'))
      expect(problems).not.toContain(error('type_mismatch'))
      expect(problems).not.toContain(error('read_unchecked'))
    } else {
      expect(problems).toEqual(wanted.map(error))
    }
  })
})

describe('a read below each form that is followed', () => {
  const forms = [
    'result.other.filter(s, true)',
    'result.other + result.other',
    'true ? result.other : result.other',
    '[result.other, result.other][1]',
    '{"a": result.other}["a"]',
    '{"a": result.other}.a',
    'result.other.map(s, s)',
  ]

  test.each(forms)('a typo below %s is unknown_name', async (form) => {
    expect(await found(`(${form}).all(t, t.ulr != "")`)).toEqual([
      error('unknown_name'),
    ])
  })

  test.each(forms)(
    'a typo below cel.bind of %s is unknown_name',
    async (form) => {
      expect(
        await found(`cel.bind(x, ${form}, x.all(t, t.ulr != ""))`),
      ).toEqual([error('unknown_name')])
    },
  )

  test('a typo below the items of a list that is walked is unknown_name', async () => {
    expect(
      await found('[result.other, result.other].all(l, l.all(t, t.ulr != ""))'),
    ).toEqual([error('unknown_name')])
  })

  test('a typo below map(s, s.inner) is unknown_name', async () => {
    const problems = await passes(
      'result.other.map(s, s.inner).all(t, t.nme != "")',
    )
    expect(problems.map(({ code }) => code)).toEqual(['unknown_name'])
    expect(problems[0]?.message).toBe(
      '"result.other[].inner" declares no field "nme"',
    )
  })

  test('a name that map(s, s.inner) reads is checked as well', async () => {
    expect(
      await found('result.other.map(s, s.innr).all(t, t.name != "")'),
    ).toEqual([error('unknown_name')])
  })
})

describe('each side of a join', () => {
  test('a typo is reported for each side, which the message names', async () => {
    const problems = await passes(
      '(result.steps + result.other).all(t, t != null && t.ulr != "")',
    )
    expect(problems.map(({ code, message }) => `${code} ${message}`)).toEqual([
      'unknown_name an item of "result.steps" declares no field "ulr"',
      'unknown_name an item of "result.other" declares no field "ulr"',
    ])
  })

  test('a field that only one side declares is unknown_name for the other', async () => {
    const problems = await passes(
      '(result.steps + result.other).all(t, t != null && t.count > 3)',
    )
    expect(problems.map(({ code, message }) => `${code} ${message}`)).toEqual([
      'unknown_name an item of "result.steps" declares no field "count"',
    ])
  })
})

describe('a filter that drops the items that are null', () => {
  test.each([
    'result.steps.filter(s, s != null).all(t, t.url != "")',
    'result.steps.filter(s, s != null && s.url != "").all(t, t.url != "")',
    'result.steps.filter(s, null != s).map(s, s.url).all(u, u != "")',
  ])('guards the items that it keeps: %s', async (expression) => {
    expect(await found(expression)).toEqual([])
  })

  test.each([
    'result.steps.filter(s, s == null || s != null).all(t, t.url != "")',
    'result.steps.filter(s, s != null || true).all(t, t.url != "")',
  ])(
    'guards nothing when the comparison is no side of && at its top: %s',
    async (expression) => {
      expect(await found(expression)).toEqual([error('field_can_be_null')])
    },
  )

  test('has() in its condition guards the field for field_not_required', async () => {
    expect(
      await found(
        'result.steps.filter(s, s != null && has(s.file)).all(t, t.file != "")',
      ),
    ).toEqual([])
    expect(
      await found('result.steps.filter(s, has(s.file)).all(t, t.file != "")'),
    ).not.toContain(error('field_not_required'))
  })

  test('guards only the list that it gives', async () => {
    expect(
      await found(
        'size(result.steps.filter(s, s != null)) > 0 && result.steps[0].url != ""',
      ),
    ).toEqual([error('field_can_be_null')])
  })
})

describe('the positions of the items', () => {
  test('an index after filter guards no position, and the hint says to walk the list', async () => {
    const problems = await passes(
      'result.steps.filter(s, true)[0] != null && result.steps.filter(s, true)[0].url != ""',
    )
    expect(problems.map(({ code }) => code)).toEqual(['field_can_be_null'])
    expect(problems[0]?.hint).toBe(
      'No comparison guards a value at or below an index that is not written as a whole number. Walk the list with a macro, and compare the value with null inside it. Or read through it with .? and end with orValue().',
    )
  })

  test.each([
    '(result.steps + result.steps)[0] != null && (result.steps + result.steps)[0].url != ""',
    '(true ? result.steps : result.steps)[0] != null && (true ? result.steps : result.steps)[0].url != ""',
    'result.steps.map(s, s)[0] != null && result.steps.map(s, s)[0].url != ""',
  ])('so does an index after %s', async (expression) => {
    expect(await found(expression)).toEqual([error('field_can_be_null')])
  })

  test.each([
    '[result.steps][0][0] != null && [result.steps][0][0].url != ""',
    'cel.bind(x, result.steps, x[0] != null && x[0].url != "")',
    'cel.bind(x, [result.steps], x[0][0] != null && x[0][0].url != "")',
  ])(
    'a written index of a list and a variable of cel.bind keep them: %s',
    async (expression) => {
      expect(await found(expression)).toEqual([])
    },
  )
})

describe('the type of a join', () => {
  test('a field of the same type on both sides keeps its type', async () => {
    const problems = await passes(
      '(result.steps + result.other).all(t, t != null && t.url > 3)',
      text,
    )
    expect(problems.map(({ code }) => code)).toEqual(['type_mismatch'])
    expect(problems[0]?.message).toMatch(/string > int/u)
  })

  test('a field whose types differ is type_mismatch, which names both types and both sides', async () => {
    const problems = await passes(
      '(result.steps + result.other).all(t, t != null && t.url > 3)',
    )
    expect(problems.map(({ code, message }) => `${code} ${message}`)).toEqual([
      'type_mismatch the field "url" is a text in "result.steps" and a whole number in "result.other", so the values that this joins have no one type',
    ])
  })

  test('a read of a side outside the join keeps the types of that side', async () => {
    const problems = await passes(
      '(result.steps + result.other).all(t, t != null && has(t.file) && t.file != "") && result.other[0].url == "a"',
    )
    expect(problems.map(({ code, message }) => `${code} ${message}`)).toEqual([
      expect.stringMatching(/^type_mismatch .*int == string/u),
    ])
  })

  test.each([
    [
      'cel.bind(x, result, (x.steps + x.other).size() > 0 && x.other[0].url',
      'x.other[0].url',
    ],
    [
      'cel.bind(xs, result.other, (result.steps + xs).all(t, t != null && has(t.file)) && xs[0].url',
      'xs[0].url',
    ],
    [
      'cel.bind(xs, result.other.filter(o, true), (xs + result.steps).size() > 0 && xs[0].url',
      'xs[0].url',
    ],
    [
      'cel.bind(x, {"k": result.other}, (x.k + result.steps).size() > 0 && x.k[0].url',
      'x.k[0].url',
    ],
    [
      'cel.bind(x, {task.labels[0]: result.other}, (x[task.labels[0]] + result.steps).size() > 0 && x[task.labels[0]][0].url',
      'x[task.labels[0]][0].url',
    ],
    [
      'cel.bind(_j0, result.other, (_j0 + result.steps).all(t, t != null && has(t.file)) && _j0[0].url',
      '_j0[0].url',
    ],
    [
      'cel.bind(x, [result.other[0]], (x + result.steps).size() > 0 && x[0].url',
      'x[0].url',
    ],
    [
      'result.other.all(o, ([result.steps[0]] + [o]).all(t, t != null && has(t.file)) && o.url',
      'o.url',
    ],
    [
      'cel.bind(x, result, (x.other + x.other).all(t, t.count > 0) && x.total',
      'x.total',
    ],
  ])(
    'a read through the same binding outside the join keeps its type: %s',
    async (prefix, read) => {
      const problems = await passes(`${prefix} == "a")`)
      expect(problems.map(({ code, message }) => `${code} ${message}`)).toEqual(
        [
          `type_mismatch the types do not fit: no such overload: int == string, at character ${prefix.lastIndexOf(read) + 1}`,
        ],
      )
      expect(await found(`${prefix} == 1)`)).toEqual([])
    },
  )

  test.each([
    '(result.steps + result.other).all(t, t != null && has(t.file) && t.file != "") && (result.steps + result.steps).all(t, t != null && t.url > 3)',
    '(result.steps + result.steps).all(t, t != null && t.url > 3) && (result.steps + result.other).all(t, t != null && has(t.file) && t.file != "")',
  ])(
    'two joins of the same value each keep the type that their own sides agree on: %s',
    async (expression) => {
      const problems = await passes(expression)
      expect(problems.map(({ code }) => code)).toEqual(['type_mismatch'])
      expect(problems[0]?.message).toMatch(/string > int/u)
    },
  )

  test('a number and a text are named as such', async () => {
    const problems = await passes(
      '(result.steps + result.scores).all(t, t != null && t.url > 3)',
    )
    expect(problems.map(({ code, message }) => `${code} ${message}`)).toEqual([
      'type_mismatch the field "url" is a text in "result.steps" and a number in "result.scores", so the values that this joins have no one type',
    ])
  })

  test('a number and a whole number have one type', async () => {
    expect(
      await found('(result.other + result.scores).all(t, t.url > 3)'),
    ).toEqual([])
  })

  test('the values of a map read at a key that is not written are joined', async () => {
    const problems = await passes(
      '{"a": result.steps, "b": result.other}[task.labels[0]].all(t, t != null && t.url > 3)',
    )
    expect(problems.map(({ code }) => code)).toEqual(['type_mismatch'])
    expect(problems[0]?.message).toMatch(/"url" is a text/u)
    expect(
      await found(
        '{"a": result.steps, "b": result.other}[task.labels[0]].all(t, t != null && has(t.file) && t.file != "")',
      ),
    ).toEqual([])
  })

  test.each([
    '(true ? {"a": result.steps} : {"b": result.other})[task.labels[0]]',
    '[{"a": result.steps}, {"b": result.other}][task.visits.plan][task.labels[0]]',
  ])(
    'the values of several maps read at a key that is not written are joined: %s',
    async (read) => {
      const problems = await passes(`${read}.all(t, t != null && t.url > 3)`)
      expect(problems.map(({ code }) => code)).toEqual(['type_mismatch'])
      expect(problems[0]?.message).toMatch(/"url" is a text/u)
      expect(
        await found(`${read}.all(t, t != null && has(t.file) && t.file != "")`),
      ).toEqual([])
    },
  )

  test('the values of maps in a map, each read at a key that is not written, are joined', async () => {
    const map = '{"a": {"x": result.steps, "y": result.other}}'
    const read = `${map}[task.labels[0]][task.labels[1]]`
    const problems = await passes(`${read}.all(t, t != null && t.url > 3)`)
    expect(problems.map(({ code }) => code)).toEqual(['type_mismatch'])
    expect(problems[0]?.message).toMatch(/"url" is a text/u)
    expect(
      await found(`${read}.all(t, t != null && has(t.file) && t.file != "")`),
    ).toEqual([])
  })

  test('a field whose types differ and that nothing reads is none', async () => {
    expect(
      await found(
        '(result.steps + result.other).all(t, t != null && has(t.file) && t.file != "")',
      ),
    ).toEqual([])
  })

  test.each([
    'true ? result.steps : result.other',
    '[result.steps, result.other][task.visits.plan]',
  ])('the types of the sides of %s are joined as well', async (form) => {
    const problems = await passes(`(${form}).all(t, t != null && t.url > 3)`)
    expect(problems.map(({ code }) => code)).toEqual(['type_mismatch'])
    expect(problems[0]?.message).toMatch(/"url" is a text/u)
  })

  test('a written index of a list reads one side, of which the type is kept', async () => {
    const problems = await passes(
      '[result.steps, result.other][1].all(t, t.url == "a")',
    )
    expect(problems.map(({ code }) => code)).toEqual([])
  })
})

describe('a join of values that are no list and no map', () => {
  test.each([
    'result.plan + result.total == ""',
    '(true ? result.plan : result.total) == ""',
  ])('keeps the types of its sides: %s', async (expression) => {
    expect(await found(expression)).toEqual([error('type_mismatch')])
  })

  test('below lists, the values of its sides are named', async () => {
    const problems = await passes('([result.plan] + [result.total])[0] == ""')
    expect(problems.map(({ code, message }) => `${code} ${message}`)).toEqual([
      'type_mismatch the values are a text in "result.plan" and a whole number in "result.total", so the values that this joins have no one type',
    ])
  })
})

describe('a join of a list and a map', () => {
  test('is type_mismatch', async () => {
    expect(await found('size(result.other + result.other[0]) > 0')).toEqual([
      error('type_mismatch'),
    ])
  })
})

describe('a join of whole variables', () => {
  test('of names of other lengths checks the type that they agree on', async () => {
    expect(await found('[result, task][0].plan + 1 == 2')).toEqual([
      error('type_mismatch'),
    ])
  })
})

describe('joins that start at the same place', () => {
  test('are told apart', async () => {
    const problems = await passes(
      '([result.steps, result.other][task.visits.plan].exists(t, t != null && t.url > 3) ? result.other : result.other).size() > 0',
    )
    expect(problems.map(({ code }) => code)).toEqual(['type_mismatch'])
    expect(problems[0]?.message).toMatch(/"url" is a text/u)
  })
})

describe('joins of a value and of a value below it', () => {
  test('each keep the type that their own sides agree on', async () => {
    const inner = '([result.other[0]] + [result.other[1]]).all(t, t.url == "a")'
    expect(await found(inner)).toEqual([error('type_mismatch')])
    expect(
      await found(`(result.other + result.scores).size() > 0 && ${inner}`),
    ).toEqual([error('type_mismatch')])
  })
})

describe('a map written in the expression as a side of a join', () => {
  test('gives its values the type that the sides agree on', async () => {
    expect(
      await found(
        '(true ? {"k": result.steps} : {"k": result.other})["k"].all(t, t != null && t.count > 3)',
      ),
    ).toEqual([error('unknown_name')])
  })

  test('a field whose types differ is type_mismatch', async () => {
    const problems = await passes(
      '(true ? {"k": result.steps} : {"k": result.other})["k"].all(t, t != null && t.url > 3)',
    )
    expect(problems.map(({ code }) => code)).toEqual(['type_mismatch'])
    expect(problems[0]?.message).toMatch(/"url" is a text/u)
  })
})

describe('an item that a filter keeps only when it is not null', () => {
  test('compared with null is type_mismatch', async () => {
    const problems = await passes(
      'result.steps.filter(s, s != null).all(t, t != null && t.url != "")',
    )
    expect(
      problems.map(({ code, message, hint }) => `${code} ${message} ${hint}`),
    ).toEqual([
      'type_mismatch "t" can never be null, so this comparison always gives the same answer Drop the comparison.',
    ])
  })
})

describe('a read below a form that is not followed', () => {
  test('an item of dyn() that a macro reads is read_unchecked', async () => {
    expect(await found('dyn(result.steps).all(t, t > 3)')).toEqual([
      `unchecked read_unchecked ${plan}/passes`,
    ])
  })

  test('below dyn() is read_unchecked and nothing else', async () => {
    const problems = await passes('dyn(result.steps).all(t, t.ulr != "")')
    expect(
      problems.map(({ level, code, message }) => `${level} ${code} ${message}`),
    ).toEqual([
      'unchecked read_unchecked the names, the fields and the types that this expression reads below "dyn(result.steps)", at character 1, were not checked, because nigel does not follow the value that it gives',
    ])
  })

  test('dyn() that nothing reads below gives no problem', async () => {
    expect(await found('size(dyn(result.steps)) > 0')).toEqual([])
    expect(await found('dyn(result.steps).all(t, true)')).toEqual([])
  })

  test('below a map whose value is no chain of its variable is read_unchecked, which names that value', async () => {
    const problems = await passes(
      'result.other.map(s, [s]).all(l, l[0].ulr != "")',
    )
    expect(problems.map(({ code }) => code)).toEqual(['read_unchecked'])
    expect(problems[0]?.message).toContain('below "[s]", at character 21,')
  })

  test('makes no valid definition fail', async () => {
    const files = await changed(
      'project.yaml',
      '            agent: planner\n',
      `            agent: planner\n            passes: 'dyn(result).plan != ""'\n`,
    )
    const { ok, problems } = validateDefinition(files)
    expect(problems.map(({ code }) => code)).toContain('read_unchecked')
    expect(ok).toBe(true)
  })
})
