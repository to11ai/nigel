import { describe, expect, test } from 'vitest'
import { validateDefinition } from '../../src/definition/validate.ts'
import { changed } from '../helpers/changed.ts'
import { fixture } from '../helpers/fixtures.ts'

// A field that an expression or a subject reads is required: a read of a
// field that its result may leave out is found when the definition is
// checked, and not when a task stops on it.

const code = 'field_not_required'

// Each problem of this check as its level, code, file and path.
function found(files: Record<string, string>) {
  return validateDefinition(files)
    .problems.filter((problem) => problem.code === code)
    .map(
      (problem) => `${problem.level} ${code} ${problem.file} ${problem.path}`,
    )
}

// The message and the hint of the one problem of this check.
function said(files: Record<string, string>) {
  const problems = validateDefinition(files).problems.filter(
    (problem) => problem.code === code,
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

// The result of `plan` in the example replaced by this schema, as JSON.
const planResult = (schema: unknown): readonly [string, string] => [
  '            result:\n              type: object\n              required: [plan]\n              properties:\n                plan: { type: string }\n',
  `            result: ${JSON.stringify(schema)}\n`,
]
// A result of `plan` with these properties, of which `required` are listed.
const withFields = (
  properties: Record<string, unknown>,
  required: ReadonlyArray<string> = [],
) => planResult({ type: 'object', required, properties })

const text = { type: 'string' }
const flag = { type: 'boolean' }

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

describe('a read of a field that its result does not require', () => {
  test('is an error at the key, with the field and the way out', async () => {
    const files = await changes(
      withFields({ plan: text, blocking: flag }, ['plan']),
      planKey(`passes: '!result.blocking'`),
    )
    expect(found(files)).toEqual([`error ${code} project.yaml ${plan}/passes`])
    expect(said(files)).toEqual({
      message:
        'the result of "plan" does not require the field "blocking", so it may not be there when this expression is read',
      hint: 'List "blocking" under "required" where the result of "plan" declares it. A field that may have no value is listed as well, and its type allows null, such as [boolean, "null"].',
    })
    expect(validateDefinition(files).ok).toBe(false)
  })

  test('is none when the field is listed under required', async () => {
    expect(
      found(
        await changes(
          withFields({ plan: text, blocking: flag }, ['plan', 'blocking']),
          planKey(`passes: '!result.blocking'`),
        ),
      ),
    ).toEqual([])
  })

  test('is none for a field that no expression reads', async () => {
    expect(
      found(
        await changes(
          withFields({ plan: text, note: text }, ['plan']),
          planKey(`passes: 'result.plan != ""'`),
        ),
      ),
    ).toEqual([])
  })

  test('is found in a later stage that reads it as task.results', async () => {
    const files = await changes(
      withFields({ plan: text, size: text }, ['plan']),
      checkKey(`when: 'task.results.plan.size == "big"'`),
    )
    expect(found(files)).toEqual([`error ${code} project.yaml ${check}/when`])
    expect(said(files).message).toBe(
      'the result of "plan" does not require the field "size", so it may not be there when this expression is read',
    )
  })

  test('is found in the document of an artifact', async () => {
    expect(
      found(
        await changes(
          withFields({ plan: text, summary: text }, ['plan']),
          planKey('artifacts: [{ document: result.summary, title: Summary }]'),
        ),
      ),
    ).toEqual([`error ${code} project.yaml ${plan}/artifacts/0/document`])
  })

  test('is found in a result that a file under schemas/ declares', async () => {
    const files = await changes(
      [
        '            result:\n              type: object\n              required: [plan]\n              properties:\n                plan: { type: string }\n',
        '            result: plan\n',
      ],
      planKey(`passes: '!result.blocking'`),
    )
    files['schemas/plan.yaml'] =
      'type: object\nrequired: [plan]\nproperties:\n  plan: { type: string }\n  blocking: { type: boolean }\n'
    expect(found(files)).toEqual([`error ${code} project.yaml ${plan}/passes`])
  })
})

describe('at every depth', () => {
  const details = (required: ReadonlyArray<string>) => ({
    type: 'object',
    required,
    properties: { kind: text },
  })

  test('a field of an object below the result is named by its way down', async () => {
    const files = await changes(
      withFields({ plan: text, details: details([]) }, ['plan', 'details']),
      planKey(`passes: 'result.details.kind == "fix"'`),
    )
    expect(said(files)).toEqual({
      message:
        'the result of "plan" does not require the field "details.kind", so it may not be there when this expression is read',
      hint: 'List "kind" under "required" where the result of "plan" declares it. A field that may have no value is listed as well, and its type allows null, such as [string, "null"].',
    })
  })

  test('one read names every field on its way that is not required, in one problem', async () => {
    const files = await changes(
      withFields({ plan: text, details: details([]) }, ['plan']),
      planKey(`passes: 'result.details.kind == "fix"'`),
    )
    expect(said(files)).toEqual({
      message:
        'the result of "plan" does not require the fields "details" and "details.kind", so they may not be there when this expression is read',
      hint: 'List each under "required" where the result of "plan" declares it. A field that may have no value is listed as well, and its type allows null, such as [object, "null"].',
    })
  })

  test('a field of the items of a list is named with the list', async () => {
    const files = await changes(
      withFields(
        {
          plan: text,
          steps: {
            type: 'array',
            maxItems: 20,
            items: { type: 'object', properties: { file: text } },
          },
        },
        ['plan', 'steps'],
      ),
      planKey(`passes: 'result.steps.exists(s, s.file == "a.ts")'`),
    )
    expect(said(files).message).toBe(
      'the result of "plan" does not require the field "steps[].file", so it may not be there when this expression is read',
    )
  })
})

describe('the hint for a field of which no type is known', () => {
  test('says that its type allows null, without an example', async () => {
    const files = await changes(
      withFields({ plan: text, more: { type: ['string', 'integer'] } }, [
        'plan',
      ]),
      planKey(`passes: 'result.more == "a"'`),
    )
    expect(said(files).hint).toBe(
      'List "more" under "required" where the result of "plan" declares it. A field that may have no value is listed as well, and its type allows null.',
    )
  })

  test('gives the example of a number in its own type', async () => {
    const files = await changes(
      withFields({ plan: text, ratio: { type: 'number' } }, ['plan']),
      planKey(`passes: 'result.ratio > 0.5'`),
    )
    expect(said(files).hint).toBe(
      'List "ratio" under "required" where the result of "plan" declares it. A field that may have no value is listed as well, and its type allows null, such as [number, "null"].',
    )
  })
})

describe('one problem for each expression and result', () => {
  test('names each field once, also one that is read twice', async () => {
    const files = await changes(
      withFields({ plan: text, blocking: flag, note: text }, ['plan']),
      planKey(
        `passes: '!result.blocking && result.note != "" && result.note != "none"'`,
      ),
    )
    expect(said(files).message).toBe(
      'the result of "plan" does not require the fields "blocking" and "note", so they may not be there when this expression is read',
    )
  })

  test('two expressions that read the field get a problem each', async () => {
    expect(
      found(
        await changes(
          withFields({ plan: text, blocking: flag }, ['plan']),
          planKey(
            `passes: '!result.blocking'\n            stops: 'result.blocking'`,
          ),
        ),
      ),
    ).toEqual([
      `error ${code} project.yaml ${plan}/passes`,
      `error ${code} project.yaml ${plan}/stops`,
    ])
  })
})

test.each([
  'size("")',
  '"".size()',
  'true ? size("") : 1',
  'result.?count.orValue(1)',
])('a non-null fallback %s cannot test presence', async (fallback) => {
  const fields = withFields({ plan: text, count: { type: 'integer' } }, [
    'plan',
  ])
  const files = await changes(
    fields,
    planKey(`passes: 'result.?count.orValue(${fallback}) != null'`),
  )
  const errors = validateDefinition(files).problems.filter(
    (p) => p.level === 'error',
  )
  expect(errors).toMatchObject([
    {
      code: 'type_mismatch',
      message: expect.stringContaining('can never be null'),
    },
  ])
})

test.each([
  ['dyn(null)', 0],
  ['true ? false : dyn(null)', 0],
  ['result.?blocking.orValue(dyn(null))', 0],
  ['[false][?1].orValue(dyn(null))', 0],
  ['result.?blocking.hasValue()', 1],
  ['result.?blocking.orValue(false)', 1],
  ['false', 1],
] as const)(
  'a null comparison accounts for the fallback %s',
  async (fallback, errors) => {
    const fields = withFields({ plan: text, blocking: flag }, ['plan'])
    const files = await changes(
      fields,
      planKey(`passes: 'result.?blocking.orValue(${fallback}) != null'`),
    )
    expect(
      validateDefinition(files)
        .problems.filter((p) => p.level === 'error')
        .map((p) => p.code),
    ).toEqual(errors ? ['type_mismatch'] : [])
  },
)

test.each(['[result][?0]', '{"k": result}[?"k"]', '{"k": result}.?k'])(
  'a selection from %s keeps the following field optional',
  async (selected) => {
    const fields = withFields({ plan: text, note: text }, ['plan'])
    const files = await changes(
      fields,
      planKey(`passes: '${selected}.note.orValue("") != ""'`),
    )
    expect(found(files)).toEqual([])
  },
)

test('an optional step guards that field and later fields, not an earlier field', async () => {
  const fields = withFields(
    { plan: text, details: { type: 'object', properties: { note: text } } },
    ['plan'],
  )
  const read = (path: string) =>
    changes(fields, planKey(`passes: 'result${path}.orValue("") != ""'`))
  expect(found(await read('.?details.note'))).toEqual([])
  expect(found(await read('.details[?"note"]'))).toHaveLength(1)
})

describe('has() of the field is its guard', () => {
  const optional = withFields({ plan: text, blocking: flag, note: text }, [
    'plan',
  ])

  test('anywhere in the same expression', async () => {
    expect(
      found(
        await changes(
          optional,
          planKey(`passes: 'has(result.blocking) && !result.blocking'`),
        ),
      ),
    ).toEqual([])
  })

  test('has() alone reads no field that needs a guard', async () => {
    expect(
      found(await changes(optional, planKey(`passes: 'has(result.note)'`))),
    ).toEqual([])
  })

  test('has() of another field is no guard', async () => {
    expect(
      found(
        await changes(
          optional,
          planKey(`passes: 'has(result.note) && !result.blocking'`),
        ),
      ),
    ).toEqual([`error ${code} project.yaml ${plan}/passes`])
  })

  test('has() in another expression is no guard', async () => {
    expect(
      found(
        await changes(
          optional,
          planKey(
            `stops: 'has(result.blocking)'\n            passes: '!result.blocking'`,
          ),
        ),
      ),
    ).toEqual([`error ${code} project.yaml ${plan}/passes`])
  })

  test('has() of a deeper field still reads the fields above it', async () => {
    const files = await changes(
      withFields(
        {
          plan: text,
          details: { type: 'object', properties: { kind: text } },
        },
        ['plan'],
      ),
      planKey(`passes: 'has(result.details.kind)'`),
    )
    expect(said(files).message).toBe(
      'the result of "plan" does not require the field "details", so it may not be there when this expression is read',
    )
  })

  test('a field of the items of a list is guarded inside the macro', async () => {
    expect(
      found(
        await changes(
          withFields(
            {
              plan: text,
              steps: {
                type: 'array',
                maxItems: 20,
                items: { type: 'object', properties: { file: text } },
              },
            },
            ['plan', 'steps'],
          ),
          planKey(
            `passes: 'result.steps.exists(s, has(s.file) && s.file == "a.ts")'`,
          ),
        ),
      ),
    ).toEqual([])
  })

  test('a guard through task.results guards the same field of the same stage', async () => {
    expect(
      found(
        await changes(
          withFields({ plan: text, size: text }, ['plan']),
          checkKey(
            `when: 'has(task.results.plan.size) && task.results.plan.size == "big"'`,
          ),
        ),
      ),
    ).toEqual([])
  })
})

describe('a guard names one item of a list', () => {
  const steps = (more: Record<string, unknown> = {}) =>
    withFields(
      {
        plan: text,
        steps: {
          type: 'array',
          maxItems: 20,
          items: { type: 'object', properties: { file: text } },
          ...more,
        },
      },
      ['plan', 'steps'],
    )

  test('has() of the item at one index guards the read at the same index', async () => {
    expect(
      found(
        await changes(
          steps(),
          planKey(
            `passes: 'has(result.steps[0].file) && result.steps[0].file != ""'`,
          ),
        ),
      ),
    ).toEqual([])
  })

  test('has() of the item at one index is no guard for another index', async () => {
    const files = await changes(
      steps(),
      planKey(
        `passes: 'has(result.steps[0].file) && result.steps[1].file != ""'`,
      ),
    )
    expect(found(files)).toEqual([`error ${code} project.yaml ${plan}/passes`])
    expect(said(files).message).toBe(
      'the result of "plan" does not require the field "steps[].file", so it may not be there when this expression is read',
    )
  })

  test('the field of two items is named once', async () => {
    expect(
      said(
        await changes(
          steps(),
          planKey(
            `passes: 'result.steps[0].file != "" && result.steps[1].file != "" && result.steps.exists(s, s.file == "a.ts")'`,
          ),
        ),
      ).message,
    ).toBe(
      'the result of "plan" does not require the field "steps[].file", so it may not be there when this expression is read',
    )
  })

  test('has() at an index that is not written as a number is no guard', async () => {
    expect(
      found(
        await changes(
          steps(),
          planKey(
            `passes: 'has(result.steps[task.visits.plan].file) && result.steps[task.visits.plan].file != ""'`,
          ),
        ),
      ),
    ).toEqual([`error ${code} project.yaml ${plan}/passes`])
  })

  test('has() at an index that is a fraction is no guard', async () => {
    expect(
      found(
        await changes(
          steps(),
          planKey(
            `passes: 'has(result.steps[0.5].file) && result.steps[0.5].file != ""'`,
          ),
        ),
      ),
    ).toEqual([`error ${code} project.yaml ${plan}/passes`])
  })

  test('has() inside one macro is no guard for a read inside another', async () => {
    expect(
      found(
        await changes(
          steps(),
          planKey(
            `passes: 'result.steps.exists(s, has(s.file)) && result.steps.exists(t, t.file == "a.ts")'`,
          ),
        ),
      ),
    ).toEqual([`error ${code} project.yaml ${plan}/passes`])
  })

  test('has() inside a macro guards a read in a macro inside it', async () => {
    expect(
      found(
        await changes(
          withFields(
            {
              plan: text,
              steps: {
                type: 'array',
                maxItems: 20,
                items: {
                  type: 'object',
                  required: ['files'],
                  properties: {
                    kind: text,
                    files: { type: 'array', maxItems: 20, items: text },
                  },
                },
              },
            },
            ['plan', 'steps'],
          ),
          planKey(
            `passes: 'result.steps.all(s, has(s.kind) && s.files.exists(f, f == s.kind))'`,
          ),
        ),
      ),
    ).toEqual([])
  })

  test('a list that declares prefixItems is not checked, and says so', async () => {
    const files = await changes(
      steps({
        prefixItems: [
          { type: 'object', required: ['file'], properties: { file: text } },
        ],
      }),
      planKey(`passes: 'result.steps[0].file != ""'`),
    )
    expect(found(files)).toEqual([])
    expect(
      validateDefinition(files)
        .problems.filter((problem) => problem.code === 'schema_part_unchecked')
        .map(({ level, path, message }) => `${level} ${path}: ${message}`),
    ).toEqual([
      `unchecked ${plan}/result/properties/steps/prefixItems: the names and the types below this part of the schema are not checked, because of the keyword "prefixItems"`,
    ])
  })
})

describe('what is always there, and what is not known', () => {
  test('a field that the engine sets needs no guard', async () => {
    expect(
      found(
        await changes(
          [
            '      passes: result.payload.merged\n',
            `      passes: 'result.payload.merged && task.results.check.ok && task.results.plan_approval.approved'\n`,
          ],
          checkKey(
            'result: { type: object, properties: { coverage: { type: integer } } }',
          ),
        ),
      ),
    ).toEqual([])
  })

  test('a declared field of an action that is not required is found beside the fields of the engine', async () => {
    const files = await changes(
      checkKey(
        `result: { type: object, properties: { coverage: { type: integer } } }\n            passes: 'result.ok && result.coverage > 80'`,
      ),
    )
    expect(found(files)).toEqual([`error ${code} project.yaml ${check}/passes`])
    expect(said(files).message).toBe(
      'the result of "check" does not require the field "coverage", so it may not be there when this expression is read',
    )
  })

  test('nothing is said below a part of which nothing is known', async () => {
    expect(
      found(
        await changes(
          withFields(
            {
              plan: text,
              more: { type: 'object', additionalProperties: true },
            },
            ['plan', 'more'],
          ),
          planKey(`passes: 'result.more.kind == "fix"'`),
        ),
      ),
    ).toEqual([])
  })
})

describe('a subject is a read', () => {
  const optional = withFields({ plan: text, summary: text }, ['plan'])

  test('a subject that names a field which is not required is an error at the subject', async () => {
    const files = await changes(optional, subject('task.results.plan.summary'))
    expect(found(files)).toEqual([
      `error ${code} project.yaml ${planApproval}/approval/subject`,
    ])
    expect(said(files)).toEqual({
      message:
        'the subject names the field "summary", which the result of "plan" does not require, so there may be nothing to approve',
      hint: 'List "summary" under "required" where the result of "plan" declares it. A field that may have no value is listed as well, and its type allows null, such as [string, "null"].',
    })
  })

  test('a subject that names a required field, or the whole result, is none', async () => {
    expect(
      found(await changes(optional, subject('task.results.plan.plan'))),
    ).toEqual([])
    expect(
      found(await changes(optional, subject('task.results.plan'))),
    ).toEqual([])
  })

  test('the when of the approval can hold the guard', async () => {
    expect(
      found(
        await changes(
          optional,
          subject('task.results.plan.summary'),
          approvalKey(`when: 'has(task.results.plan.summary)'`),
        ),
      ),
    ).toEqual([])
  })
})
