import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import { definitionLimits } from '../../src/definition/limits.ts'
import { parseDefinition } from '../../src/definition/parse.ts'

const project = readFileSync(
  new URL('../fixtures/issue-to-pr/project.yaml', import.meta.url),
  'utf8',
)

describe('parsing the project file of the example', () => {
  test('gives a definition and no problem', () => {
    const { definition, problems } = parseDefinition({
      'project.yaml': project,
    })
    expect(problems).toEqual([])
    expect(definition?.project.name).toBe('issue-to-pr')
  })

  test('gives the normal form: kinds, lists, milliseconds and defaults', () => {
    const { definition } = parseDefinition({ 'project.yaml': project })
    expect(definition?.project).toEqual({
      schema: 'v1',
      name: 'issue-to-pr',
      description:
        'Takes a labelled issue of acme/api to a merged pull request.',
      budget: { tokens: 5_000_000, duration: 6 * hour },
      retention: { stream: 90 * day },
      boards: [{ connector: 'slack', channel: 'C0123456789' }],
      process: {
        start: 'planning',
        stages: {
          planning: {
            kind: 'loop',
            needs: [],
            loop: {
              max: 3,
              stages: {
                plan: {
                  kind: 'agent',
                  needs: [],
                  agent: 'planner',
                  prompt:
                    'Read the issue. Write a short plan. Ask if anything is unclear. Do not edit code.',
                  result: {
                    type: 'object',
                    required: ['plan'],
                    properties: { plan: { type: 'string' } },
                  },
                  skills: [],
                  with: {},
                  env: {},
                  artifacts: [],
                },
                plan_approval: {
                  kind: 'approval',
                  needs: ['plan'],
                  description: 'A person approves every plan.',
                  approval: { who: 'approver', timeout: 72 * hour },
                },
              },
            },
          },
          build: {
            kind: 'loop',
            needs: ['planning'],
            loop: {
              max: 3,
              stages: {
                implement: {
                  kind: 'agent',
                  needs: [],
                  agent: 'builder',
                  prompt:
                    'Implement the approved plan on the current branch. Push it and open a pull request. Do not merge.',
                  result: {
                    type: 'object',
                    required: ['pr_url'],
                    properties: { pr_url: { type: 'string' } },
                  },
                  skills: [],
                  with: {},
                  env: {},
                  artifacts: [{ kind: 'url', url: 'result.pr_url' }],
                },
                check: {
                  kind: 'run',
                  needs: ['implement'],
                  run: 'npm test',
                  environment: 'docker-node',
                  timeout: 30 * minute,
                  repeatable: false,
                  secrets: [],
                  with: {},
                  env: {},
                  artifacts: [],
                },
              },
            },
          },
          merged: {
            kind: 'signal',
            needs: ['build'],
            signal: {
              on: { connector: 'github', event: 'pull_request.closed' },
              timeout: 14 * day,
            },
            passes: 'result.payload.merged',
          },
        },
      },
    })
  })
})

// The fixture's project file with one text replaced by another.
function changed(from: string, to: string): string {
  if (!project.includes(from)) throw new Error(`the fixture has no ${from}`)
  return project.replace(from, to)
}

function parseProject(text: string) {
  return parseDefinition({ 'project.yaml': text })
}

const plan = '/process/stages/planning/loop/stages/plan'

// A project whose process holds the given stages, written in YAML.
function withStages(stages: string): string {
  return `schema: v1
name: acme
process:
  start: spec
  stages:
${stages
  .split('\n')
  .map((line) => `    ${line}`)
  .join('\n')}
`
}

describe('the kinds of stage', () => {
  test('each kind is read with every key that it takes', () => {
    const { definition, problems } = parseProject(
      withStages(`spec:
  description: Writes the spec.
  when: task.labels.exists(l, l == "spec")
  agent: writer
  prompt: Write the spec.
  result: { type: object }
  skills: [grilling]
  with: { TITLE: task.title }
  env: { LANG: en }
  artifacts:
    - { url: result.link, title: The spec }
    - { document: result.text, title: The text }
    - { file: out/spec.pdf, title: Print copy }
  passes: result.ready
  stops: result.stuck
test:
  needs: spec
  description: Runs the tests.
  when: "true"
  run: npm test
  environment: docker-node
  timeout: 45m
  repeatable: true
  secrets: [NPM_TOKEN]
  could_not_run: 75
  result: { type: object }
  with: { REF: task.results.spec.ref }
  env: { CI: "1" }
  artifacts: [{ url: result.report }, { file: out/test.log }]
  passes: result.ok
  stops: result.broken
spec_approval:
  needs: [spec, test]
  description: The approver reads the spec.
  when: "true"
  approval: { who: owner, timeout: 3d, subject: task.results.spec.text }
  passes: result.approved
  stops: result.rejected
answer:
  needs: spec_approval
  description: Waits for the answer.
  when: "true"
  signal:
    who: approver
    on: { connector: chat, event: message.posted }
    timeout: 2h
  passes: result.payload.ok
  stops: result.payload.stop
rounds:
  needs: answer
  description: Repeats the review.
  when: "true"
  loop:
    max: 5
    stages:
      review:
        agent: reviewer
        prompt: Review it.`),
    )
    expect(problems).toEqual([])
    expect(definition?.project.process.stages).toEqual({
      spec: {
        kind: 'agent',
        description: 'Writes the spec.',
        needs: [],
        when: 'task.labels.exists(l, l == "spec")',
        agent: 'writer',
        prompt: 'Write the spec.',
        result: { type: 'object' },
        skills: ['grilling'],
        with: { TITLE: 'task.title' },
        env: { LANG: 'en' },
        artifacts: [
          { kind: 'url', url: 'result.link', title: 'The spec' },
          { kind: 'document', document: 'result.text', title: 'The text' },
          { kind: 'file', file: 'out/spec.pdf', title: 'Print copy' },
        ],
        passes: 'result.ready',
        stops: 'result.stuck',
      },
      test: {
        kind: 'run',
        needs: ['spec'],
        description: 'Runs the tests.',
        when: 'true',
        run: 'npm test',
        environment: 'docker-node',
        timeout: 45 * minute,
        repeatable: true,
        secrets: ['NPM_TOKEN'],
        could_not_run: 75,
        result: { type: 'object' },
        with: { REF: 'task.results.spec.ref' },
        env: { CI: '1' },
        artifacts: [
          { kind: 'url', url: 'result.report' },
          { kind: 'file', file: 'out/test.log' },
        ],
        passes: 'result.ok',
        stops: 'result.broken',
      },
      spec_approval: {
        kind: 'approval',
        needs: ['spec', 'test'],
        description: 'The approver reads the spec.',
        when: 'true',
        approval: {
          who: 'owner',
          timeout: 3 * day,
          subject: { stage: 'spec', field: 'text' },
        },
        passes: 'result.approved',
        stops: 'result.rejected',
      },
      answer: {
        kind: 'signal',
        needs: ['spec_approval'],
        description: 'Waits for the answer.',
        when: 'true',
        signal: {
          who: 'approver',
          on: { connector: 'chat', event: 'message.posted' },
          timeout: 2 * hour,
        },
        passes: 'result.payload.ok',
        stops: 'result.payload.stop',
      },
      rounds: {
        kind: 'loop',
        needs: ['answer'],
        description: 'Repeats the review.',
        when: 'true',
        loop: {
          max: 5,
          stages: {
            review: {
              kind: 'agent',
              needs: [],
              agent: 'reviewer',
              prompt: 'Review it.',
              result: { type: 'object', additionalProperties: false },
              skills: [],
              with: {},
              env: {},
              artifacts: [],
            },
          },
        },
      },
    })
  })
})

describe('the key that names the kind of a stage', () => {
  test('a stage with two of them is one problem at the stage', () => {
    const { definition, problems } = parseProject(
      changed(
        'agent: planner\n',
        'agent: planner\n            run: npm test\n',
      ),
    )
    expect(codesAndPaths(problems)).toEqual([['schema', plan]])
    expect(definition).toBeUndefined()
  })

  test('a stage with none of them is one problem at the stage', () => {
    const { problems } = parseProject(
      changed('            agent: planner\n', ''),
    )
    expect(codesAndPaths(problems)).toEqual([['schema', plan]])
  })

  test('a key named kind is not a key of a stage', () => {
    const { problems } = parseProject(
      changed('agent: planner\n', 'agent: planner\n            kind: agent\n'),
    )
    expect(codesAndPaths(problems)).toEqual([['unknown_key', `${plan}/kind`]])
  })
})

describe('a loop', () => {
  test('can hold a loop', () => {
    const { definition, problems } = parseProject(
      withStages(`spec:
  loop:
    max: 2
    stages:
      inner:
        loop:
          stages:
            write:
              agent: writer
              prompt: Write.`),
    )
    expect(problems).toEqual([])
    const outer = definition?.project.process.stages.spec
    expect(outer).toMatchObject({
      kind: 'loop',
      loop: {
        max: 2,
        stages: {
          inner: {
            kind: 'loop',
            loop: { max: 3, stages: { write: { kind: 'agent' } } },
          },
        },
      },
    })
  })

  test('has a max of 1 or more', () => {
    const { definition, problems } = parseProject(
      changed(
        '    planning:\n      loop:\n',
        '    planning:\n      loop:\n        max: 0\n',
      ),
    )
    expect(codesAndPaths(problems)).toEqual([
      ['schema', '/process/stages/planning/loop/max'],
    ])
    expect(definition).toBeUndefined()
  })

  test('with a max that breaks two rules gives one problem', () => {
    const { problems } = parseProject(
      changed(
        '    planning:\n      loop:\n',
        '    planning:\n      loop:\n        max: 0.5\n',
      ),
    )
    expect(codesAndPaths(problems)).toEqual([
      ['schema', '/process/stages/planning/loop/max'],
    ])
  })

  test('with a max of 1 has one round', () => {
    const { definition, problems } = parseProject(
      changed(
        '    planning:\n      loop:\n',
        '    planning:\n      loop:\n        max: 1\n',
      ),
    )
    expect(problems).toEqual([])
    expect(definition?.project.process.stages.planning).toMatchObject({
      loop: { max: 1 },
    })
  })
})

const check = '/process/stages/build/loop/stages/check'
const implement = '/process/stages/build/loop/stages/implement'

describe('could_not_run', () => {
  test.each([1, 75, 255])('takes %s', (code) => {
    const { problems } = parseProject(
      changed(
        'run: npm test\n',
        `run: npm test\n            could_not_run: ${code}\n`,
      ),
    )
    expect(problems).toEqual([])
  })

  test.each(['0', '256', '1.5', '"75"'])('refuses %s', (code) => {
    const { problems } = parseProject(
      changed(
        'run: npm test\n',
        `run: npm test\n            could_not_run: ${code}\n`,
      ),
    )
    expect(codesAndPaths(problems)).toEqual([
      ['schema', `${check}/could_not_run`],
    ])
  })
})

describe('an artifact', () => {
  const artifact = (text: string) =>
    parseProject(changed('- url: result.pr_url', `- ${text}`))

  test('is a link with an optional title', () => {
    const { definition, problems } = artifact(
      '{ url: result.pr_url, title: The change }',
    )
    expect(problems).toEqual([])
    const stage = definition?.project.process.stages.build
    expect(stage).toMatchObject({
      loop: {
        stages: {
          implement: {
            artifacts: [
              { kind: 'url', url: 'result.pr_url', title: 'The change' },
            ],
          },
        },
      },
    })
  })

  test('is a document with a title', () => {
    const { problems } = artifact('{ document: result.text }')
    expect(codesAndPaths(problems)).toEqual([
      ['missing_key', `${implement}/artifacts/0/title`],
    ])
    expect(problems[0]?.message).toBe('an artifact needs the key "title"')
  })

  test('is never both', () => {
    const { problems } = artifact(
      '{ url: result.pr_url, document: result.text, title: Both }',
    )
    expect(codesAndPaths(problems)).toEqual([
      ['schema', `${implement}/artifacts/0`],
    ])
  })

  test('is one of them', () => {
    const { problems } = artifact('{ title: Nothing }')
    expect(codesAndPaths(problems)).toEqual([
      ['schema', `${implement}/artifacts/0`],
    ])
  })
})

describe('the subject of an approval', () => {
  const subject = (text: string) =>
    parseProject(
      changed(
        'approval: { who: approver, timeout: 72h }',
        `approval: { who: approver, subject: ${text} }`,
      ),
    )
  const approval = '/process/stages/planning/loop/stages/plan_approval/approval'

  test('becomes the stage that it names', () => {
    const { definition, problems } = subject('task.results.plan')
    expect(problems).toEqual([])
    expect(definition?.project.process.stages.planning).toMatchObject({
      loop: {
        stages: { plan_approval: { approval: { subject: { stage: 'plan' } } } },
      },
    })
  })

  test('becomes the stage and the field that it names', () => {
    const { definition } = subject('task.results.plan.plan')
    expect(definition?.project.process.stages.planning).toMatchObject({
      loop: {
        stages: {
          plan_approval: {
            approval: { subject: { stage: 'plan', field: 'plan' } },
          },
        },
      },
    })
  })

  test('written as a map is no subject, and is not read', () => {
    const { problems } = subject('{ stage: plan, field: plan }')
    expect(codesAndPaths(problems)).toEqual([['schema', `${approval}/subject`]])
  })

  test('is no expression', () => {
    const { problems } = subject('result.plan')
    expect(codesAndPaths(problems)).toEqual([
      ['subject_form', `${approval}/subject`],
    ])
  })
})

describe('the project file', () => {
  test('needs only schema, name and process', () => {
    const { definition, problems } = parseProject(
      withStages(`spec:
  agent: writer
  prompt: Write.`),
    )
    expect(problems).toEqual([])
    expect(definition?.project).toMatchObject({
      schema: 'v1',
      name: 'acme',
      budget: {},
      retention: {},
      boards: [],
    })
    expect(definition?.project).not.toHaveProperty('description')
  })

  test.each(['v0', 'v2', '1'])(
    'names version v1 of the language and not %s',
    (version) => {
      const { problems } = parseProject(
        changed('schema: v1', `schema: ${version}`),
      )
      expect(codesAndPaths(problems)).toEqual([['schema', '/schema']])
    },
  )

  test('has retention with stream and no other key', () => {
    const { problems } = parseProject(
      changed(
        'retention: { stream: 90d }',
        'retention: { stream: 90d, events: 30d }',
      ),
    )
    expect(codesAndPaths(problems)).toEqual([
      ['unknown_key', '/retention/events'],
    ])
  })

  test('has no key of its own beyond those of the language', () => {
    const { problems } = parseProject(`${project}owner: alice\n`)
    expect(codesAndPaths(problems)).toEqual([['unknown_key', '/owner']])
  })
})

describe('the default numbers', () => {
  test('stand in one place', () => {
    expect(definitionLimits).toEqual({
      actionTimeout: 30 * minute,
      gateTimeout: 7 * day,
      loopRounds: 3,
      files: 1_000,
      fileSelectors: 200,
      pathBytes: 1024,
      fileBytes: 1024 * 1024,
      totalBytes: 16 * 1024 * 1024,
      nesting: 64,
      foldersAndLinks: 10_000,
      patternLength: 1_000,
      stages: 1_000,
    })
  })

  test('are given to an action, a gate and a loop that name no number', () => {
    const { definition, problems } = parseProject(
      changed(
        'approval: { who: approver, timeout: 72h }',
        'approval: { who: approver }',
      ),
    )
    expect(problems).toEqual([])
    const stages = definition?.project.process.stages
    expect(stages?.planning).toMatchObject({
      loop: {
        max: definitionLimits.loopRounds,
        stages: {
          plan_approval: {
            approval: { timeout: definitionLimits.gateTimeout },
          },
        },
      },
    })
    expect(stages?.build).toMatchObject({
      loop: {
        stages: { check: { timeout: definitionLimits.actionTimeout } },
      },
    })
  })
})

describe('the limit on the stages of a process', () => {
  // Run stages in YAML, each needing the one before it.
  const chain = (count: number) =>
    Array.from(
      { length: count },
      (_, index) =>
        `s${index}:\n${index > 0 ? `  needs: s${index - 1}\n` : ''}  run: x\n  environment: docker-node`,
    ).join('\n')
  // A loop of that name that holds two stages.
  const loop = (name: string) =>
    `${name}:\n  loop:\n    stages:\n      ${name}a:\n        run: x\n        environment: docker-node\n      ${name}b:\n        needs: ${name}a\n        run: x\n        environment: docker-node`
  const refused = [
    {
      level: 'error',
      code: 'limit',
      file: 'project.yaml',
      path: '/process/stages',
      line: 5,
      column: 3,
      message:
        'a process holds at most 1,000 stages, the stages inside its loops included',
    },
    {
      level: 'unchecked',
      code: 'file_unchecked',
      file: 'project.yaml',
      path: '/',
      line: 1,
      column: 1,
      message:
        'the process was not checked, nor anything else in project.yaml, because of the error limit; run again when it is gone',
    },
  ]

  test('a process of 1,000 stages is read', () => {
    const { definition, problems } = parseProject(withStages(chain(1_000)))
    expect(problems).toEqual([])
    expect(Object.keys(definition?.project.process.stages ?? {})).toHaveLength(
      1_000,
    )
  })

  test('a process of 1,001 stages is one problem with the code limit at its stages, and the file is not checked', () => {
    const { definition, problems } = parseProject(withStages(chain(1_001)))
    expect(problems).toEqual(refused)
    expect(definition).toBeUndefined()
  })

  test('a loop counts as a stage, and so does each stage inside it', () => {
    const atLimit = parseProject(withStages(`${chain(997)}\n${loop('l')}`))
    expect(atLimit.problems).toEqual([])
    const above = parseProject(withStages(`${chain(998)}\n${loop('l')}`))
    expect(above.problems).toEqual(refused)
  })

  test('nothing in a project file above the limit is reported but the limit', () => {
    const { problems } = parseProject(
      withStages(`${chain(1_001)}\nbroken:\n  promt: x`),
    )
    expect(problems).toEqual(refused)
  })
})

describe('a key that its place does not have', () => {
  test('is an error with the code unknown_key at the path of the key', () => {
    const { definition, problems } = parseProject(
      changed('agent: planner\n', 'agent: planner\n            promt: x\n'),
    )
    expect(problems).toMatchObject([
      {
        level: 'error',
        code: 'unknown_key',
        file: 'project.yaml',
        path: `${plan}/promt`,
      },
    ])
    expect(definition).toBeUndefined()
  })
})

describe('the problems of a file', () => {
  test('all come in one pass, and a part that does not fit has the code schema', () => {
    const text = changed('tokens: 5000000', 'tokens: many')
      .replace('timeout: 72h', 'timeout: soon')
      .replace('agent: planner\n', 'agent: planner\n            promt: x\n')
    const { definition, problems } = parseProject(text)
    expect(codesAndPaths(problems)).toEqual([
      ['schema', '/budget/tokens'],
      [
        'schema',
        '/process/stages/planning/loop/stages/plan_approval/approval/timeout',
      ],
      ['unknown_key', `${plan}/promt`],
    ])
    expect(problems.every((problem) => problem.level === 'error')).toBe(true)
    expect(definition).toBeUndefined()
  })
})

describe('a YAML text that is not plain data', () => {
  test('with a tag is a problem with the code yaml_tag at the place of the tag, and a fault beside it is reported', () => {
    const { definition, problems } = parseProject(
      changed(
        'agent: planner\n',
        'agent: planner\n            when: !result.ok && x\n            promt: x\n',
      ),
    )
    expect(problems).toEqual([
      {
        level: 'error',
        code: 'yaml_tag',
        file: 'project.yaml',
        path: `${plan}/when`,
        line: 17,
        column: 13,
        message:
          'a value that starts with "!" must stand in quotes, as in when: "!result.ok"',
      },
      expect.objectContaining({ code: 'unknown_key', path: `${plan}/promt` }),
    ])
    expect(definition).toBeUndefined()
  })

  test('with an alias is one problem with the code yaml_alias and a hint to name a schema', () => {
    const { definition, problems } = parseProject(
      changed('            result:\n', '            result: &plan\n').replace(
        'pr_url: { type: string }\n',
        'pr_url: { type: string }\n          again:\n            agent: builder\n            prompt: Again.\n            result: *plan\n',
      ),
    )
    expect(problems).toMatchObject([
      {
        level: 'error',
        code: 'yaml_alias',
        file: 'project.yaml',
        path: '/process/stages/build/loop/stages/again/result',
        hint: expect.stringContaining('schemas/'),
      },
    ])
    expect(definition).toBeUndefined()
  })

  test('with a key that comes twice in one map is a problem with the code yaml_duplicate_key at the second key, and a fault beside it is reported', () => {
    const { definition, problems } = parseProject(
      changed(
        'agent: planner\n',
        'agent: planner\n            agent: builder\n            promt: x\n',
      ),
    )
    expect(problems).toMatchObject([
      {
        level: 'error',
        code: 'yaml_duplicate_key',
        file: 'project.yaml',
        path: `${plan}/agent`,
        line: 17,
        column: 13,
      },
      { code: 'unknown_key', path: `${plan}/promt` },
    ])
    expect(problems).toHaveLength(2)
    expect(definition).toBeUndefined()
  })

  test('that is no YAML is a problem with the code yaml_syntax where the fault stands, and the file is not checked', () => {
    const { definition, problems } = parseProject(
      changed('  start: planning\n', '  start: planning\n\tpromt: x\n'),
    )
    expect(problems).toMatchObject([
      {
        level: 'error',
        code: 'yaml_syntax',
        file: 'project.yaml',
        path: '/',
        line: 11,
        column: 1,
      },
      { level: 'unchecked', code: 'file_unchecked', path: '/' },
    ])
    expect(definition).toBeUndefined()
  })

  test('that the YAML library warns about is a problem with the code yaml_syntax, and the file is not checked', () => {
    const { definition, problems } = parseProject(`%FOO bar\n---\n${project}`)
    expect(problems).toMatchObject([
      { level: 'error', code: 'yaml_syntax', file: 'project.yaml', path: '/' },
      { level: 'unchecked', code: 'file_unchecked', path: '/' },
    ])
    expect(definition).toBeUndefined()
  })

  test.each([
    ['nothing', ''],
    ['only a comment', '# a project\n'],
    ['only the start of a document', '---\n'],
  ])(
    'that holds %s is a problem at / with the code empty_file, and the file is not checked',
    (_, text) => {
      const { definition, problems } = parseProject(text)
      expect(problems).toMatchObject([
        { level: 'error', code: 'empty_file', file: 'project.yaml', path: '/' },
        { level: 'unchecked', code: 'file_unchecked', path: '/' },
      ])
      expect(definition).toBeUndefined()
    },
  )
})

// The code and the path of each problem, sorted by the path.
function codesAndPaths(
  problems: ReadonlyArray<{ readonly code: string; readonly path: string }>,
) {
  return problems
    .map(({ code, path }) => [code, path])
    .sort((a, b) => String(a[1]).localeCompare(String(b[1])))
}

const minute = 60_000
const hour = 60 * minute
const day = 24 * hour
