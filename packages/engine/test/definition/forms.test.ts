import { readFileSync } from 'node:fs'
import { Schema } from 'effect'
import { describe, expect, test } from 'vitest'
import { parseDefinition } from '../../src/definition/parse.ts'
import { Subject } from '../../src/definition/stage.ts'
import { fixture } from '../helpers/fixtures.ts'

const project = readFileSync(
  new URL('../fixtures/issue-to-pr/project.yaml', import.meta.url),
  'utf8',
)

describe('the name of a stage', () => {
  test('with "-" is a problem with the code name_form at the stage, which says how an expression reads it', () => {
    const { definition, problems } = parseProject(
      changed('    merged:\n', '    pr-merged:\n'),
    )
    expect(problems).toMatchObject([
      {
        level: 'error',
        code: 'name_form',
        file: 'project.yaml',
        path: '/process/stages/pr-merged',
        message: expect.stringContaining('task.results.<stage>'),
      },
    ])
    expect(definition).toBeUndefined()
  })

  test('inside a loop has the same form', () => {
    const { problems } = parseProject(
      changed('plan_approval:\n', 'plan-approval:\n'),
    )
    expect(codesAndPaths(problems)).toEqual([
      ['name_form', '/process/stages/planning/loop/stages/plan-approval'],
    ])
  })

  test.each([['2nd_review'], ['_review'], ['review.final']])(
    '%s is a problem with the code name_form',
    (name) => {
      const { problems } = parseProject(
        changed('    merged:\n', `    ${JSON.stringify(name)}:\n`),
      )
      expect(codesAndPaths(problems)).toEqual([
        ['name_form', `/process/stages/${name}`],
      ])
    },
  )

  test('of letters, digits and "_" that starts with a letter is read', () => {
    const { definition, problems } = parseProject(
      changed('    merged:\n', '    Merged_2:\n'),
    )
    expect(problems).toEqual([])
    expect(Object.keys(definition?.project.process.stages ?? {})).toContain(
      'Merged_2',
    )
  })
})

describe('a name that comes from a file', () => {
  const agent = `---
harness: { type: claude-code }
environment: docker-node
---
Review.
`
  test.each([
    ['an agent', 'agents/Reviewer.md', agent],
    ['an environment', 'environments/docker_node.yaml', 'sandbox: local\n'],
    [
      'a signal file',
      'signals/Labeled.yaml',
      'connector: github\nevent: issues.labeled\n',
    ],
    ['a schema', 'schemas/review_result.yaml', 'type: object\n'],
    ['a skill', 'skills/Grilling/SKILL.md', 'Ask.\n'],
  ])(
    'of %s with an upper-case letter or "_" is a problem with the code name_form and that file',
    async (_, file, text) => {
      const { definition, problems } = parseDefinition(
        await example({ [file]: text }),
      )
      const named = file.startsWith('skills/')
        ? file.slice(0, file.lastIndexOf('/'))
        : file
      expect(problems).toMatchObject([
        { level: 'error', code: 'name_form', file: named, path: '/' },
      ])
      expect(definition).toBeUndefined()
    },
  )

  test('of lower-case letters, digits and "-" is read', async () => {
    const { problems } = parseDefinition(
      await example({
        'agents/reviewer-2.md': agent,
        'environments/node-24.yaml': 'sandbox: local\n',
        'schemas/review.yaml': 'type: object\n',
        'skills/grilling/SKILL.md': 'Ask.\n',
      }),
    )
    expect(problems).toEqual([])
  })
})

describe('the name of the project', () => {
  test('with an upper-case letter is a problem with the code name_form at its key', () => {
    const { problems } = parseProject(
      changed('name: issue-to-pr', 'name: Issue-To-PR'),
    )
    expect(codesAndPaths(problems)).toEqual([['name_form', '/name']])
  })
})

describe('the subject of an approval', () => {
  const approval = '/process/stages/planning/loop/stages/plan_approval/approval'
  const subject = (text: string) =>
    parseProject(
      changed(
        'approval: { who: approver, timeout: 72h }',
        `approval: { who: approver, subject: ${JSON.stringify(text)} }`,
      ),
    )

  test.each([
    ['result.plan'],
    ['task.title'],
    ['task.results.plan.steps[0]'],
    ["task.results.plan.plan + ''"],
    ['task.results.plan.a.b'],
  ])('%s is a problem with the code subject_form', (text) => {
    const { definition, problems } = subject(text)
    expect(problems).toEqual([
      {
        level: 'error',
        code: 'subject_form',
        file: 'project.yaml',
        path: `${approval}/subject`,
        line: 26,
        column: 40,
        message:
          'a subject names a result or one field of it, such as task.results.spec; it is not an expression',
      },
    ])
    expect(definition).toBeUndefined()
  })

  test.each([['task.results.plan'], ['task.results.plan.steps']])(
    '%s is read',
    (text) => {
      expect(subject(text).problems).toEqual([])
    },
  )

  // An editor checks a subject by the pattern in the published JSON Schema.
  test('keeps its pattern in its JSON Schema', () => {
    const { pattern } = Schema.toJsonSchemaDocument(Subject).schema
    expect(typeof pattern).toBe('string')
    const form = new RegExp(pattern as string, 'u')
    expect(
      ['task.results.plan', 'task.results.plan.steps'].filter((text) =>
        form.test(text),
      ),
    ).toEqual(['task.results.plan', 'task.results.plan.steps'])
    expect(
      ['result.plan', 'task.title', 'task.results.plan.a.b'].filter((text) =>
        form.test(text),
      ),
    ).toEqual([])
  })
})

describe('the dialect of a result', () => {
  const draft7 = 'http://json-schema.org/draft-07/schema#'
  const dialect = {
    level: 'error',
    code: 'schema_dialect',
    message:
      'a schema of a definition is written in the dialect 2020-12 of JSON Schema',
  }

  test('other than 2020-12 in a schema written in place is a problem with the code schema_dialect at $schema', () => {
    const { definition, problems } = parseProject(
      changed(
        '              type: object\n              required: [plan]\n',
        `              $schema: ${draft7}\n              type: object\n              required: [plan]\n`,
      ),
    )
    expect(problems).toEqual([
      {
        ...dialect,
        file: 'project.yaml',
        path: '/process/stages/planning/loop/stages/plan/result/$schema',
        line: 19,
        column: 15,
      },
    ])
    expect(definition).toBeUndefined()
  })

  test('other than 2020-12 in a file under schemas/ is a problem of that file at $schema', async () => {
    const files = await example({
      'schemas/review.yaml': `$schema: ${draft7}\ntype: object\n`,
    })
    const { problems } = parseDefinition({
      ...files,
      'project.yaml': (files['project.yaml'] ?? '').replace(
        'run: npm test\n',
        'run: npm test\n            result: review\n',
      ),
    })
    expect(problems).toEqual([
      {
        ...dialect,
        file: 'schemas/review.yaml',
        path: '/$schema',
        line: 1,
        column: 1,
      },
    ])
  })

  test('is 2020-12 when it is named, and when $schema is absent', async () => {
    const files = await example({
      'schemas/review.yaml':
        '$schema: https://json-schema.org/draft/2020-12/schema\ntype: object\n',
    })
    const { definition, problems } = parseDefinition({
      ...files,
      'project.yaml': (files['project.yaml'] ?? '').replace(
        'run: npm test\n',
        'run: npm test\n            result: review\n',
      ),
    })
    expect(problems).toEqual([])
    expect(definition?.project.process.stages.build).toMatchObject({
      loop: { stages: { check: { result: { type: 'object' } } } },
    })
  })
})

describe('the variables of a stage', () => {
  const implement = '/process/stages/build/loop/stages/implement'
  const variables = (lines: string) =>
    parseProject(
      changed(
        'agent: builder\n',
        `agent: builder\n${lines
          .split('\n')
          .map((line) => `            ${line}\n`)
          .join('')}`,
      ),
    )

  test('with a name in both with and env is a problem with the code variable_twice', () => {
    const { definition, problems } = variables(
      'with: { PLAN: task.results.plan.plan, BRANCH: task.id }\nenv: { PLAN: none, LANG: en }',
    )
    expect(problems).toMatchObject([
      {
        level: 'error',
        code: 'variable_twice',
        file: 'project.yaml',
        path: `${implement}/env/PLAN`,
        message: expect.stringContaining('PLAN'),
      },
    ])
    expect(definition).toBeUndefined()
  })

  test('with other names in with and env is read', () => {
    const { definition, problems } = variables(
      'with: { PLAN: task.results.plan.plan }\nenv: { LANG: en }',
    )
    expect(problems).toEqual([])
    expect(definition?.project.process.stages.build).toMatchObject({
      loop: {
        stages: {
          implement: {
            with: { PLAN: 'task.results.plan.plan' },
            env: { LANG: 'en' },
          },
        },
      },
    })
  })
})

describe('a value of env that YAML reads as a number or as true or false', () => {
  const quote = (
    file: string,
    path: string,
    line: number,
    column: number,
    message: string,
    hint: string,
  ) => ({
    level: 'error',
    code: 'schema',
    file,
    path,
    line,
    column,
    message,
    hint,
  })

  test('on a stage is one problem with a hint to write it in quotes', () => {
    const { definition, problems } = parseProject(
      changed(
        'agent: builder\n',
        'agent: builder\n            env: { PORT: 8080, DEBUG: true, LANG: en }\n',
      ),
    )
    const env = '/process/stages/build/loop/stages/implement/env'
    expect(problems).toEqual([
      quote(
        'project.yaml',
        `${env}/PORT`,
        33,
        20,
        'a value of env is text, and YAML reads this one as a number',
        'Write it in quotes, such as PORT: "8080".',
      ),
      quote(
        'project.yaml',
        `${env}/DEBUG`,
        33,
        32,
        'a value of env is text, and YAML reads this one as true or false',
        'Write it in quotes, such as DEBUG: "true".',
      ),
    ])
    expect(definition).toBeUndefined()
  })

  test.each([
    [
      'an approval gate',
      '            approval: { who: approver, timeout: 72h }\n',
      '            env: { PORT: 8080 }\n',
      '/process/stages/planning/loop/stages/plan_approval',
    ],
    [
      'a loop',
      '    planning:\n',
      '      env: { PORT: 8080 }\n',
      '/process/stages/planning',
    ],
  ])(
    'on %s, which takes no env, is only the problem of a key that it does not take',
    (_, at, env, stage) => {
      const { problems } = parseProject(changed(at, `${at}${env}`))
      expect(problems).toMatchObject([
        {
          code: 'unknown_key',
          path: `${stage}/env`,
          message: '"env" is for a stage with "agent" or "run"',
        },
      ])
    },
  )

  test('in an environment file is one problem with a hint to write it in quotes', async () => {
    const { problems } = parseDefinition(
      await example({
        'environments/local.yaml': 'sandbox: local\nenv: { PORT: 8080 }\n',
      }),
    )
    expect(problems).toEqual([
      quote(
        'environments/local.yaml',
        '/env/PORT',
        2,
        8,
        'a value of env is text, and YAML reads this one as a number',
        'Write it in quotes, such as PORT: "8080".',
      ),
    ])
  })
})

// The fixture with the text of one file replaced or added.
async function example(changes: Record<string, string> = {}) {
  return { ...(await fixture('issue-to-pr')), ...changes }
}

// The code and the path of each problem, sorted by the path.
function codesAndPaths(
  problems: ReadonlyArray<{ readonly code: string; readonly path: string }>,
) {
  return problems
    .map(({ code, path }) => [code, path])
    .sort((a, b) => String(a[1]).localeCompare(String(b[1])))
}

// The fixture's project file with one text replaced by another.
function changed(from: string, to: string): string {
  if (!project.includes(from)) throw new Error(`the fixture has no ${from}`)
  return project.replace(from, to)
}

function parseProject(text: string) {
  return parseDefinition({ 'project.yaml': text })
}
