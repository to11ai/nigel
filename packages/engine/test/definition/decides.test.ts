import { describe, expect, test } from 'vitest'
import { validateDefinition } from '../../src/definition/validate.ts'
import { changed } from '../helpers/changed.ts'
import { fixture } from '../helpers/fixtures.ts'

// Two warnings name an approval at which a person decides less than the
// definition seems to say.

// The two warnings. Every definition here is valid, so a test that finds
// no warning does not find none because of an error.
function decides(files: Record<string, string>) {
  const { problems } = validateDefinition(files)
  expect(problems.filter(({ level }) => level === 'error')).toEqual([])
  return problems.filter(({ code }) =>
    /^(own_report|unseen_field)$/u.test(code),
  )
}

// Each problem as its level, code, file and path.
function found(files: Record<string, string>) {
  return decides(files).map(
    ({ level, code, file, path }) => `${level} ${code} ${file} ${path}`,
  )
}

// The example with more texts of project.yaml replaced, each `[from, to]`
// once.
async function changes(...replacements: ReadonlyArray<[string, string]>) {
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
const planApproval = `${stages}/planning/loop/stages/plan_approval`
const build = `${stages}/build/loop/stages`

// A `when` on the approval `plan_approval`, which needs the agent stage
// `plan`.
const approvalWhen = (when: string): [string, string] => [
  '            needs: plan\n',
  `            needs: plan\n            when: '${when}'\n`,
]

// A subject for `plan_approval`.
const approvalSubject = (subject: string): [string, string] => [
  '            approval: { who: approver, timeout: 72h }\n',
  `            approval: { who: approver, timeout: 72h, subject: ${subject} }\n`,
]

// Another key on `plan_approval`, such as `passes`.
const approvalKey = (key: string, value: string): [string, string] => [
  '            description: A person approves every plan.\n',
  `            description: A person approves every plan.\n            ${key}: '${value}'\n`,
]

// A second field `risk` in the result of `plan`, required as `plan` is.
const planRisk: [string, string] = [
  '              required: [plan]\n              properties:\n                plan: { type: string }\n',
  '              required: [plan, risk]\n              properties:\n                plan: { type: string }\n                risk: { type: string }\n',
]

// Stages added at the end of the loop `build`, after `check`.
const afterCheck = (text: string): [string, string] => [
  '            environment: docker-node\n',
  `            environment: docker-node\n${text}`,
]

// An approval `ship` after `check`, with a `when` and a subject.
const ship = (when: string, subject = '') =>
  afterCheck(`          ship:
            needs: check
            when: '${when}'
            approval: { who: approver, timeout: 72h${subject === '' ? '' : `, subject: ${subject}`} }
`)

describe('the example issue-to-pr', () => {
  test('gets neither warning', async () => {
    expect(decides(await fixture('issue-to-pr'))).toEqual([])
  })
})

describe('implicit_reads', () => {
  async function warnings(replacement: [string, string]) {
    const { ok, problems } = validateDefinition(await changes(replacement))
    expect(ok).toBe(true)
    return problems
      .filter((p) => p.code === 'implicit_reads')
      .map((p) => p.path)
  }

  test('a computed field reads only the named producer', async () => {
    expect(await warnings(approvalWhen('has(task.results.plan)'))).toEqual([])
    expect(
      await warnings(approvalWhen('task.results.plan[task.labels[0]] != ""')),
    ).toEqual([`${stages}/planning/loop/stages/plan/agent`])
  })

  test('asks once for an explicit selection even when other facts also decide', async () => {
    const when = approvalWhen(
      'task.results.plan.plan != "" && task.results.plan.plan != "skip" && "review" in task.labels',
    )
    for (const selection of ['', 'reads: []', 'reads: [implement]']) {
      const files = await changes(when, [
        'agent: planner',
        `agent: planner\n            ${selection}`,
      ])
      const { problems, ok } = validateDefinition(files)
      expect(ok).toBe(true)
      const warnings = problems.filter((p) => p.code === 'implicit_reads')
      expect(warnings).toHaveLength(selection ? 0 : 1)
      if (!selection)
        expect(warnings[0]).toMatchObject({
          level: 'warning',
          path: `${stages}/planning/loop/stages/plan/agent`,
          column: 13,
        })
    }
  })

  test('an explicit selection does not silence own_report', async () => {
    const files = await changes(approvalWhen('task.results.plan.plan != ""'), [
      'agent: planner',
      'agent: planner\n            reads: []',
    ])
    expect(found(files)).toEqual([
      `warning own_report project.yaml ${planApproval}/when`,
    ])
  })

  test('a loop can skip the approval by a dynamic result, but presence alone reads no report', async () => {
    const loopWhen = (when: string): [string, string] => [
      '    planning:\n',
      `    planning:\n      when: '${when}'\n`,
    ]
    expect(await warnings(loopWhen('has(task.results.plan)'))).toEqual([])
    expect(await warnings(loopWhen('task.results.size() > 0'))).toEqual([
      `${stages}/planning/loop/stages/plan/agent`,
      `${build}/implement/agent`,
    ])
  })
})

describe('own_report', () => {
  test('a when that reads only a field of the agent stage gets the warning at the when', async () => {
    const files = await changes(approvalWhen('task.results.plan.plan != ""'))
    const text = files['project.yaml'] ?? ''
    const line =
      text.split('\n').findIndex((each) => each.includes("when: 'task")) + 1
    expect(decides(files)).toEqual([
      {
        level: 'warning',
        code: 'own_report',
        file: 'project.yaml',
        path: `${planApproval}/when`,
        line,
        column: 13,
        message:
          'a person is asked only on the word of the agent that is judged',
        hint: 'Let a fact from an action stage decide, or give the gate no condition.',
      },
    ])
  })

  test('the guard of the stage beside a field read changes nothing', async () => {
    expect(
      found(
        await changes(
          approvalWhen(
            'has(task.results.plan) && task.results.plan.plan.size() > 10',
          ),
        ),
      ),
    ).toEqual([`warning own_report project.yaml ${planApproval}/when`])
  })

  test('a subject that names a field of the agent stage is the same', async () => {
    expect(
      found(
        await changes(
          approvalWhen('task.results.plan.plan != ""'),
          approvalSubject('task.results.plan.plan'),
        ),
      ),
    ).toEqual([`warning own_report project.yaml ${planApproval}/when`])
  })

  test('a when that also reads the labels or the visits gets none', async () => {
    for (const when of [
      'task.results.plan.plan != "" && !("docs" in task.labels)',
      'task.visits.plan > 1 || task.results.plan.plan != ""',
    ]) {
      expect(found(await changes(approvalWhen(when)))).toEqual([])
    }
  })

  test('a when that also reads a fact of an action stage gets none', async () => {
    expect(
      found(
        await changes(
          ship(
            'task.results.implement.pr_url != "" && !task.results.check.ok',
            'task.results.implement',
          ),
        ),
      ),
    ).toEqual([])
    expect(
      found(
        await changes(
          ship('task.results.implement.pr_url != ""', 'task.results.implement'),
        ),
      ),
    ).toEqual([`warning own_report project.yaml ${build}/ship/when`])
  })

  test('a when that reads the whole result of the agent stage gets the warning', async () => {
    expect(
      found(await changes(approvalWhen('size(task.results.plan) > 0'))),
    ).toEqual([`warning own_report project.yaml ${planApproval}/when`])
  })

  test('a when that holds only has() of the stage gets none', async () => {
    expect(
      found(await changes(approvalWhen('has(task.results.plan)'))),
    ).toEqual([])
  })

  test('an approval about the result of an action stage gets none', async () => {
    expect(found(await changes(ship('!task.results.check.ok')))).toEqual([])
  })

  test('an approval after a review, about the result under review, gets none', async () => {
    const review = (subject: string) =>
      changes(
        afterCheck(`          review:
            needs: check
            agent: builder
            prompt: Review the pull request.
            result:
              type: object
              required: [blocking]
              properties:
                blocking: { type: boolean }
          ship:
            needs: review
            when: 'task.results.review.blocking'
            approval: { who: approver, timeout: 72h${subject} }
`),
      )
    expect(found(await review(', subject: task.results.implement'))).toEqual([])
    // Without the subject the review is the stage that is judged.
    expect(found(await review(''))).toEqual([
      `warning own_report project.yaml ${build}/ship/when`,
    ])
  })

  test('an approval inside a loop that needs a stage outside the loop gets none', async () => {
    // `need_outside_loop` is the notice: the approval has no subject stage.
    const { problems } = validateDefinition(
      await changes(
        afterCheck(`          ship:
            needs: plan
            when: 'task.results.plan.plan != ""'
            approval: { who: approver, timeout: 72h }
`),
      ),
    )
    expect(
      problems
        .filter(({ code }) => /^(need_outside_loop|own_report)$/u.test(code))
        .map(({ code, path }) => `${code} ${path}`),
    ).toEqual([`need_outside_loop ${build}/ship/needs`])
  })

  test('the when of a loop gets none', async () => {
    expect(
      found(
        await changes([
          '      needs: planning\n',
          `      needs: planning\n      when: 'task.results.plan.plan != ""'\n`,
        ]),
      ),
    ).toEqual([])
  })
})

describe('unseen_field', () => {
  test('a decision read with a field that the subject does not hold gets the warning at the key', async () => {
    const files = await changes(
      planRisk,
      approvalSubject('task.results.plan.plan'),
      [
        '      needs: planning\n',
        `      needs: planning\n      when: 'task.results.plan_approval.approved && task.results.plan.risk == "low"'\n`,
      ],
    )
    const problems = decides(files)
    expect(
      problems.map(
        ({ level, code, file, path }) => `${level} ${code} ${file} ${path}`,
      ),
    ).toEqual([`warning unseen_field project.yaml ${stages}/build/when`])
    expect(problems[0]?.message).toContain('task.results.plan.plan')
    expect(problems[0]?.message).toContain('task.results.plan.risk')
    expect(problems[0]?.hint).toBeDefined()
  })

  test('result.approved in passes and result.rejected in stops of the gate count as the decision', async () => {
    for (const [key, value] of [
      ['passes', 'result.approved && task.results.plan.risk == "low"'],
      ['stops', 'result.rejected || task.results.plan.risk == "high"'],
    ] as const) {
      expect(
        found(
          await changes(
            planRisk,
            approvalSubject('task.results.plan.plan'),
            approvalKey(key, value),
          ),
        ),
      ).toEqual([`warning unseen_field project.yaml ${planApproval}/${key}`])
    }
  })

  test('a decision read with the whole result of the subject stage gets the warning', async () => {
    const problems = decides(
      await changes(
        planRisk,
        approvalSubject('task.results.plan.plan'),
        approvalKey('passes', 'result.approved && size(task.results.plan) > 1'),
      ),
    )
    expect(
      problems.map(
        ({ level, code, file, path }) => `${level} ${code} ${file} ${path}`,
      ),
    ).toEqual([`warning unseen_field project.yaml ${planApproval}/passes`])
    expect(problems[0]?.message).toContain('task.results.plan.plan')
  })

  test('no warning when the subject is the whole result, is missing, or holds the field', async () => {
    const passes = approvalKey(
      'passes',
      'result.approved && task.results.plan.risk == "low"',
    )
    expect(
      found(
        await changes(planRisk, approvalSubject('task.results.plan'), passes),
      ),
    ).toEqual([])
    expect(found(await changes(planRisk, passes))).toEqual([])
    expect(
      found(
        await changes(
          planRisk,
          approvalSubject('task.results.plan.risk'),
          passes,
        ),
      ),
    ).toEqual([])
  })
})
