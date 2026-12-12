import { describe, expect, test } from 'vitest'
import { validateDefinition } from '../../src/definition/validate.ts'
import { changed } from '../helpers/changed.ts'
import { fixture } from '../helpers/fixtures.ts'

// A name that an expression or a subject reads, and nothing declares, is
// found when the definition is checked.

// The codes of the check of names, and the parts that it could not check.
const ofNames =
  /^(unknown_name|loop_result|unknown_subject|later_milestone|result_unchecked|schema_part_unchecked)$/u

function nameProblems(files: Record<string, string>) {
  return validateDefinition(files).problems.filter(({ code }) =>
    ofNames.test(code),
  )
}

// Each problem as its level, code, file and path.
function found(files: Record<string, string>) {
  return nameProblems(files).map(
    ({ level, code, file, path }) => `${level} ${code} ${file} ${path}`,
  )
}

// The example with more texts of project.yaml replaced, each `[from, to]`
// once.
async function changes(
  replacements: ReadonlyArray<readonly [string, string]>,
  more: Record<string, string | undefined> = {},
) {
  const [[from, to] = ['', ''], ...rest] = replacements
  const files = await changed('project.yaml', from, to, more)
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
const implement = `${stages}/build/loop/stages/implement`
const check = `${stages}/build/loop/stages/check`
const merged = `${stages}/merged`

// The example with a `when` on `check`, the last stage of `build`.
const checkWhen = (when: string) =>
  changed(
    'project.yaml',
    '            needs: implement\n',
    `            needs: implement\n            when: '${when}'\n`,
  )

// The example with a `passes` on `check`.
const checkPasses = (passes: string) =>
  changed(
    'project.yaml',
    '            needs: implement\n',
    `            needs: implement\n            passes: '${passes}'\n`,
  )

// The example with a `passes` on the approval `plan_approval`.
const approvalPasses = (passes: string) =>
  changed(
    'project.yaml',
    '            approval: { who: approver, timeout: 72h }\n',
    `            approval: { who: approver, timeout: 72h }\n            passes: '${passes}'\n`,
  )

describe('the example issue-to-pr', () => {
  test('gets none of these problems', async () => {
    expect(nameProblems(await fixture('issue-to-pr'))).toEqual([])
  })
})

describe('what each key reads', () => {
  test('a when that reads result is unknown_name at the when, with the name', async () => {
    const problems = nameProblems(await checkWhen('result.ok'))
    expect(problems).toEqual([
      {
        level: 'error',
        code: 'unknown_name',
        file: 'project.yaml',
        path: `${check}/when`,
        line: 43,
        column: 13,
        message: expect.stringContaining('"result"'),
        hint: expect.stringContaining('task.results'),
      },
    ])
  })

  test('a value of with that reads result is unknown_name at the value', async () => {
    expect(
      found(
        await changed(
          'project.yaml',
          '              - url: result.pr_url\n',
          '              - url: result.pr_url\n            with: { URL: result.pr_url }\n',
        ),
      ),
    ).toEqual([`error unknown_name project.yaml ${implement}/with/URL`])
  })

  test.each([
    ['passes', 'passes: result.ok'],
    ['stops', 'stops: result.exit_code == 3'],
  ])('%s reads result', async (_, line) => {
    expect(
      found(
        await changed(
          'project.yaml',
          '            needs: implement\n',
          `            needs: implement\n            ${line}\n`,
        ),
      ),
    ).toEqual([])
  })

  test.each([
    ['url', '- url: result.pr_url'],
    ['document', '- { document: result.pr_url, title: Link }'],
  ])('%s of an artifact reads result', async (_, line) => {
    expect(
      found(
        await changed(
          'project.yaml',
          '              - url: result.pr_url\n',
          `              ${line}\n`,
        ),
      ),
    ).toEqual([])
  })
})

describe('task', () => {
  test('holds labels, visits of every stage at every depth and the results of every stage but a loop', async () => {
    expect(
      found(
        await checkWhen(
          'size(task.labels) > 0 && task.visits.planning + task.visits.plan + task.visits.plan_approval + task.visits.build + task.visits.merged > 0 && task.results.plan_approval.approved && has(task.results.merged.payload) && task.results.implement.pr_url != ""',
        ),
      ),
    ).toEqual([])
  })

  test('task.inputs is later_milestone, which names 0.3', async () => {
    expect(nameProblems(await checkWhen('task.inputs.issue == 1'))).toEqual([
      expect.objectContaining({
        level: 'error',
        code: 'later_milestone',
        path: `${check}/when`,
        message: expect.stringContaining('0.3'),
      }),
    ])
  })

  test.each([
    ['task.id', 'task.id == "x"', '"task.id"'],
    ['task.title', 'task.title == "x"', '"task.title"'],
    ['a variable gates', 'gates.plan_approval.approved', '"gates"'],
  ])('%s is unknown_name', async (_, when, name) => {
    expect(nameProblems(await checkWhen(when))).toEqual([
      expect.objectContaining({
        level: 'error',
        code: 'unknown_name',
        path: `${check}/when`,
        message: expect.stringContaining(name),
      }),
    ])
  })

  test('a visit of a stage that does not exist is unknown_name, with the nearest stage', async () => {
    expect(nameProblems(await checkWhen('task.visits.plann > 1'))).toEqual([
      expect.objectContaining({
        code: 'unknown_name',
        message: expect.stringContaining('plann'),
        hint: 'Did you mean "plan"?',
      }),
    ])
  })
})

describe('the result of each kind of stage', () => {
  test('of an action stage without result has ok and exit_code', async () => {
    expect(
      found(await checkPasses('result.ok && result.exit_code == 0')),
    ).toEqual([])
    expect(found(await checkPasses('result.output == ""'))).toEqual([
      `error unknown_name project.yaml ${check}/passes`,
    ])
  })

  test('of an approval has approved and rejected', async () => {
    expect(
      found(await approvalPasses('result.approved && !result.rejected')),
    ).toEqual([])
    expect(found(await approvalPasses('result.decision'))).toEqual([
      `error unknown_name project.yaml ${planApproval}/passes`,
    ])
  })

  test('of a signal gate has payload, below which every name is accepted', async () => {
    const files = await changed(
      'project.yaml',
      '      passes: result.payload.merged\n',
      '      passes: result.payload.anything.deeper && task.results.merged.payload.x\n',
    )
    expect(found(files)).toEqual([])
    expect(
      found(
        await changed(
          'project.yaml',
          '      passes: result.payload.merged\n',
          '      passes: result.payloda.merged\n',
        ),
      ),
    ).toEqual([`error unknown_name project.yaml ${merged}/passes`])
  })

  test('of an agent stage without result has no field', async () => {
    const files = await changes([
      [
        `            result:
              type: object
              required: [plan]
              properties:
                plan: { type: string }
`,
        '',
      ],
      [
        '            needs: implement\n',
        '            needs: implement\n            when: \'task.results.plan.plan != ""\'\n',
      ],
    ])
    expect(found(files)).toEqual([
      `error unknown_name project.yaml ${check}/when`,
    ])
  })
})

describe('unknown_name', () => {
  test('a typo in a stage holds the name, and the hint names the nearest stage', async () => {
    expect(
      nameProblems(await checkWhen('task.results.pln.plan == ""')),
    ).toEqual([
      {
        level: 'error',
        code: 'unknown_name',
        file: 'project.yaml',
        path: `${check}/when`,
        line: 43,
        column: 13,
        message: expect.stringContaining('task.results.pln'),
        hint: 'Did you mean "plan"?',
      },
    ])
  })

  test('a typo in a field holds the name, and the hint names the nearest field', async () => {
    expect(
      nameProblems(await checkWhen('task.results.plan.plann == ""')),
    ).toEqual([
      expect.objectContaining({
        code: 'unknown_name',
        path: `${check}/when`,
        message: expect.stringContaining('"plann"'),
        hint: 'Did you mean "plan"?',
      }),
    ])
  })

  test('result.riskey in passes is unknown_name', async () => {
    expect(
      nameProblems(
        await changed(
          'project.yaml',
          '              - url: result.pr_url\n',
          '              - url: result.pr_url\n            passes: result.riskey < 3\n',
        ),
      ),
    ).toEqual([
      expect.objectContaining({
        code: 'unknown_name',
        path: `${implement}/passes`,
        message: expect.stringContaining('"riskey"'),
      }),
    ])
  })

  describe('a field of an item of a list', () => {
    const items =
      '                items: { type: array, items: { type: object, properties: { name: { type: string } } } }\n'

    test.each([
      ['inside exists', 'task.results.plan.items.exists(i, i.nme == "a")'],
      ['by its index', 'task.results.plan.items[0].nme == "a"'],
      ['inside has() inside all', 'task.results.plan.items.all(i, has(i.nme))'],
      [
        'inside map, with a variable that hides task',
        'task.results.plan.items.map(task, task.nme).size() > 0',
      ],
    ])('%s is unknown_name', async (_, when) => {
      const files = await changes([
        [
          '                plan: { type: string }\n',
          `                plan: { type: string }\n${items}`,
        ],
        [
          '            needs: implement\n',
          `            needs: implement\n            when: '${when}'\n`,
        ],
      ])
      expect(nameProblems(files)).toEqual([
        expect.objectContaining({
          code: 'unknown_name',
          path: `${check}/when`,
          message: expect.stringContaining('"nme"'),
          hint: 'Did you mean "name"?',
        }),
      ])
    })

    test('that is declared passes', async () => {
      const files = await changes([
        [
          '                plan: { type: string }\n',
          `                plan: { type: string }\n${items}`,
        ],
        [
          '            needs: implement\n',
          `            needs: implement\n            when: 'task.results.plan.items.exists(i, i.name == "a")'\n`,
        ],
      ])
      expect(found(files)).toEqual([])
    })
  })

  test.each([
    ['a stage', 'has(task.results.pln)', 'pln'],
    ['a field', 'has(task.results.plan.paln)', 'paln'],
  ])('a typo in %s inside has() is unknown_name', async (_, when, name) => {
    expect(nameProblems(await checkWhen(when))).toEqual([
      expect.objectContaining({
        code: 'unknown_name',
        path: `${check}/when`,
        message: expect.stringContaining(name),
      }),
    ])
  })
})

describe('loop_result', () => {
  test('an optional read of a loop is still an error', async () => {
    expect(found(await checkWhen('task.results.?build.hasValue()'))).toEqual([
      `error loop_result project.yaml ${check}/when`,
    ])
  })

  test('a read of task.results.<loop> is an error, and the hint names the stages inside it', async () => {
    expect(nameProblems(await checkWhen('task.results.build.ok'))).toEqual([
      {
        level: 'error',
        code: 'loop_result',
        file: 'project.yaml',
        path: `${check}/when`,
        line: 43,
        column: 13,
        message: expect.stringContaining('"build"'),
        hint: expect.stringMatching(/"implement".*"check"/u),
      },
    ])
  })

  test('a subject that names a loop is an error at the subject', async () => {
    expect(
      found(
        await changed(
          'project.yaml',
          'approval: { who: approver, timeout: 72h }',
          'approval: { who: approver, timeout: 72h, subject: task.results.planning }',
        ),
      ),
    ).toEqual([
      `error loop_result project.yaml ${planApproval}/approval/subject`,
    ])
  })
})

describe('unknown_subject', () => {
  const subject = (text: string) =>
    changed(
      'project.yaml',
      'approval: { who: approver, timeout: 72h }',
      `approval: { who: approver, timeout: 72h, subject: ${text} }`,
    )

  test.each([
    ['a stage', 'task.results.pln', '"pln"'],
    ['a field', 'task.results.plan.plann', '"plann"'],
  ])(
    'naming %s that does not exist is an error with the name',
    async (_, text, name) => {
      expect(nameProblems(await subject(text))).toEqual([
        expect.objectContaining({
          level: 'error',
          code: 'unknown_subject',
          path: `${planApproval}/approval/subject`,
          message: expect.stringContaining(name),
          hint: 'Did you mean "plan"?',
        }),
      ])
    },
  )

  test.each([
    ['a result', 'task.results.plan'],
    ['a field', 'task.results.plan.plan'],
  ])('naming %s that exists passes', async (_, text) => {
    expect(found(await subject(text))).toEqual([])
  })
})

describe('a part of a schema of which nothing is known', () => {
  test.each([
    [
      'additionalProperties',
      '                notes: { type: object, additionalProperties: true }\n',
      '/additionalProperties',
    ],
    [
      'oneOf',
      '                notes: { oneOf: [{ type: string }, { type: integer }] }\n',
      '/oneOf',
    ],
    ['properties', '                notes: { type: object }\n', '/properties'],
    ['type', '                notes: { description: Anything }\n', '/type'],
    ['items', '                notes: { type: array }\n', '/items'],
  ])(
    'under %s accepts every name below it, and is reported once',
    async (keyword, property, at) => {
      const files = await changes([
        [
          '                plan: { type: string }\n',
          `                plan: { type: string }\n${property}`,
        ],
        [
          '            needs: implement\n',
          "            needs: implement\n            when: 'task.results.plan.notes.a.b == 1 || task.results.plan.notes.c == 2'\n",
        ],
      ])
      expect(nameProblems(files)).toEqual([
        expect.objectContaining({
          level: 'unchecked',
          code: 'schema_part_unchecked',
          file: 'project.yaml',
          path: `${plan}/result/properties/notes${at}`,
          message: expect.stringContaining(`"${keyword}"`),
        }),
      ])
    },
  )
})

describe('a result that is not known', () => {
  test('that does not compile gets result_unchecked once and no unknown_name', async () => {
    const files = await changes([
      [
        '                plan: { type: string }\n',
        '                plan: { type: strnig }\n',
      ],
      [
        '            needs: implement\n',
        '            needs: implement\n            when: \'task.results.plan.paln == "" || task.results.plan.x == ""\'\n            passes: \'task.results.plan.y == ""\'\n',
      ],
    ])
    expect(nameProblems(files)).toEqual([
      {
        level: 'unchecked',
        code: 'result_unchecked',
        file: 'project.yaml',
        path: plan,
        line: 15,
        column: 11,
        message: expect.stringMatching(/result_schema.*run again/u),
      },
    ])
  })

  test('that names a file that could not be read gets result_unchecked', async () => {
    const files = await changes(
      [
        [
          `            result:
              type: object
              required: [plan]
              properties:
                plan: { type: string }
`,
          '            result: report\n',
        ],
        [
          '            needs: implement\n',
          '            needs: implement\n            when: \'task.results.plan.paln == ""\'\n',
        ],
      ],
      { 'schemas/report.yaml': 'type: [object\n' },
    )
    expect(found(files)).toEqual([
      `unchecked result_unchecked project.yaml ${plan}`,
    ])
  })

  test('of a stage whose kind is not known gets result_unchecked', async () => {
    const files = await changes([
      [
        '            agent: planner\n',
        '            agent: planner\n            run: npm test\n',
      ],
      [
        '            needs: implement\n',
        '            needs: implement\n            when: \'task.results.plan.paln == ""\'\n',
      ],
    ])
    expect(found(files)).toEqual([
      `unchecked result_unchecked project.yaml ${plan}`,
    ])
  })
})

describe('an expression that does not parse', () => {
  test('gets expression and no second problem', async () => {
    const validated = validateDefinition(
      await checkWhen('task.results.pln.plan &&'),
    )
    expect(
      validated.problems
        .filter(({ path }) => path === `${check}/when`)
        .map(({ code }) => code),
    ).toEqual(['expression'])
  })
})

describe('the fixture broken', () => {
  test('reports its four faults in one run, and that the order of build was not checked', async () => {
    const example = validateDefinition(await fixture('issue-to-pr'))
    const known = new Set(
      example.problems.map(({ code, path }) => `${code} ${path}`),
    )
    const validated = validateDefinition(await fixture('broken'))
    expect(validated.ok).toBe(false)
    expect(validated.definition).toBeUndefined()
    const problems = validated.problems
      .filter(({ code, path }) => !known.has(`${code} ${path}`))
      .map(({ level, code, file, path, line, column }) => ({
        level,
        code,
        file,
        path,
        line,
        column,
      }))
    expect(problems).toEqual([
      {
        level: 'error',
        code: 'unknown_key',
        file: 'project.yaml',
        path: '/colour',
        line: 4,
        column: 1,
      },
      {
        level: 'error',
        code: 'unknown_stage',
        file: 'project.yaml',
        path: `${check}/needs`,
        line: 44,
        column: 13,
      },
      {
        level: 'unchecked',
        code: 'shape_unchecked',
        file: 'project.yaml',
        path: `${stages}/build/loop/stages`,
        line: 32,
        column: 9,
      },
      {
        level: 'error',
        code: 'expression',
        file: 'project.yaml',
        path: `${merged}/passes`,
        line: 52,
        column: 7,
      },
      {
        level: 'error',
        code: 'unknown_name',
        file: 'project.yaml',
        path: `${stages}/build/when`,
        line: 30,
        column: 7,
      },
    ])
  })
})
