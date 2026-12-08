import { describe, expect, test } from 'vitest'
import { declaredResults } from '../../src/definition/checks/schemas.ts'
import { parseDefinition } from '../../src/definition/parse.ts'
import { validateDefinition } from '../../src/definition/validate.ts'
import { changed } from '../helpers/changed.ts'
import { fixture } from '../helpers/fixtures.ts'

// A declared schema compiles and keeps its limits, and a problem of a
// schema names the place where the author wrote it.

// The codes of this check.
const ofSchemas = /^(result_schema|schema_limit|format_not_checked)$/u

// The problems of this check, as the command line reports them.
function schemaProblems(files: Record<string, string>) {
  return validateDefinition(files).problems.filter(({ code }) =>
    ofSchemas.test(code),
  )
}

const plan = '/process/stages/planning/loop/stages/plan'
const check = '/process/stages/build/loop/stages/check'
const implement = '/process/stages/build/loop/stages/implement'

// The example with the result of `plan` written as given, in the lines of
// the property `plan`.
const planProperty = (property: string) =>
  changed(
    'project.yaml',
    '                plan: { type: string }\n',
    `                plan: ${property}\n`,
  )

// The example with `check` and `implement` naming the file
// schemas/report.yaml as their result, which holds the given text.
const sharedReport = async (report: string) => {
  const files = await changed(
    'project.yaml',
    '            run: npm test\n',
    '            run: npm test\n            result: report\n',
    { 'schemas/report.yaml': report },
  )
  const project = (files['project.yaml'] ?? '').replace(
    `            result:
              type: object
              required: [pr_url]
              properties:
                pr_url: { type: string }
`,
    '            result: report\n',
  )
  return { ...files, 'project.yaml': project }
}

describe('the example issue-to-pr', () => {
  test('gets none of these problems', async () => {
    expect(schemaProblems(await fixture('issue-to-pr'))).toEqual([])
  })
})

describe('a result that does not compile', () => {
  test('is result_schema at the place of the fault, with the words of the library', async () => {
    expect(schemaProblems(await planProperty('{ type: strnig }'))).toEqual([
      {
        level: 'error',
        code: 'result_schema',
        file: 'project.yaml',
        path: `${plan}/result/properties/plan/type`,
        line: 22,
        column: 25,
        message: expect.stringContaining('the schema does not compile'),
      },
    ])
  })

  test('still gets the missing limit and the format beside it', async () => {
    const problems = schemaProblems(
      await planProperty(
        '{ type: object, properties: { a: { type: strnig }, b: { type: string, pattern: "^b" }, c: { type: string, format: email } } }',
      ),
    )
    expect(problems.map(({ code, path }) => `${code} ${path}`)).toEqual([
      `result_schema ${plan}/result/properties/plan/properties/a/type`,
      `schema_limit ${plan}/result/properties/plan/properties/b/pattern`,
      `format_not_checked ${plan}/result/properties/plan/properties/c/format`,
    ])
  })

  test('with a keyword that the dialect does not know is result_schema at the keyword, with the nearest one', async () => {
    expect(
      schemaProblems(await planProperty('{ type: string, maxLenght: 3 }')),
    ).toMatchObject([
      {
        level: 'error',
        code: 'result_schema',
        path: `${plan}/result/properties/plan/maxLenght`,
        message:
          '"maxLenght" is not a keyword of the dialect 2020-12 of JSON Schema',
        hint: 'Did you mean "maxLength"?',
      },
    ])
  })

  test('whose root is no plain object is result_schema at type', async () => {
    const files = await changed(
      'project.yaml',
      '              type: object\n              required: [plan]\n              properties:\n                plan: { type: string }\n',
      '              type: array\n',
    )
    expect(schemaProblems(files)).toMatchObject([
      {
        level: 'error',
        code: 'result_schema',
        file: 'project.yaml',
        path: `${plan}/result/type`,
        line: 19,
        column: 15,
      },
    ])
  })

  test.each(['ok', 'exit_code'])(
    'of an action stage that declares %s is result_schema at that property',
    async (name) => {
      const files = await changed(
        'project.yaml',
        '            run: npm test\n',
        `            run: npm test\n            result: { type: object, properties: { ${name}: { type: boolean } } }\n`,
      )
      expect(schemaProblems(files)).toMatchObject([
        {
          level: 'error',
          code: 'result_schema',
          file: 'project.yaml',
          path: `${check}/result/properties/${name}`,
          message: expect.stringContaining(`"${name}"`),
        },
      ])
    },
  )

  test('of an agent stage may declare ok', async () => {
    expect(
      schemaProblems(
        await planProperty(
          '{ type: string }\n                ok: { type: boolean }',
        ),
      ),
    ).toEqual([])
  })
})

describe('a pattern of a declared schema', () => {
  test('that the engine does not take is result_schema with the message of the engine', async () => {
    expect(
      schemaProblems(
        await planProperty('{ type: string, maxLength: 10, pattern: "(?=a)" }'),
      ),
    ).toMatchObject([
      {
        level: 'error',
        code: 'result_schema',
        path: `${plan}/result/properties/plan/pattern`,
        message: expect.stringMatching(
          /^the pattern "\(\?=a\)" is not taken by the pattern engine: .*\(\?=/u,
        ),
      },
    ])
  })

  test('as a key of patternProperties that the engine does not take is result_schema at that key', async () => {
    expect(
      schemaProblems(
        await planProperty(
          '{ type: object, propertyNames: { maxLength: 10 }, patternProperties: { "(?<=a)b": { type: string } } }',
        ),
      ),
    ).toMatchObject([
      {
        code: 'result_schema',
        path: `${plan}/result/properties/plan/patternProperties/(?<=a)b`,
      },
    ])
  })

  test('^(a|aa)*$ next to maxLength 1000 is accepted', async () => {
    const files = await planProperty(
      '{ type: string, maxLength: 1000, pattern: "^(a|aa)*$" }',
    )
    expect(validateDefinition(files).ok).toBe(true)
    expect(schemaProblems(files)).toEqual([])
  })
})

describe('schema_limit', () => {
  const limit = (path: string, message: RegExp) => ({
    level: 'error',
    code: 'schema_limit',
    file: 'project.yaml',
    path: `${plan}/result/properties/plan${path}`,
    message: expect.stringMatching(message),
  })

  test('is a pattern without maxLength, at the pattern', async () => {
    expect(
      schemaProblems(await planProperty('{ type: string, pattern: "^a+$" }')),
    ).toMatchObject([limit('/pattern', /maxLength of at most 1,000/u)])
  })

  test('is a maxLength above 1,000 next to a pattern, at the maxLength', async () => {
    expect(
      schemaProblems(
        await planProperty(
          '{ type: string, maxLength: 1001, pattern: "^a+$" }',
        ),
      ),
    ).toMatchObject([limit('/maxLength', /maxLength of at most 1,000/u)])
  })

  test('is patternProperties without propertyNames that has a maxLength', async () => {
    expect(
      schemaProblems(
        await planProperty(
          '{ type: object, patternProperties: { "^a": { type: string } } }',
        ),
      ),
    ).toMatchObject([
      limit('/patternProperties', /propertyNames with a maxLength/u),
    ])
  })

  test('is uniqueItems without maxItems', async () => {
    expect(
      schemaProblems(await planProperty('{ type: array, uniqueItems: true }')),
    ).toMatchObject([limit('/uniqueItems', /maxItems/u)])
  })

  test.each([
    [
      'items',
      '{ type: array, items: { type: string, pattern: "a" } }',
      '/items',
    ],
    [
      'oneOf',
      '{ oneOf: [{ type: integer }, { type: string, pattern: "a" }] }',
      '/oneOf/1',
    ],
    ['anyOf', '{ anyOf: [{ type: string, pattern: "a" }] }', '/anyOf/0'],
    ['allOf', '{ allOf: [{ type: string, pattern: "a" }] }', '/allOf/0'],
  ])('is found inside %s', async (_, property, path) => {
    expect(schemaProblems(await planProperty(property))).toMatchObject([
      limit(`${path}/pattern`, /maxLength/u),
    ])
  })

  test('is not given where the limits are there', async () => {
    const files = await planProperty(
      '{ type: object, propertyNames: { maxLength: 20 }, patternProperties: { "^a": { type: array, uniqueItems: true, maxItems: 5 } } }',
    )
    expect(validateDefinition(files).ok).toBe(true)
    expect(schemaProblems(files)).toEqual([])
  })
})

describe('a format', () => {
  test('gets the warning format_not_checked at the keyword, which says to write a pattern', async () => {
    const validated = validateDefinition(
      await planProperty('{ type: string, format: email }'),
    )
    expect(validated.ok).toBe(true)
    expect(
      validated.problems.filter(({ code }) => ofSchemas.test(code)),
    ).toEqual([
      {
        level: 'warning',
        code: 'format_not_checked',
        file: 'project.yaml',
        path: `${plan}/result/properties/plan/format`,
        line: 22,
        column: 39,
        message: expect.stringContaining('write a pattern'),
      },
    ])
  })
})

describe('a schema in a file under schemas/', () => {
  test('that two stages name gives one problem, with that file and the path inside it', async () => {
    const files = await sharedReport(
      "type: object\nproperties:\n  pr_url: { type: string, pattern: '^https:' }\n",
    )
    expect(schemaProblems(files)).toEqual([
      {
        level: 'error',
        code: 'schema_limit',
        file: 'schemas/report.yaml',
        path: '/properties/pr_url/pattern',
        line: 3,
        column: 27,
        message: expect.stringContaining('maxLength'),
        hint: expect.any(String),
      },
    ])
  })

  test('that no stage names is checked as well', async () => {
    const files = {
      ...(await fixture('issue-to-pr')),
      'schemas/spare.yaml':
        'type: object\nproperties:\n  a: { type: strnig }\n',
    }
    expect(schemaProblems(files)).toMatchObject([
      {
        code: 'result_schema',
        file: 'schemas/spare.yaml',
        path: '/properties/a/type',
      },
    ])
  })

  test('whose root is no plain object is result_schema in that file', async () => {
    const files = {
      ...(await fixture('issue-to-pr')),
      'schemas/spare.yaml': 'type: string\n',
    }
    expect(schemaProblems(files)).toMatchObject([
      { code: 'result_schema', file: 'schemas/spare.yaml', path: '/type' },
    ])
  })

  test('that declares ok, named by an action stage, gets one problem in that file', async () => {
    const files = await sharedReport(
      'type: object\nproperties:\n  ok: { type: boolean }\n',
    )
    expect(schemaProblems(files)).toMatchObject([
      {
        code: 'result_schema',
        file: 'schemas/report.yaml',
        path: '/properties/ok',
      },
    ])
  })
})

describe('where each result came from', () => {
  test('is the place in project.yaml, or the file under schemas/', async () => {
    const { read } = parseDefinition(
      await sharedReport(
        'type: object\nproperties:\n  pr_url: { type: string }\n',
      ),
    )
    expect(read.resultFrom(`${plan}`)).toEqual({
      file: 'project.yaml',
      path: `${plan}/result`,
    })
    expect(read.resultFrom(implement)).toEqual({
      file: 'schemas/report.yaml',
      path: '/',
    })
    expect(
      read.resultFrom('/process/stages/planning/loop/stages/plan_approval'),
    ).toBeUndefined()
  })
})

describe('the declared result of a stage', () => {
  test('gives the shape that its schema declares, and the parts of which nothing is known', async () => {
    const files = await sharedReport(`type: object
required: [pr_url]
properties:
  pr_url: { type: string }
  count: { type: integer }
  draft: { type: boolean }
  files: { type: array, items: { type: object, properties: { path: { type: string } } } }
  notes: { type: object, additionalProperties: true }
  either: { oneOf: [{ type: string }, { type: integer }] }
  size: { type: number }
`)
    const results = declaredResults(parseDefinition(files).read)
    const result = results.ofStage(implement)
    expect(result).toEqual({
      status: 'known',
      file: 'schemas/report.yaml',
      path: '/',
      shape: {
        type: 'object',
        fields: new Map<string, unknown>([
          ['pr_url', { type: 'text' }],
          ['count', { type: 'integer' }],
          ['draft', { type: 'boolean' }],
          [
            'files',
            {
              type: 'list',
              items: {
                type: 'object',
                fields: new Map([['path', { type: 'text' }]]),
                optional: new Set(['path']),
              },
            },
          ],
          ['notes', { type: 'unknown' }],
          ['either', { type: 'unknown' }],
          // A number: all that is known of it is that it is one.
          ['size', { type: 'unknown', number: true }],
        ]),
        // The fields that `required` does not list.
        optional: new Set([
          'count',
          'draft',
          'files',
          'notes',
          'either',
          'size',
        ]),
      },
      unknownParts: [
        {
          file: 'schemas/report.yaml',
          path: '/properties/notes/additionalProperties',
          keyword: 'additionalProperties',
        },
        {
          file: 'schemas/report.yaml',
          path: '/properties/either/oneOf',
          keyword: 'oneOf',
        },
      ],
    })
    expect(results.ofStage(check)).toEqual(result)
  })

  test('of an agent stage without result is an object without fields', async () => {
    const files = await changed(
      'project.yaml',
      `            result:
              type: object
              required: [plan]
              properties:
                plan: { type: string }
`,
      '',
    )
    expect(declaredResults(parseDefinition(files).read).ofStage(plan)).toEqual({
      status: 'known',
      shape: { type: 'object', fields: new Map() },
      unknownParts: [],
    })
  })

  test('of an action stage without result, a gate and a loop is none', async () => {
    const results = declaredResults(
      parseDefinition(await fixture('issue-to-pr')).read,
    )
    for (const stage of [
      check,
      '/process/stages/planning/loop/stages/plan_approval',
      '/process/stages/merged',
      '/process/stages/build',
    ]) {
      expect(results.ofStage(stage)).toEqual({ status: 'none' })
    }
  })

  test('that does not compile is not known, because of result_schema at its place', async () => {
    const results = declaredResults(
      parseDefinition(await planProperty('{ type: strnig }')).read,
    )
    expect(results.ofStage(plan)).toEqual({
      status: 'unknown',
      because: {
        code: 'result_schema',
        file: 'project.yaml',
        path: `${plan}/result/properties/plan/type`,
      },
    })
  })

  test('that names a file that could not be read is not read, and is not known', async () => {
    const files = await sharedReport('type: object\nproperties: [\n')
    const { read, problems } = parseDefinition(files)
    expect(read.notRead('project.yaml', `${implement}/result`)).toBe(true)
    expect(problems.filter(({ file }) => file === 'project.yaml')).toEqual([])
    expect(declaredResults(read).ofStage(implement)).toEqual({
      status: 'unknown',
      because: { file: 'schemas/report.yaml', path: '/' },
    })
    expect(schemaProblems(files)).toEqual([])
  })

  test('that names a file whose schema does not compile is not known, because of the fault in that file', async () => {
    const files = await sharedReport(
      'type: object\nproperties:\n  a: { type: strnig }\n',
    )
    expect(
      declaredResults(parseDefinition(files).read).ofStage(implement),
    ).toEqual({
      status: 'unknown',
      because: {
        code: 'result_schema',
        file: 'schemas/report.yaml',
        path: '/properties/a/type',
      },
    })
  })

  test('with a YAML tag inside it is not read, and nothing in it is compiled', async () => {
    const files = await planProperty('{ type: string, pattern: !x "(?=a)" }')
    const { read } = parseDefinition(files)
    expect(read.notRead('project.yaml', `${plan}/result`)).toBe(true)
    expect(schemaProblems(files)).toEqual([])
  })
})
