import { describe, expect, test } from 'vitest'
import { validateDefinition } from '../../src/definition/validate.ts'
import { changed } from '../helpers/changed.ts'
import { fixture } from '../helpers/fixtures.ts'

// A field that can be `null` is written `type: [X, "null"]`. The names and
// the types below it are checked, and a use of it that fails on `null`
// needs the guard: a comparison of the same value with `null` in the same
// expression.

const code = 'field_can_be_null'

// Each problem with one of these codes as its level, code, file and path.
function found(files: Record<string, string>, ...codes: Array<string>) {
  const wanted = codes.length === 0 ? [code] : codes
  return validateDefinition(files)
    .problems.filter((problem) => wanted.includes(problem.code))
    .map(
      (problem) =>
        `${problem.level} ${problem.code} ${problem.file} ${problem.path}`,
    )
}

// The message and the hint of the one problem with this code.
function said(files: Record<string, string>, of = code) {
  const problems = validateDefinition(files).problems.filter(
    (problem) => problem.code === of,
  )
  expect(problems).toHaveLength(1)
  const [{ message, hint } = { message: '', hint: undefined }] = problems
  return { message, hint }
}

// The example with texts of project.yaml replaced, each `[from, to]` once.
async function changes(
  ...replacements: ReadonlyArray<readonly [string, string]>
) {
  const [[from, to] = ['', ''], ...rest] = replacements
  const files = await changed('project.yaml', from, to)
  for (const [before, after] of rest) {
    const text = files['project.yaml'] ?? ''
    if (!text.includes(before)) throw new Error(`project.yaml has no ${before}`)
    files['project.yaml'] = text.replace(before, after)
  }
  return files
}

const stages = '/process/stages'
const plan = `${stages}/planning/loop/stages/plan`
const planApproval = `${stages}/planning/loop/stages/plan_approval`
const check = `${stages}/build/loop/stages/check`

// The result of `plan` in the example replaced by one with these
// properties, all of them required.
const withFields = (
  properties: Record<string, unknown>,
): readonly [string, string] => [
  '            result:\n              type: object\n              required: [plan]\n              properties:\n                plan: { type: string }\n',
  `            result: ${JSON.stringify({
    type: 'object',
    required: Object.keys(properties),
    properties,
  })}\n`,
]

const text = { type: 'string' }

// An object with the field `url` that can be `null`, the type list in
// this order.
const pullRequest = (type: ReadonlyArray<string> = ['object', 'null']) => ({
  type,
  required: ['url'],
  properties: { url: text },
})
const review = withFields({ plan: text, pull_request: pullRequest() })

// A key added to a stage of the example, after a line of that stage.
const planKey = (key: string): readonly [string, string] => [
  '            agent: planner\n',
  `            agent: planner\n            ${key}\n`,
]
const checkKey = (key: string): readonly [string, string] => [
  '            needs: implement\n',
  `            needs: implement\n            ${key}\n`,
]
const approvalKey = (key: string): readonly [string, string] => [
  '            description: A person approves every plan.\n',
  `            description: A person approves every plan.\n            ${key}\n`,
]
const subject = (to: string): readonly [string, string] => [
  'approval: { who: approver, timeout: 72h }',
  `approval: { who: approver, timeout: 72h, subject: ${to} }`,
]

describe('the example issue-to-pr', () => {
  test('gets none of these problems', async () => {
    expect(found(await fixture('issue-to-pr'))).toEqual([])
  })
})

describe('a type that lists one type and "null"', () => {
  const guarded = (name: string) =>
    planKey(
      `passes: 'result.pull_request != null && result.pull_request.${name} != ""'`,
    )

  test.each([
    ['the type first', ['object', 'null']],
    ['"null" first', ['null', 'object']],
  ])('has the names below it checked, with %s', async (_, type) => {
    const files = await changes(
      withFields({ plan: text, pull_request: pullRequest(type) }),
      guarded('ulr'),
    )
    expect(found(files, 'unknown_name', 'schema_part_unchecked')).toEqual([
      `error unknown_name project.yaml ${plan}/passes`,
    ])
    expect(said(files, 'unknown_name').message).toBe(
      '"result.pull_request" declares no field "ulr"',
    )
  })

  test('is no part that is not checked, and a name that it declares is none', async () => {
    const files = await changes(review, guarded('url'))
    expect(
      found(files, 'unknown_name', 'schema_part_unchecked', 'type_mismatch'),
    ).toEqual([])
    expect(validateDefinition(files).ok).toBe(true)
  })

  test('has the types below it checked', async () => {
    const files = await changes(
      review,
      planKey(
        `passes: 'result.pull_request != null && result.pull_request.url == 2'`,
      ),
    )
    expect(found(files, 'type_mismatch')).toEqual([
      `error type_mismatch project.yaml ${plan}/passes`,
    ])
    expect(said(files, 'type_mismatch').message).toMatch(/string == int/u)
  })

  test('has the items of a list below it checked', async () => {
    const files = await changes(
      withFields({
        plan: text,
        steps: {
          type: ['array', 'null'],
          maxItems: 20,
          items: {
            type: 'object',
            required: ['file'],
            properties: { file: text },
          },
        },
      }),
      planKey(
        `passes: 'result.steps != null && result.steps.exists(s, s.fiel == "a.ts")'`,
      ),
    )
    expect(found(files, 'unknown_name', 'schema_part_unchecked')).toEqual([
      `error unknown_name project.yaml ${plan}/passes`,
    ])
  })
})

describe('null written another way stays a part that is not checked', () => {
  const unchecked = async (schema: unknown) => {
    const files = await changes(
      withFields({ plan: text, pull_request: schema }),
      planKey(`passes: 'result.pull_request.ulr != ""'`),
    )
    return validateDefinition(files)
      .problems.filter((problem) =>
        [code, 'unknown_name', 'schema_part_unchecked'].includes(problem.code),
      )
      .map((problem) => `${problem.level} ${problem.code} ${problem.path}`)
  }

  test('a type that lists two types besides "null"', async () => {
    expect(await unchecked({ type: ['object', 'string', 'null'] })).toEqual([
      `unchecked schema_part_unchecked ${plan}/result/properties/pull_request/type`,
    ])
  })

  test('a part under anyOf with a branch of the type "null"', async () => {
    expect(
      await unchecked({ anyOf: [pullRequest(['object']), { type: 'null' }] }),
    ).toEqual([
      `unchecked schema_part_unchecked ${plan}/result/properties/pull_request/anyOf`,
    ])
  })

  test('a part under oneOf with a branch of the type "null"', async () => {
    expect(
      await unchecked({ oneOf: [pullRequest(['object']), { type: 'null' }] }),
    ).toEqual([
      `unchecked schema_part_unchecked ${plan}/result/properties/pull_request/oneOf`,
    ])
  })

  test('the type "null" alone is a value below which nothing has a name', async () => {
    expect(await unchecked({ type: 'null' })).toEqual([])
    expect(await unchecked({ type: ['null'] })).toEqual([])
  })
})

describe('the check of types takes a comparison with null', () => {
  const fields = withFields({
    plan: text,
    note: { type: ['string', 'null'] },
    count: { type: ['integer', 'null'] },
    details: { type: 'object', required: ['kind'], properties: { kind: text } },
    steps: {
      type: 'array',
      maxItems: 20,
      items: pullRequest(),
    },
  })
  const typed = async (passes: string) =>
    found(
      await changes(fields, planKey(`passes: '${passes}'`)),
      'type_mismatch',
    )

  test.each([
    ['a text with !=', 'result.note != null'],
    ['a text with ==, null first', 'null == result.note || result.note != ""'],
    ['a whole number', 'result.count == null || result.count > 2'],
    [
      'an item of a list, inside a macro',
      'result.steps.all(s, s != null && s.url != "")',
    ],
    [
      'an item of a list, at a written index',
      'result.steps[0] != null && result.steps[0].url != ""',
    ],
  ])('of %s that can be null fits', async (_, passes) => {
    expect(await typed(passes)).toEqual([])
  })

  test('the types beside the comparison are still checked', async () => {
    const files = await changes(
      fields,
      planKey(`passes: 'result.note != null && result.note == 2'`),
    )
    expect(said(files, 'type_mismatch').message).toBe(
      'the types do not fit: no such overload: string == int, at character 24',
    )
  })

  test('the types of an item that can be null are checked inside a macro', async () => {
    const files = await changes(
      fields,
      planKey(`passes: 'result.steps.all(s, s != null && s.url == 2)'`),
    )
    expect(said(files, 'type_mismatch').message).toMatch(/string == int/u)
  })

  test('a text that can never be null is type_mismatch, with its own message and hint', async () => {
    const files = await changes(
      fields,
      planKey(`passes: 'result.plan != null'`),
    )
    expect(found(files, 'type_mismatch')).toEqual([
      `error type_mismatch project.yaml ${plan}/passes`,
    ])
    expect(said(files, 'type_mismatch')).toEqual({
      message:
        'the field "plan" of the result of "plan" can never be null, so this comparison always gives the same answer',
      hint: 'Allow null in its type, such as [string, "null"], or drop the comparison.',
    })
  })

  test('an object that can never be null is type_mismatch as well', async () => {
    const files = await changes(
      fields,
      planKey(`passes: 'null == result.details || result.details.kind != ""'`),
    )
    expect(said(files, 'type_mismatch')).toEqual({
      message:
        'the field "details" of the result of "plan" can never be null, so this comparison always gives the same answer',
      hint: 'Allow null in its type, such as [object, "null"], or drop the comparison.',
    })
  })

  test('a field below an object is named by its way down', async () => {
    const files = await changes(
      fields,
      planKey(`passes: 'result.details.kind != null'`),
    )
    expect(said(files, 'type_mismatch').message).toBe(
      'the field "details.kind" of the result of "plan" can never be null, so this comparison always gives the same answer',
    )
  })

  test('one problem names every such field of the expression, each once', async () => {
    const files = await changes(
      fields,
      planKey(
        `passes: 'result.plan != null && result.details != null && result.plan == null && result.note != null'`,
      ),
    )
    expect(said(files, 'type_mismatch')).toEqual({
      message:
        'the field "plan" of the result of "plan" and the field "details" of the result of "plan" can never be null, so these comparisons always give the same answer',
      hint: 'Allow null in the type of each that may hold no value, such as [string, "null"], or drop its comparison.',
    })
  })

  test('a value that the engine sets can never be null, and the hint names no type', async () => {
    const files = await changes(
      checkKey(`when: 'task.results.plan_approval.approved != null'`),
    )
    expect(found(files, 'type_mismatch')).toEqual([
      `error type_mismatch project.yaml ${check}/when`,
    ])
    expect(said(files, 'type_mismatch')).toEqual({
      message:
        '"task.results.plan_approval.approved" can never be null, so this comparison always gives the same answer',
      hint: 'Drop the comparison.',
    })
  })

  test('an expression that reads a name which nothing declares is still checked', async () => {
    const files = await changes(
      fields,
      planKey(
        `passes: 'result.note != null && result.count != null && _n00 == _n01'`,
      ),
    )
    expect(found(files, 'type_mismatch', 'unknown_name')).toEqual([
      `error unknown_name project.yaml ${plan}/passes`,
      `error unknown_name project.yaml ${plan}/passes`,
    ])
  })

  test('a key of a map that a macro walks is text and can never be null', async () => {
    const files = await changes(
      checkKey(`when: 'task.visits.exists(k, k != null)'`),
    )
    expect(found(files, 'type_mismatch')).toEqual([
      `error type_mismatch project.yaml ${check}/when`,
    ])
    expect(said(files, 'type_mismatch')).toEqual({
      message:
        'the key "k" can never be null, so this comparison always gives the same answer',
      hint: 'Drop the comparison.',
    })
  })

  test('a key of an object of a result can never be null, and the hint names no type', async () => {
    const files = await changes(
      fields,
      planKey(`passes: 'result.details.exists(k, null == k)'`),
    )
    expect(said(files, 'type_mismatch')).toEqual({
      message:
        'the key "k" can never be null, so this comparison always gives the same answer',
      hint: 'Drop the comparison.',
    })
  })

  test('an item of a list of texts that a macro walks can never be null', async () => {
    const files = await changes(
      checkKey(`when: 'task.labels.exists(l, l != null)'`),
    )
    expect(said(files, 'type_mismatch').message).toBe(
      '"l" can never be null, so this comparison always gives the same answer',
    )
  })

  test('beside a name of the CEL library, the comparison with null fits and the other types are checked at their place', async () => {
    const files = await changes(
      fields,
      planKey(
        `passes: 'result.note != null && result.plan == string && result.count == "2"'`,
      ),
    )
    expect(
      validateDefinition(files)
        .problems.filter((problem) =>
          ['unknown_name', 'type_mismatch', code].includes(problem.code),
        )
        .map((problem) => `${problem.code} ${problem.message}`),
    ).toEqual([
      'unknown_name "string" is not a variable: passes reads result and task',
      // `==` takes a value that can be null, so `count` needs no guard.
      'type_mismatch the types do not fit: no such overload: int == string, at character 49',
    ])
  })

  test('a name of the CEL library compared with null gets unknown_name alone', async () => {
    const files = await changes(
      fields,
      planKey(`passes: 'string != null && null == optional'`),
    )
    expect(found(files, 'unknown_name', 'type_mismatch', code)).toEqual([
      `error unknown_name project.yaml ${plan}/passes`,
      `error unknown_name project.yaml ${plan}/passes`,
    ])
  })

  test('the payload of a signal gate, of which nothing is known, gets nothing', async () => {
    const files = await changes([
      '      passes: result.payload.merged\n',
      `      passes: 'result.payload != null && result.payload.merged != null'\n`,
    ])
    expect(found(files, 'type_mismatch', code)).toEqual([])
  })

  test('a number that can never be null is type_mismatch as well', async () => {
    const files = await changes(
      withFields({ plan: text, ratio: { type: 'number' } }),
      planKey(`passes: 'result.ratio != null'`),
    )
    expect(said(files, 'type_mismatch')).toEqual({
      message:
        'the field "ratio" of the result of "plan" can never be null, so this comparison always gives the same answer',
      hint: 'Allow null in its type, such as [number, "null"], or drop the comparison.',
    })
  })

  test('a part of which nothing is known gets nothing', async () => {
    const files = await changes(
      withFields({ plan: text, more: { type: ['string', 'integer'] } }),
      planKey(`passes: 'result.more != null'`),
    )
    expect(found(files, 'type_mismatch', code)).toEqual([])
  })

  test('a variable of a macro with the name of a stand-in of the checker is still checked', async () => {
    expect(
      await typed(
        'result.note != null && result.steps.exists(_n00, result.note != null && _n00 != null)',
      ),
    ).toEqual([])
  })
})

// A result of `plan` with one field of each kind that can be `null`.
const nullable = withFields({
  plan: text,
  pull_request: pullRequest(),
  note: { type: ['string', 'null'] },
  flag: { type: ['boolean', 'null'] },
  other: { type: ['boolean', 'null'] },
  count: { type: ['integer', 'null'] },
  tags: { type: ['array', 'null'], maxItems: 20, items: text },
})
const passes = (expression: string) =>
  changes(nullable, planKey(`passes: '${expression}'`))

describe('an optional read', () => {
  test('an inner comparison does not guard another use in the outer fallback', async () => {
    const inner = 'result.?flag.orValue(result.other) != null && !result.other'
    expect(
      said(await passes(`[true][?1].orValue(${inner})`)).message,
    ).toContain('"other"')
  })

  test('the same written fallback can have different receivers in two bindings', async () => {
    const choice = 'x.orValue(result.other)'
    const first = `cel.bind(x, result.?flag, ${choice} != null)`
    const second = `cel.bind(x, [true][?1], !${choice})`
    expect(said(await passes(`${first} && ${second}`)).message).toContain(
      '"other"',
    )
  })

  test.each([
    'result.?flag.orValue(result.other)',
    'result.?flag.or(result.?other).orValue(false)',
    '(true ? result.?flag : result.?other).orValue(false)',
  ])('a comparison of %s guards only the chosen value', async (read) => {
    expect(
      said(await passes(`${read} != null && !result.other`)).message,
    ).toContain('"other"')
    expect(
      found(await passes(`${read} != null && !${read}`), code, 'type_mismatch'),
    ).toEqual([])
  })

  test.each([
    'result.?flag.orValue(cel.bind(x, result.other, x)) != null',
    '(true ? result.pull_request : result.pull_request).?url.hasValue()',
    'cel.bind(x, result.pull_request, x).?url.hasValue()',
    'result.?tags.orValue(result.tags)[?0].hasValue()',
    '[result.flag][?0].hasValue()',
    '[result.pull_request][?0].url.orValue("") != ""',
    '{"pr": result.pull_request}[?"pr"].url.orValue("") != ""',
    'result.pull_request.?url.orValue("") != ""',
    'result[?"pull_request"].url.hasValue()',
    'result.tags[?0].orValue("") == ""',
    'result.?flag.hasValue()',
    'result.?flag.orValue(true) != null && !result.?flag.orValue(true)',
  ])('%s needs no other guard', async (expression) => {
    expect(
      validateDefinition(await passes(expression)).problems.filter(
        (p) => p.level === 'error',
      ),
    ).toEqual([])
  })

  test.each([
    'result.?flag',
    'result.?flag.or(result.?flag)',
    '(true ? result.?flag : result.?flag)',
    'cel.bind(x, result.?flag, x)',
  ])('orValue does not guard a final null of %s', async (read) => {
    const problem = said(await passes(`!${read}.orValue(true)`))
    expect(problem.message).toContain(
      'orValue() replaces a missing value, not null',
    )
    expect(problem.hint).toContain('null')
    if (read === 'result.?flag')
      expect(problem.hint).toContain('result.?flag.orValue(true) != null')
  })

  test.each(['result.pull_request.?ulr', 'result.?pull_request[?"ulr"]'])(
    'checks names in %s',
    async (expression) => {
      expect(
        said(await passes(`${expression}.hasValue()`), 'unknown_name').hint,
      ).toContain('url')
    },
  )

  test.each(['result.?flag', 'result.?flag.or(result.?flag)'])(
    'refuses %s as the whole value',
    async (expression) => {
      expect(said(await passes(expression), 'type_mismatch').hint).toContain(
        'orValue()',
      )
    },
  )
})

describe('a read through a field that can be null', () => {
  test('is an error at the key, with the field and a guard made from the expression', async () => {
    const files = await passes('result.pull_request.url != ""')
    expect(found(files)).toEqual([`error ${code} project.yaml ${plan}/passes`])
    expect(said(files)).toEqual({
      message:
        'the field "pull_request" of the result of "plan" can be null, so this expression fails when it is',
      hint: 'Compare it with null first, such as result.pull_request != null && result.pull_request.url != "". Or read through it with .? and end with orValue().',
    })
    expect(validateDefinition(files).ok).toBe(false)
  })

  test('is found in a later stage that reads it as task.results', async () => {
    const files = await changes(
      nullable,
      checkKey(`when: 'task.results.plan.pull_request.url != ""'`),
    )
    expect(found(files)).toEqual([`error ${code} project.yaml ${check}/when`])
    expect(said(files).hint).toBe(
      'Compare it with null first, such as task.results.plan.pull_request != null && task.results.plan.pull_request.url != "". Or read through it with .? and end with orValue().',
    )
  })

  test('a field of a field that can be null is named by its way down', async () => {
    const files = await changes(
      withFields({
        plan: text,
        review: {
          type: 'object',
          required: ['pull_request'],
          properties: { pull_request: pullRequest() },
        },
      }),
      planKey(`passes: 'result.review.pull_request.url != ""'`),
    )
    expect(said(files).message).toBe(
      'the field "review.pull_request" of the result of "plan" can be null, so this expression fails when it is',
    )
  })
})

describe('every use but ==, != and the left of in needs the guard', () => {
  test.each([
    ['!', '!result.flag'],
    ['&&', 'result.flag && result.plan != ""'],
    ['the condition of ? :', 'result.flag ? true : false'],
    ['the whole value of the key', 'result.flag'],
    ['<', 'result.count < 3'],
    ['+', 'result.count + 1 == 3'],
    ['size()', 'size(result.tags) > 0'],
    ['a function of the value', 'result.note.startsWith("a")'],
    ['a macro', 'result.tags.exists(t, t == "a")'],
    ['an index', 'result.tags[0] == "a"'],
    ['the right of in', '"a" in result.tags'],
  ])('%s is an error', async (_, expression) => {
    expect(found(await passes(expression))).toEqual([
      `error ${code} project.yaml ${plan}/passes`,
    ])
  })

  test.each([
    ['== with a value', 'result.note == "none"'],
    ['!= with another field', 'result.note != result.plan'],
    ['the left of in', 'result.count in [1, 2]'],
    ['== with null', 'result.pull_request == null'],
  ])('%s is none', async (_, expression) => {
    expect(found(await passes(expression), code, 'type_mismatch')).toEqual([])
  })

  test('the whole value of a key that is text gets a guard that gives a text', async () => {
    const files = await changes(
      nullable,
      planKey('artifacts: [{ document: result.note, title: Note }]'),
    )
    expect(found(files)).toEqual([
      `error ${code} project.yaml ${plan}/artifacts/0/document`,
    ])
    expect(said(files).hint).toBe(
      'Compare it with null first, such as result.note != null ? result.note : "".',
    )
  })

  test('the hint of a long expression holds the guard alone', async () => {
    const long = Array.from({ length: 12 }, () => 'result.plan != ""').join(
      ' && ',
    )
    expect(said(await passes(`!result.flag && ${long}`)).hint).toBe(
      'Compare it with null first, such as result.flag != null && ...',
    )
  })

  test('the hint puts an expression of || in parentheses', async () => {
    expect(said(await passes('result.flag || result.plan == ""')).hint).toBe(
      'Compare it with null first, such as result.flag != null && (result.flag || result.plan == "").',
    )
  })
})

describe('a comparison of the same value with null is its guard', () => {
  test.each([
    [
      '!= null before the read',
      'result.pull_request != null && result.pull_request.url != ""',
    ],
    [
      '== null before the read',
      'result.pull_request == null || result.pull_request.url != ""',
    ],
    [
      'null first',
      'null != result.pull_request && result.pull_request.url != ""',
    ],
    [
      'after the read',
      'result.pull_request.url != "" || result.pull_request == null',
    ],
    [
      'in a condition of ? :',
      '(result.pull_request == null ? "" : result.pull_request.url) != ""',
    ],
    ['of a value that is used whole', 'result.flag != null && result.flag'],
  ])('%s', async (_, expression) => {
    expect(found(await passes(expression), code, 'type_mismatch')).toEqual([])
  })

  test('a guard of another field is none', async () => {
    expect(
      found(
        await passes('result.note != null && result.pull_request.url != ""'),
      ),
    ).toEqual([`error ${code} project.yaml ${plan}/passes`])
  })

  test('a guard in another expression is none', async () => {
    expect(
      found(
        await changes(
          nullable,
          planKey(
            `stops: 'result.pull_request == null'\n            passes: 'result.pull_request.url != ""'`,
          ),
        ),
      ),
    ).toEqual([`error ${code} project.yaml ${plan}/passes`])
  })

  test('a guard through task.results guards a read through result', async () => {
    expect(
      found(
        await passes(
          'task.results.plan.pull_request != null && result.pull_request.url != ""',
        ),
      ),
    ).toEqual([])
  })
})

describe('has() is no guard against null', () => {
  test('has() of the field leaves the error, and the message says why', async () => {
    const files = await passes(
      'has(result.pull_request) && result.pull_request.url != ""',
    )
    expect(found(files)).toEqual([`error ${code} project.yaml ${plan}/passes`])
    expect(said(files).message).toBe(
      'the field "pull_request" of the result of "plan" can be null, so this expression fails when it is; has() is true for null, so it is no guard here',
    )
  })

  test('has() of a field below it reads it, and needs the guard itself', async () => {
    const files = await passes('has(result.pull_request.url)')
    expect(found(files)).toEqual([`error ${code} project.yaml ${plan}/passes`])
    expect(said(files).message).toBe(
      'the field "pull_request" of the result of "plan" can be null, so this expression fails when it is',
    )
  })

  test('has() of the field alone fails on no null', async () => {
    expect(found(await passes('has(result.pull_request)'))).toEqual([])
  })
})

describe('one problem for each expression and result', () => {
  test('names every field once, also one that is read twice', async () => {
    expect(
      said(
        await passes(
          '!result.flag && result.pull_request.url != "" && result.pull_request.url != "x"',
        ),
      ),
    ).toEqual({
      message:
        'the fields "flag" and "pull_request" of the result of "plan" can be null, so this expression fails when one of them is',
      hint: 'Compare each with null first, such as result.flag != null && result.pull_request != null && !result.flag && result.pull_request.url != "" && result.pull_request.url != "x". Or read through it with .? and end with orValue().',
    })
  })

  test('names only the fields that have no guard', async () => {
    expect(
      said(
        await passes(
          'result.flag != null && !result.flag && result.pull_request.url != ""',
        ),
      ).message,
    ).toBe(
      'the field "pull_request" of the result of "plan" can be null, so this expression fails when it is',
    )
  })

  test('two expressions get a problem each', async () => {
    expect(
      found(
        await changes(
          nullable,
          planKey(`passes: '!result.flag'\n            stops: 'result.flag'`),
        ),
      ),
    ).toEqual([
      `error ${code} project.yaml ${plan}/passes`,
      `error ${code} project.yaml ${plan}/stops`,
    ])
  })
})

describe('a value of which little is known can still be null', () => {
  test('a number that can be null needs the guard', async () => {
    const ratio = withFields({
      plan: text,
      ratio: { type: ['number', 'null'] },
    })
    expect(
      found(await changes(ratio, planKey(`passes: 'result.ratio > 0.5'`))),
    ).toEqual([`error ${code} project.yaml ${plan}/passes`])
    expect(
      found(
        await changes(
          ratio,
          planKey(`passes: 'result.ratio != null && result.ratio > 0.5'`),
        ),
        code,
        'type_mismatch',
      ),
    ).toEqual([])
  })

  test('an object that can be null and declares no properties needs the guard', async () => {
    const more = withFields({ plan: text, more: { type: ['object', 'null'] } })
    expect(
      found(
        await changes(more, planKey(`passes: 'result.more.kind == "fix"'`)),
        code,
        'schema_part_unchecked',
      ),
    ).toEqual([
      `unchecked schema_part_unchecked project.yaml ${plan}/result/properties/more/properties`,
      `error ${code} project.yaml ${plan}/passes`,
    ])
    expect(
      found(
        await changes(
          more,
          planKey(`passes: 'result.more != null && result.more.kind == "fix"'`),
        ),
      ),
    ).toEqual([])
  })
})

describe('an item of a list that can be null', () => {
  const steps = withFields({
    plan: text,
    steps: { type: 'array', maxItems: 20, items: pullRequest() },
  })
  const stepsPass = (expression: string) =>
    changes(steps, planKey(`passes: '${expression}'`))

  test.each([
    'result.steps.filter(s, true)[?0].url.orValue("") != ""',
    'result.steps.map(s, s.?url)[0].orValue("") != ""',
    '[result.steps[0]].map(s, s.?url)[0].orValue("") != ""',
    'result.steps.map(s, s.?url).exists(u, u.orValue("") != "")',
  ])('keeps optional steps through a macro in %s', async (expression) => {
    expect(
      found(
        await stepsPass(expression),
        code,
        'expression',
        'type_mismatch',
        'read_unchecked',
      ),
    ).toEqual([])
  })

  test('needs the guard inside the macro that walks it', async () => {
    const files = await stepsPass('result.steps.exists(s, s.url == "a")')
    expect(found(files)).toEqual([`error ${code} project.yaml ${plan}/passes`])
    expect(said(files)).toEqual({
      message:
        'the field "steps[]" of the result of "plan" can be null, so this expression fails when it is',
      hint: 'Compare it with null first, where it is read, such as s != null && ... Or read through it with .? and end with orValue().',
    })
  })

  test('is guarded by a comparison inside the same macro', async () => {
    expect(
      found(
        await stepsPass('result.steps.exists(s, s != null && s.url == "a")'),
        code,
        'type_mismatch',
      ),
    ).toEqual([])
  })

  test('is not guarded by a comparison inside another macro', async () => {
    expect(
      found(
        await stepsPass(
          'result.steps.exists(s, s != null) && result.steps.exists(t, t.url == "a")',
        ),
      ),
    ).toEqual([`error ${code} project.yaml ${plan}/passes`])
  })

  test('at a written index is guarded by a comparison at the same index', async () => {
    expect(
      found(
        await stepsPass('result.steps[0] != null && result.steps[0].url != ""'),
        code,
        'type_mismatch',
      ),
    ).toEqual([])
  })

  test('below an index that is not written as a number has no guard, and the hint says so', async () => {
    const files = await stepsPass(
      'result.steps[task.visits.plan] != null && result.steps[task.visits.plan].url != ""',
    )
    expect(found(files)).toEqual([`error ${code} project.yaml ${plan}/passes`])
    expect(said(files).hint).toBe(
      'No comparison guards a value at or below an index that is not written as a whole number. Walk the list with a macro, and compare the value with null inside it. Or read through it with .? and end with orValue().',
    )
  })

  test('at an index that is a fraction has no guard, as it is no whole number', async () => {
    expect(
      found(
        await stepsPass(
          'result.steps[0.5] != null && result.steps[0.5].url != ""',
        ),
      ),
    ).toEqual([`error ${code} project.yaml ${plan}/passes`])
  })

  test('the hint holds the guard of a written index and the way out of an index that no comparison guards', async () => {
    expect(
      said(
        await stepsPass(
          'result.steps[0].url != "" && result.steps[task.visits.plan].url != ""',
        ),
      ).hint,
    ).toBe(
      'Compare it with null first, such as result.steps[0] != null && ... No comparison guards a value at or below an index that is not written as a whole number. Walk the list with a macro, and compare the value with null inside it. Or read through it with .? and end with orValue().',
    )
  })

  test('the hint holds a guard for a written index and one for the variable of a macro', async () => {
    const files = await stepsPass(
      'result.steps[0].url != "" && result.steps.exists(s, s.url == "a")',
    )
    expect(said(files)).toEqual({
      message:
        'the field "steps[]" of the result of "plan" can be null, so this expression fails when it is',
      hint: 'Compare it with null first, such as result.steps[0] != null && ... Compare it with null first, where it is read, such as s != null && ... Or read through it with .? and end with orValue().',
    })
  })

  test('the guards of that hint, each where it says, leave no error', async () => {
    expect(
      found(
        await stepsPass(
          'result.steps[0] != null && result.steps[0].url != "" && result.steps.exists(s, s != null && s.url == "a")',
        ),
        code,
        'type_mismatch',
      ),
    ).toEqual([])
  })

  test('two macros with a variable of the same name get one guard in the hint', async () => {
    expect(
      said(
        await stepsPass(
          'result.steps.exists(s, s.url == "a") && result.steps.all(s, s.url != "b")',
        ),
      ).hint,
    ).toBe(
      'Compare it with null first, where it is read, such as s != null && ... Or read through it with .? and end with orValue().',
    )
  })

  test('two lists read at an index that no comparison guards are both named', async () => {
    const texts = {
      type: 'array',
      maxItems: 20,
      items: { type: ['string', 'null'] },
    }
    const files = await changes(
      withFields({ plan: text, a: texts, b: texts }),
      planKey(
        `passes: 'size(result.a[task.visits.plan]) + size(result.b[task.visits.plan]) > 0'`,
      ),
    )
    expect(said(files)).toEqual({
      message:
        'the fields "a[]" and "b[]" of the result of "plan" can be null, so this expression fails when one of them is',
      hint: 'No comparison guards a value at or below an index that is not written as a whole number. Walk the list with a macro, and compare the value with null inside it.',
    })
  })

  test('another field of the same problem keeps its guard beside an index that no comparison guards', async () => {
    const files = await changes(
      withFields({
        plan: text,
        flag: { type: ['boolean', 'null'] },
        steps: { type: 'array', maxItems: 20, items: pullRequest() },
      }),
      planKey(
        `passes: '!result.flag && result.steps[task.visits.plan].url != ""'`,
      ),
    )
    expect(said(files)).toEqual({
      message:
        'the fields "flag" and "steps[]" of the result of "plan" can be null, so this expression fails when one of them is',
      hint: 'Compare it with null first, such as result.flag != null && ... No comparison guards a value at or below an index that is not written as a whole number. Walk the list with a macro, and compare the value with null inside it. Or read through it with .? and end with orValue().',
    })
  })

  test('at a written index is not guarded by a comparison at another index', async () => {
    expect(
      found(
        await stepsPass('result.steps[0] != null && result.steps[1].url != ""'),
      ),
    ).toEqual([`error ${code} project.yaml ${plan}/passes`])
  })
})

describe('a subject is a read', () => {
  const summary = withFields({
    plan: text,
    summary: { type: ['string', 'null'] },
  })

  test('a subject that names a field which can be null is an error at the subject', async () => {
    const files = await changes(summary, subject('task.results.plan.summary'))
    expect(found(files)).toEqual([
      `error ${code} project.yaml ${planApproval}/approval/subject`,
    ])
    expect(said(files)).toEqual({
      message:
        'the subject names the field "summary", which can be null in the result of "plan", so there may be nothing to approve',
      hint: 'Compare it with null in the "when" of the approval, such as when: task.results.plan.summary != null.',
    })
  })

  test('a subject that names a field which cannot be null, or the whole result, is none', async () => {
    expect(
      found(await changes(summary, subject('task.results.plan.plan'))),
    ).toEqual([])
    expect(found(await changes(summary, subject('task.results.plan')))).toEqual(
      [],
    )
  })

  test('the when of the approval can hold the guard', async () => {
    expect(
      found(
        await changes(
          summary,
          subject('task.results.plan.summary'),
          approvalKey(`when: 'task.results.plan.summary != null'`),
        ),
        code,
        'type_mismatch',
      ),
    ).toEqual([])
  })

  test('a when that holds == null is no guard: it asks for nothing to approve', async () => {
    expect(
      found(
        await changes(
          summary,
          subject('task.results.plan.summary'),
          approvalKey(`when: 'task.results.plan.summary == null'`),
        ),
      ),
    ).toEqual([`error ${code} project.yaml ${planApproval}/approval/subject`])
  })

  test('has() in the when of the approval is no guard', async () => {
    expect(
      found(
        await changes(
          summary,
          subject('task.results.plan.summary'),
          approvalKey(`when: 'has(task.results.plan.summary)'`),
        ),
      ),
    ).toEqual([`error ${code} project.yaml ${planApproval}/approval/subject`])
  })
})
