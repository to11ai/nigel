import { describe, expect, test } from 'vitest'
import { validateDefinition } from '../../src/definition/validate.ts'
import { changed } from '../helpers/changed.ts'
import { fixture } from '../helpers/fixtures.ts'

// An expression fits the types that the schemas declare, and its whole type
// fits its key. Both are found when the definition is checked.

function typeProblems(files: Record<string, string>) {
  return validateDefinition(files).problems.filter(
    ({ code }) => code === 'type_mismatch',
  )
}

// Each problem of types as its level, code, file and path.
function found(files: Record<string, string>) {
  return typeProblems(files).map(
    ({ level, code, file, path }) => `${level} ${code} ${file} ${path}`,
  )
}

// The example with more texts of project.yaml replaced, each `[from, to]`
// once.
async function changes(replacements: ReadonlyArray<readonly [string, string]>) {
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
const implement = `${stages}/build/loop/stages/implement`
const check = `${stages}/build/loop/stages/check`

// The fields that the result of `plan` declares next to `plan`.
const planFields = (fields: string): readonly [string, string] => [
  '                plan: { type: string }\n',
  `                plan: { type: string }\n${fields}`,
]

// A `when` on `check`, the last stage of `build`.
const checkWhen = (when: string): readonly [string, string] => [
  '            needs: implement\n',
  `            needs: implement\n            when: '${when}'\n`,
]

// A key of `implement`, written after its artifacts.
const implementKey = (line: string): readonly [string, string] => [
  '              - url: result.pr_url\n',
  `              - url: result.pr_url\n            ${line}\n`,
]

describe('the example issue-to-pr', () => {
  test('gets no type_mismatch', async () => {
    expect(typeProblems(await fixture('issue-to-pr'))).toEqual([])
  })
})

describe('a comparison of two types that can never be equal', () => {
  test('a field declared as a whole number with a text is type_mismatch, and the message holds the two types', async () => {
    const files = await changes([
      planFields('                count: { type: integer }\n'),
      checkWhen("task.results.plan.count == ''2''"),
    ])
    expect(typeProblems(files)).toEqual([
      {
        level: 'error',
        code: 'type_mismatch',
        file: 'project.yaml',
        path: `${check}/when`,
        line: 44,
        column: 13,
        message: expect.stringMatching(/int == string/u),
      },
    ])
  })

  test('the same field compared with a whole number passes', async () => {
    const files = await changes([
      planFields('                count: { type: integer }\n'),
      checkWhen('task.results.plan.count == 2'),
    ])
    expect(found(files)).toEqual([])
  })

  test('an item of a list of texts with a whole number is type_mismatch', async () => {
    const files = await changes([
      planFields(
        '                tags: { type: array, items: { type: string } }\n',
      ),
      checkWhen('task.results.plan.tags.exists(t, t == 1)'),
    ])
    expect(typeProblems(files)).toEqual([
      expect.objectContaining({
        path: `${check}/when`,
        message: expect.stringMatching(/string == int/u),
      }),
    ])
  })

  test('an item of task.labels with a whole number is type_mismatch', async () => {
    const files = await changes([checkWhen('task.labels[0] == 1')])
    expect(found(files)).toEqual([
      `error type_mismatch project.yaml ${check}/when`,
    ])
  })

  test('approved of an approval with a whole number is type_mismatch', async () => {
    const files = await changes([
      checkWhen('task.results.plan_approval.approved == 1'),
    ])
    expect(typeProblems(files)).toEqual([
      expect.objectContaining({
        path: `${check}/when`,
        message: expect.stringMatching(/bool == int/u),
      }),
    ])
  })

  test('a whole number compares with a number with a fraction', async () => {
    const files = await changes([checkWhen('task.visits.plan == 1.0')])
    expect(found(files)).toEqual([])
  })
})

describe('an operator or a function that does not fit its types', () => {
  test.each([
    ['&& on a whole number', 'task.visits.plan && true', /int/u],
    ['matches on a whole number', 'matches(task.visits.plan, "a")', /int/u],
    [
      '+ of a text and a whole number',
      '"a" + task.visits.plan == "a1"',
      /string \+ int/u,
    ],
  ])('%s is type_mismatch', async (_, when, words) => {
    const files = await changes([checkWhen(when)])
    expect(typeProblems(files)).toEqual([
      expect.objectContaining({
        code: 'type_mismatch',
        path: `${check}/when`,
        message: expect.stringMatching(words),
      }),
    ])
  })

  test('what a map allows passes on a result: size, in, a macro and ==', async () => {
    const files = await changes([
      checkWhen(
        'size(task.results.plan) > 0 && "plan" in task.results.plan && task.visits.exists(s, s == "plan") && task.results.plan == task.results.plan',
      ),
    ])
    expect(found(files)).toEqual([])
  })

  test.each([
    ['size', 'size(task.results.plan) > 0'],
    ['==', 'task.results.plan == task.results.plan'],
    ['!=', '!(task.results.plan != task.results.plan)'],
    ['in', '"plan" in task.results.plan'],
  ])(
    'a field of a result keeps its type beside %s of the whole result',
    async (_, whole) => {
      const fields = planFields('                count: { type: integer }\n')
      const unlike = await changes([
        fields,
        checkWhen(`${whole} && task.results.plan.count == "2"`),
      ])
      expect(typeProblems(unlike)).toEqual([
        expect.objectContaining({
          path: `${check}/when`,
          message: expect.stringMatching(/int == string/u),
        }),
      ])
      const alike = await changes([
        fields,
        checkWhen(`${whole} && task.results.plan.count == 2`),
      ])
      expect(found(alike)).toEqual([])
    },
  )

  test('a result compared with a whole number is type_mismatch', async () => {
    const files = await changes([implementKey('passes: result == 1')])
    expect(typeProblems(files)).toEqual([
      expect.objectContaining({
        path: `${implement}/passes`,
        message: expect.stringMatching(/map.* == int/u),
      }),
    ])
  })
})

describe('where nothing is known about a value, nothing is objected', () => {
  test.each([
    [
      'a field declared as a number',
      '                size: { type: number }\n',
      'task.results.plan.size == "a"',
    ],
    [
      'a part under oneOf',
      '                either: { oneOf: [{ type: string }, { type: integer }] }\n',
      'task.results.plan.either == "a" && task.results.plan.either == 1',
    ],
  ])('%s', async (_, field, when) => {
    const files = await changes([planFields(field), checkWhen(when)])
    expect(found(files)).toEqual([])
  })

  test('the payload of a signal gate', async () => {
    const files = await changed(
      'project.yaml',
      '      passes: result.payload.merged\n',
      '      passes: result.payload.merged == "yes" && result.payload.count == 1\n',
    )
    expect(found(files)).toEqual([])
  })
})

describe('the whole type of a key', () => {
  test.each([
    ['when', checkWhen('task.visits.plan'), `${check}/when`],
    [
      'passes',
      implementKey('passes: size(result.pr_url)'),
      `${implement}/passes`,
    ],
    ['stops', implementKey('stops: result.pr_url'), `${implement}/stops`],
  ])(
    '%s that is not true or false is type_mismatch',
    async (key, change, path) => {
      const problems = typeProblems(await changes([change]))
      expect(problems).toEqual([
        expect.objectContaining({
          level: 'error',
          code: 'type_mismatch',
          path,
          message: expect.stringContaining(key),
        }),
      ])
      expect(problems[0]?.message).toMatch(/true or false/u)
    },
  )

  test('a when that is the size of a result is type_mismatch at the when', async () => {
    const problems = typeProblems(
      await changes([checkWhen('size(task.results.plan)')]),
    )
    expect(problems).toEqual([
      expect.objectContaining({
        level: 'error',
        code: 'type_mismatch',
        path: `${check}/when`,
        message: expect.stringContaining('a whole number'),
      }),
    ])
  })

  test('a passes that is a number is type_mismatch at the passes', async () => {
    const files = await changes([
      planFields('                score: { type: integer }\n'),
      [
        '            prompt: Read the issue.',
        '            passes: result.score\n            prompt: Read the issue.',
      ],
    ])
    expect(typeProblems(files)).toEqual([
      expect.objectContaining({
        path: `${plan}/passes`,
        message: expect.stringContaining('a whole number'),
      }),
    ])
  })

  test.each([
    ['url', '- url: task.visits.implement'],
    ['document', '- { document: result.pr_url == "", title: Link }'],
  ])(
    '%s of an artifact that is no text is type_mismatch',
    async (key, line) => {
      const files = await changed(
        'project.yaml',
        '              - url: result.pr_url\n',
        `              ${line}\n`,
      )
      expect(typeProblems(files)).toEqual([
        expect.objectContaining({
          path: `${implement}/artifacts/0/${key}`,
          message: expect.stringContaining('text'),
        }),
      ])
    },
  )

  test('a when whose type is not known passes', async () => {
    const files = await changes([
      checkWhen('task.results.merged.payload.merged'),
    ])
    expect(found(files)).toEqual([])
  })
})

describe('a value of with', () => {
  test.each([
    ['a whole number', 'task.visits.plan'],
    ['true or false', 'task.results.plan_approval.approved'],
  ])(
    'that is %s is type_mismatch, and the hint says to write string(...)',
    async (words, value) => {
      const files = await changes([implementKey(`with: { N: ${value} }`)])
      expect(typeProblems(files)).toEqual([
        expect.objectContaining({
          level: 'error',
          code: 'type_mismatch',
          path: `${implement}/with/N`,
          message: expect.stringContaining(words),
          hint: expect.stringContaining('string(...)'),
        }),
      ])
    },
  )

  test('that is a list is type_mismatch', async () => {
    const files = await changes([implementKey('with: { N: task.labels }')])
    expect(typeProblems(files)).toEqual([
      expect.objectContaining({
        path: `${implement}/with/N`,
        message: expect.stringContaining('a list'),
      }),
    ])
  })

  test.each([
    ['a whole number inside string(...)', 'string(task.visits.plan)'],
    [
      'true or false inside string(...)',
      'string(task.results.plan_approval.approved)',
    ],
    ['a text', 'task.results.plan.plan'],
    [
      'a field of the payload of a signal gate',
      'task.results.merged.payload.number',
    ],
  ])('that is %s passes', async (_, value) => {
    const files = await changes([implementKey(`with: { N: ${value} }`)])
    expect(found(files)).toEqual([])
  })
})

describe('the result of an action stage whose schema allows other fields', () => {
  const open = (passes: string): readonly [string, string] => [
    '            environment: docker-node\n',
    `            environment: docker-node\n            result: { type: object, additionalProperties: true }\n            passes: '${passes}'\n`,
  ]

  test('still has ok and exit_code with their types', async () => {
    expect(found(await changes([open("result.ok == ''yes''")]))).toEqual([
      `error type_mismatch project.yaml ${check}/passes`,
    ])
  })

  test('accepts every other name, of which nothing is known', async () => {
    const files = await changes([open("result.ok && result.anything == ''x''")])
    expect(
      validateDefinition(files).problems.filter(
        ({ level }) => level === 'error',
      ),
    ).toEqual([])
  })
})

describe('an item of a list that a macro reads whole', () => {
  test('leaves the types of the other values of the expression checked', async () => {
    expect(
      found(
        await changes([
          planFields(
            '                count: { type: integer }\n                items: { type: array, items: { type: object, properties: { name: { type: string } } } }\n',
          ),
          checkWhen(
            "task.results.plan.items.exists(i, size(i) > 0) && task.results.plan.count == ''2''",
          ),
        ]),
      ),
    ).toEqual([`error type_mismatch project.yaml ${check}/when`])
  })
})

describe('a guard with has()', () => {
  test('leaves the types of the fields beside it checked', async () => {
    expect(
      found(
        await changes([
          planFields('                count: { type: integer }\n'),
          checkWhen(
            "has(task.results.plan) && task.results.plan.count == ''2''",
          ),
        ]),
      ),
    ).toEqual([`error type_mismatch project.yaml ${check}/when`])
  })
})

describe('an object read whole', () => {
  test('leaves the types of the other values of the expression checked', async () => {
    expect(
      found(
        await changes([
          implementKey(
            "passes: 'size(task.results) > 0 && task.visits.plan == ''2'''",
          ),
        ]),
      ),
    ).toEqual([`error type_mismatch project.yaml ${implement}/passes`])
  })
})

describe('an expression with an unknown name', () => {
  test('gets unknown_name and no type_mismatch that only follows from it', async () => {
    const files = await changes([
      planFields('                count: { type: integer }\n'),
      checkWhen("task.results.plan.cont == ''2''"),
    ])
    expect(
      validateDefinition(files)
        .problems.filter(({ code }) =>
          ['unknown_name', 'type_mismatch'].includes(code),
        )
        .map(({ code }) => code),
    ).toEqual(['unknown_name'])
  })

  test('still gets a type_mismatch of its own that stands after the name', async () => {
    const files = await changes([
      planFields('                count: { type: integer }\n'),
      checkWhen(
        "task.results.plan.cont == ''2'' && task.results.plan.count == ''2''",
      ),
    ])
    expect(
      validateDefinition(files)
        .problems.filter(({ code }) =>
          ['unknown_name', 'type_mismatch'].includes(code),
        )
        .map(({ code, message }) =>
          code === 'type_mismatch' ? `${code} ${message}` : code,
        ),
    ).toEqual([
      'unknown_name',
      expect.stringMatching(/^type_mismatch .*int == string/u),
    ])
  })

  test('of a variable that its key does not have still gets the type_mismatch beside it', async () => {
    const files = await changes([
      checkWhen("gates.x && task.visits.plan == ''2''"),
    ])
    expect(
      validateDefinition(files)
        .problems.filter(({ code }) =>
          ['unknown_name', 'type_mismatch'].includes(code),
        )
        .map(({ code }) => code),
    ).toEqual(['unknown_name', 'type_mismatch'])
  })
})

// A name that the CEL library knows itself, such as a type, is no variable
// of an expression. The check of names reports it, and the check of types
// neither throws on it nor adds a problem that only follows from it.
describe('an expression that reads a name of the CEL library', () => {
  const said = async (when: string) =>
    validateDefinition(await changes([checkWhen(when)]))
      .problems.filter(({ code }) =>
        ['unknown_name', 'type_mismatch'].includes(code),
      )
      .map(({ code, path, message }) => `${code} ${path} ${message}`)

  test.each([
    'string',
    'int',
    'uint',
    'double',
    'bool',
    'bytes',
    'list',
    'map',
    'type',
    'null_type',
    'optional',
    'cel',
    'google',
  ])('%s gets unknown_name once, and no type_mismatch', async (name) => {
    expect(await said(`task.results.plan.plan == ${name}`)).toEqual([
      `unknown_name ${check}/when "${name}" is not a variable: when reads task`,
    ])
  })

  test('as the type that type() is compared with', async () => {
    expect(await said('type(task.results.plan.plan) == string')).toEqual([
      `unknown_name ${check}/when "string" is not a variable: when reads task`,
    ])
  })

  const unknown = (name: string) =>
    `unknown_name ${check}/when "${name}" is not a variable: when reads task`

  test('the other types of the expression are still checked, at their place in the text', async () => {
    expect(
      await said(
        "task.results.plan.plan == string && task.visits.plan == ''2''",
      ),
    ).toEqual([
      unknown('string'),
      `type_mismatch ${check}/when the types do not fit: no such overload: int == string, at character 37`,
    ])
  })

  test('a name of three letters keeps the places in the text as well', async () => {
    expect(
      await said("task.visits.plan == int || task.visits.plan == ''2''"),
    ).toEqual([
      unknown('int'),
      `type_mismatch ${check}/when the types do not fit: no such overload: int == string, at character 28`,
    ])
  })

  test('inside type() the other types are still checked', async () => {
    expect(
      await said(
        "type(task.results.plan.plan) == string && task.visits.plan == ''2''",
      ),
    ).toEqual([
      unknown('string'),
      expect.stringMatching(/^type_mismatch .*int == string/u),
    ])
  })

  test('a name that is read twice is reported once, and the other types are checked', async () => {
    expect(
      await said(
        "task.results.plan.plan == bool && task.labels[0] == bool && task.visits.plan == ''2''",
      ),
    ).toEqual([
      unknown('bool'),
      expect.stringMatching(/^type_mismatch .*int == string/u),
    ])
  })

  test('beside a macro whose variable has the same name, only the read outside is no variable', async () => {
    expect(
      await said(
        'task.labels.exists(string, string == 1) && task.results.plan.plan == string',
      ),
    ).toEqual([
      unknown('string'),
      expect.stringMatching(/^type_mismatch .*string == int/u),
    ])
  })

  test('cel beside cel.bind is no variable, and the types inside the bind are checked', async () => {
    expect(
      await said(
        "cel.bind(n, task.visits.plan, n == ''2'') && task.results.plan.plan == cel",
      ),
    ).toEqual([
      unknown('cel'),
      expect.stringMatching(/^type_mismatch .*int == string/u),
    ])
  })

  test('as the variable of a macro it is a variable, and the types are checked', async () => {
    expect(await said('task.labels.exists(string, string == "bug")')).toEqual(
      [],
    )
    expect(await said('task.labels.exists(string, string == 1)')).toEqual([
      expect.stringMatching(/^type_mismatch .*string == int/u),
    ])
  })
})

// The checker of the library takes the type of a call on a value of which
// nothing is known from every function of that name. `of` and `none` are
// functions of its namespace `optional` only.
describe('the functions of optional values', () => {
  for (const type of ['string', 'integer', 'boolean', 'array']) {
    for (const step of ['.?merged', '[?0]']) {
      test(`${step} on ${type}`, async () => {
        const schema =
          type === 'array'
            ? 'type: array, items: { type: string }'
            : `type: ${type}`
        const files = await changes([
          planFields(`                items: { ${schema} }\n`),
          checkWhen(`task.results.plan.items${step}.hasValue()`),
        ])
        expect(found(files)).toEqual(
          type === 'array' && step === '[?0]'
            ? []
            : [`error type_mismatch project.yaml ${check}/when`],
        )
      })
    }
  }

  const said = async (when: string) =>
    validateDefinition(await changes([checkWhen(when)]))
      .problems.filter(({ code }) =>
        ['unknown_name', 'type_mismatch'].includes(code),
      )
      .map(({ code, message }) => `${code} ${message}`)

  test.each([
    ['gates.of(1) == 1', 'gates'],
    ['gates.x.none() == 1', 'gates'],
  ])('%s gets unknown_name and no type_mismatch', async (when, name) => {
    expect(await said(when)).toEqual([
      `unknown_name "${name}" is not a variable: when reads task`,
    ])
  })

  test('on the payload of a signal gate nothing is objected', async () => {
    expect(await said('task.results.merged.payload.of(1) == 1')).toEqual([])
  })

  test.each([
    'optional.of(1)',
    'optional.none()',
    'task.results.?plan.value()',
    'task.results.merged.payload.value()',
  ])('refuses %s', async (when) => {
    const problems = validateDefinition(
      await changes([checkWhen(when)]),
    ).problems.filter((p) => p.level === 'error')
    expect(problems.map((p) => p.code)).toEqual(['expression'])
    if (when.endsWith('.value()'))
      expect(problems[0]?.hint).toContain('orValue()')
  })

  test('the other types of the expression are still checked', async () => {
    expect(await said("gates.of(1) == 1 && task.visits.plan == ''2''")).toEqual(
      [
        'unknown_name "gates" is not a variable: when reads task',
        'type_mismatch the types do not fit: no such overload: int == string, at character 21',
      ],
    )
  })

  test('on a value of a known type they are still no function of it', async () => {
    expect(await said('task.results.plan.plan.of(1) == 1')).toEqual([
      expect.stringMatching(/^type_mismatch .*string\.of\(int\)/u),
    ])
    expect(await said('task.visits.plan.none() == 1')).toEqual([
      expect.stringMatching(/^type_mismatch .*int\.none\(\)/u),
    ])
  })
})
