import { describe, expect, test } from 'vitest'
import { validateDefinition } from '../../src/definition/validate.ts'
import { changed } from '../helpers/changed.ts'
import { fixture } from '../helpers/fixtures.ts'

// A read of a result fits the graph: an expression or a subject that reads
// the result of a stage which may not have run is found when the
// definition is checked.

const ofReads = /^(result_not_needed|skippable_result|subject_not_needed)$/u

// Each problem of this check as its level, code, file and path.
function found(files: Record<string, string>) {
  return validateDefinition(files)
    .problems.filter(({ code }) => ofReads.test(code))
    .map(({ level, code, file, path }) => `${level} ${code} ${file} ${path}`)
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
const merged = `${stages}/merged`

// A key added to a stage of the example, after a line of that stage.
const planKey = (key: string): readonly [string, string] => [
  '            agent: planner\n',
  `            agent: planner\n            ${key}\n`,
]
const implementKey = (key: string): readonly [string, string] => [
  '            agent: builder\n',
  `            agent: builder\n            ${key}\n`,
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
const buildWhen: readonly [string, string] = [
  '      needs: planning\n',
  `      needs: planning\n      when: '"big" in task.labels'\n`,
]
const mergedPasses = (passes: string): readonly [string, string] => [
  '      passes: result.payload.merged\n',
  `      passes: '${passes}'\n`,
]

describe('the example issue-to-pr', () => {
  test('gets none of these problems', async () => {
    expect(found(await fixture('issue-to-pr'))).toEqual([])
  })
})

describe('producer selections', () => {
  test.each([
    ['plan', '', 13],
    ['[plan, 42]', '/1', 27],
  ] as const)(
    'locates a malformed selection: %s',
    async (value, suffix, column) => {
      const files = await changes(implementKey(`reads: ${value}`))
      const { problems } = validateDefinition(files)
      expect(problems.filter((p) => p.level === 'error')).toMatchObject([
        {
          file: 'project.yaml',
          path: `${stages}/build/loop/stages/implement/reads${suffix}`,
          column,
        },
      ])
    },
  )

  test.each([
    'reads: [plan]\n            reads: []',
    'reads: *missing',
    'reads: [*missing]',
  ])(
    'does not infer a selection from discarded YAML: %s',
    async (declaration) => {
      const files = await changes(
        implementKey(
          `${declaration}\n            with: { TEXT: task.results.plan.plan }`,
        ),
      )
      const { problems } = validateDefinition(files)
      expect(problems.some(({ code }) => code.startsWith('yaml_'))).toBe(true)
      expect(
        problems.filter(
          ({ code }) => code === 'invalid_reads' || code === 'undeclared_read',
        ),
      ).toEqual([])
    },
  )

  test('a read of all results requires every producer, including gates but excluding loops', async () => {
    const files = await changes(
      implementKey(
        'reads: [plan, plan_approval, implement, check, merged]\n            with: { COUNT: string(task.results.size()) }',
      ),
    )
    expect(validateDefinition(files).ok).toBe(true)
  })

  test.each([
    'task.results.plan.plan',
    'task["results"]["plan"].plan',
    'task.results.?plan.?plan.orValue("")',
    'string(has(task.results.plan))',
    'cel.bind(r, task.results.plan, r.plan)',
    'task.results[task.labels[0]].plan',
    'dyn(task).results.plan.plan',
    'string(task.results.plan.size())',
    'string(task.results.size())',
    'string(task.results.exists(k, k == "plan"))',
  ])(
    'checks %s in with, even when the stage needs the producer indirectly',
    async (expression) => {
      const variable = `with:\n              TEXT: '${expression}'`
      for (const selection of ['', 'reads: []', 'reads: [plan_approval]']) {
        const files = await changes(
          implementKey(`${selection}\n            ${variable}`),
        )
        const { problems } = validateDefinition(files)
        const denied = problems.filter(({ code }) => code === 'undeclared_read')
        expect(denied).toHaveLength(selection ? 1 : 0)
        if (selection)
          expect(denied[0]).toMatchObject({
            level: 'error',
            file: 'project.yaml',
            path: `${stages}/build/loop/stages/implement/with/TEXT`,
            column: 15,
          })
      }
    },
  )

  test('selecting a producer does not make a skipped result available', async () => {
    const files = await changes(
      planKey(`when: '"draft" in task.labels'`),
      implementKey(
        'reads: [plan]\n            with: { TEXT: task.results.plan.plan }',
      ),
    )
    expect(found(files)).toContain(
      `error skippable_result project.yaml ${stages}/build/loop/stages/implement/with/TEXT`,
    )
  })

  test('only agents select producers, and only stages with results produce them', async () => {
    const files = await changes(
      implementKey(
        'reads: [plan, plan_approval, merged, check, absent, planning]',
      ),
      checkKey('reads: []'),
      approvalKey('reads: []'),
      ['    merged:\n', '    merged:\n      reads: []\n'],
      ['    planning:\n', '    planning:\n      reads: []\n'],
    )
    const { problems, definition } = validateDefinition(files)
    expect(definition).toBeUndefined()
    const faults = problems.filter(({ code }) => code === 'invalid_reads')
    expect(faults.map(({ path }) => path)).toEqual([
      `${stages}/planning/reads`,
      `${planApproval}/reads`,
      `${check}/reads`,
      `${merged}/reads`,
      `${stages}/build/loop/stages/implement/reads/4`,
      `${stages}/build/loop/stages/implement/reads/5`,
    ])
    const lines = files['project.yaml']?.split('\n') ?? []
    expect(
      faults.map(({ line, column }) =>
        lines[(line ?? 0) - 1]?.slice((column ?? 0) - 1),
      ),
    ).toEqual([
      'reads: []',
      'reads: []',
      'reads: []',
      'reads: []',
      'absent, planning]',
      'planning]',
    ])
  })
})

describe('result_not_needed', () => {
  test('a read of a stage that its stage does not need is a warning at the key', async () => {
    const files = await changes(
      planKey(`passes: 'task.results.implement.pr_url == ""'`),
    )
    expect(found(files)).toEqual([
      `warning result_not_needed project.yaml ${plan}/passes`,
    ])
    const [problem] = validateDefinition(files).problems.filter(
      ({ code }) => code === 'result_not_needed',
    )
    expect(problem).toMatchObject({
      line: 17,
      column: 13,
      message:
        '"plan" does not need "implement", so the result of "implement" may not be there when this expression is read',
      hint: 'Guard the read with has(task.results.implement) or task.results.?implement, or let "plan" follow from "implement".',
    })
  })

  test('an expression that holds has() of the stage gets none', async () => {
    expect(
      found(
        await changes(
          planKey(
            `passes: 'has(task.results.implement) && task.results.implement.pr_url == ""'`,
          ),
        ),
      ),
    ).toEqual([])
  })

  test('has() of a field of the stage is no guard', async () => {
    expect(
      found(
        await changes(planKey(`passes: 'has(task.results.implement.pr_url)'`)),
      ),
    ).toEqual([`warning result_not_needed project.yaml ${plan}/passes`])
  })

  test('a stage needs what it follows from, directly or through other stages', async () => {
    expect(
      found(
        await changes(
          checkKey(`passes: 'task.results.implement.pr_url != ""'`),
        ),
      ),
    ).toEqual([])
  })

  test('a stage needs what a loop around it follows from', async () => {
    expect(
      found(await changes(checkKey(`passes: 'task.results.plan.plan != ""'`))),
    ).toEqual([])
  })

  test('a stage needs every stage inside a loop that it follows from, at any depth', async () => {
    const files = await changes(
      [
        '          check:\n            needs: implement\n            run: npm test\n            environment: docker-node\n',
        '          check:\n            needs: implement\n            loop:\n              stages:\n                lint:\n                  run: npm test\n                  environment: docker-node\n',
      ],
      mergedPasses('result.payload.merged && task.results.lint.ok'),
    )
    expect(found(files)).toEqual([])
  })

  test('a stage of a loop that reads a later stage of the loop gets it without a guard and none with one', async () => {
    expect(
      found(
        await changes(
          planKey(`passes: '!task.results.plan_approval.approved'`),
        ),
      ),
    ).toEqual([`warning result_not_needed project.yaml ${plan}/passes`])
    expect(
      found(
        await changes(
          planKey(
            `passes: '!has(task.results.plan_approval) || task.results.plan_approval.rejected'`,
          ),
        ),
      ),
    ).toEqual([])
  })

  test('is left out where the order of a level is not checked', async () => {
    const files = await changes(
      planKey(`passes: 'task.results.implement.pr_url == ""'`),
      ['      needs: build\n', '      needs: buld\n'],
    )
    expect(
      validateDefinition(files).problems.map(({ code }) => code),
    ).toContain('shape_unchecked')
    expect(found(files)).toEqual([])
  })
})

describe('skippable_result', () => {
  const implementWhen = implementKey(`when: '"code" in task.labels'`)

  test.each(['.?implement', '[?"implement"]'])(
    'guards only the read of the stage at %s',
    async (step) => {
      const read = `task.results${step}.pr_url.orValue("") != ""`
      const files = await changes(implementWhen, planKey(`passes: '${read}'`))
      expect(found(files)).toEqual([])
      expect(
        found(
          await changes(
            implementWhen,
            planKey(
              `passes: '${read} && task.results.implement.?pr_url.hasValue()'`,
            ),
          ),
        ),
      ).toHaveLength(2)
    },
  )

  test('a read without has() of a stage that has a when is an error at the key', async () => {
    const files = await changes(
      implementWhen,
      checkKey(`passes: 'task.results.implement.pr_url != ""'`),
    )
    expect(found(files)).toEqual([
      `error skippable_result project.yaml ${check}/passes`,
    ])
    const [problem] = validateDefinition(files).problems.filter(
      ({ code }) => code === 'skippable_result',
    )
    expect(problem).toMatchObject({
      message:
        '"implement" can be skipped by its "when", so its result may not be there when this expression is read',
      hint: 'Guard the read with has(task.results.implement) or task.results.?implement.',
    })
  })

  test('a read with has() of the stage is none', async () => {
    expect(
      found(
        await changes(
          implementWhen,
          checkKey(
            `passes: '!has(task.results.implement) || task.results.implement.pr_url != ""'`,
          ),
        ),
      ),
    ).toEqual([])
  })

  test('a read of a stage inside a loop that has a when, from outside the loop, is an error', async () => {
    const files = await changes(
      buildWhen,
      mergedPasses('result.payload.merged && task.results.check.ok'),
    )
    expect(found(files)).toEqual([
      `error skippable_result project.yaml ${merged}/passes`,
    ])
    expect(
      validateDefinition(files).problems.find(
        ({ code }) => code === 'skippable_result',
      )?.message,
    ).toBe(
      '"check" can be skipped by the "when" of the loop "build", so its result may not be there when this expression is read',
    )
  })

  test('a read from inside the same loop is none', async () => {
    expect(
      found(
        await changes(
          buildWhen,
          checkKey(`passes: 'task.results.implement.pr_url != ""'`),
        ),
      ),
    ).toEqual([])
  })

  test('is still found where the order of a level is not checked', async () => {
    const files = await changes(
      implementWhen,
      checkKey(`passes: 'task.results.implement.pr_url != ""'`),
      [
        '          check:\n            needs: implement\n',
        '          check:\n            needs: implemnt\n',
      ],
    )
    expect(found(files)).toEqual([
      `error skippable_result project.yaml ${check}/passes`,
    ])
  })
})

describe('a subject is a read', () => {
  test('a subject that names a stage which the approval does not need is subject_not_needed', async () => {
    const files = await changes(subject('task.results.implement.pr_url'))
    expect(found(files)).toEqual([
      `error subject_not_needed project.yaml ${planApproval}/approval/subject`,
    ])
    expect(
      validateDefinition(files).problems.find(
        ({ code }) => code === 'subject_not_needed',
      ),
    ).toMatchObject({
      message:
        'the subject names the result of "implement", and "plan_approval" does not need "implement"',
      hint: 'Name the result of a stage that "plan_approval" needs, or let it follow from "implement".',
    })
  })

  test('a subject that names a stage which the approval needs is none', async () => {
    expect(found(await changes(subject('task.results.plan.plan')))).toEqual([])
  })

  test('a subject whose stage can be skipped is skippable_result at the subject', async () => {
    const files = await changes(
      planKey(`when: '"plan" in task.labels'`),
      subject('task.results.plan'),
    )
    expect(found(files)).toEqual([
      `error skippable_result project.yaml ${planApproval}/approval/subject`,
    ])
    expect(
      validateDefinition(files).problems.find(
        ({ code }) => code === 'skippable_result',
      ),
    ).toMatchObject({
      message:
        'the subject of "plan_approval" is the result of "plan", which can be skipped by its "when"',
      hint: 'Give "plan_approval" a when that holds has(task.results.plan).',
    })
  })

  test('none when the own when of the approval holds has() of the stage', async () => {
    expect(
      found(
        await changes(
          planKey(`when: '"plan" in task.labels'`),
          subject('task.results.plan'),
          approvalKey(`when: 'has(task.results.plan)'`),
        ),
      ),
    ).toEqual([])
  })

  test('an approval without subject and the one stage it needs: skippable_result at the need', async () => {
    expect(
      found(await changes(planKey(`when: '"plan" in task.labels'`))),
    ).toEqual([`error skippable_result project.yaml ${planApproval}/needs`])
    expect(
      found(
        await changes(
          planKey(`when: '"plan" in task.labels'`),
          approvalKey(`when: 'has(task.results.plan)'`),
        ),
      ),
    ).toEqual([])
  })

  test('subject_not_needed is left out where the order of a level is not checked', async () => {
    expect(
      found(
        await changes(subject('task.results.implement.pr_url'), [
          '      needs: build\n',
          '      needs: buld\n',
        ]),
      ),
    ).toEqual([])
  })
})
