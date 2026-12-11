import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import { parseDefinition } from '../../src/definition/parse.ts'

const project = readFileSync(
  new URL('../fixtures/issue-to-pr/project.yaml', import.meta.url),
  'utf8',
)

// The fixture's project file with one text replaced by another.
function changed(from: string, to: string): string {
  if (!project.includes(from)) throw new Error(`the fixture has no ${from}`)
  return project.replace(from, to)
}

function problemsOf(text: string) {
  return parseDefinition({ 'project.yaml': text }).problems
}

const plan = '/process/stages/planning/loop/stages/plan'

describe('a required key that is not there', () => {
  test('has the code missing_key at the path of the key, and its message names the key', () => {
    const problems = problemsOf(
      changed(
        '            prompt: Read the issue.',
        '            description: Read the issue.',
      ),
    )
    expect(problems).toEqual([
      {
        level: 'error',
        code: 'missing_key',
        file: 'project.yaml',
        path: `${plan}/prompt`,
        line: 15,
        column: 11,
        message: 'an agent stage needs the key "prompt"',
      },
    ])
  })

  test('inside a map names the map by its key', () => {
    const problems = problemsOf(
      changed(
        'approval: { who: approver, timeout: 72h }',
        'approval: { timeout: 72h }',
      ),
    )
    expect(problems).toMatchObject([
      {
        code: 'missing_key',
        path: '/process/stages/planning/loop/stages/plan_approval/approval/who',
        message: '"approval" needs the key "who"',
      },
    ])
  })
})

describe('a value of the wrong kind', () => {
  test.each([
    ['name: issue-to-pr', 'name: 3', '/name', '"name" is text, not a number'],
    [
      'tokens: 5000000',
      'tokens: many',
      '/budget/tokens',
      '"tokens" is a number, not text',
    ],
    [
      '  stages:\n',
      '  stages: [plan]\n  old:\n',
      '/process/stages',
      '"stages" is a map, not a list',
    ],
    [
      'retention: { stream: 90d }',
      'retention: 90d',
      '/retention',
      '"retention" is a map, not text',
    ],
    [
      'needs: plan',
      'needs: { stage: plan }',
      '/process/stages/planning/loop/stages/plan_approval/needs',
      '"needs" is text or a list, not a map',
    ],
    [
      'needs: plan',
      'needs: [plan, 3]',
      '/process/stages/planning/loop/stages/plan_approval/needs/1',
      'an item of "needs" is text, not a number',
    ],
    [
      'run: npm test',
      'run: true',
      '/process/stages/build/loop/stages/check/run',
      '"run" is text, not true or false',
    ],
    [
      'run: npm test',
      'run:',
      '/process/stages/build/loop/stages/check/run',
      '"run" has no value; write text',
    ],
  ])(
    'is named in the words of an author: %s becomes %s',
    (from, to, path, message) => {
      const problems = problemsOf(changed(from, to))
      expect(
        problems.map((problem) => [
          problem.code,
          problem.path,
          problem.message,
        ]),
      ).toContainEqual(['schema', path, message])
    },
  )
})

describe('a value that breaks a rule of its key', () => {
  test('a text that is no duration names the units and gives an example', () => {
    const problems = problemsOf(changed('timeout: 72h', 'timeout: soon'))
    expect(problems).toMatchObject([
      {
        code: 'schema',
        path: '/process/stages/planning/loop/stages/plan_approval/approval/timeout',
        message:
          'a duration is a whole number and a unit (ms, s, m, h or d), such as 45m',
      },
    ])
  })

  test.each([
    [
      'timeout: 72h',
      'timeout: 30',
      '/process/stages/planning/loop/stages/plan_approval/approval/timeout',
    ],
    ['duration: 6h', 'duration: [6h]', '/budget/duration'],
    ['stream: 90d', 'stream: true', '/retention/stream'],
    ['timeout: 14d', 'timeout:', '/process/stages/merged/signal/timeout'],
  ])(
    'a duration of the wrong kind names the units and gives an example: %s becomes %s',
    (from, to, path) => {
      const problems = problemsOf(changed(from, to))
      expect(problems).toMatchObject([
        {
          code: 'schema',
          path,
          message:
            'a duration is a whole number and a unit (ms, s, m, h or d), such as 45m',
        },
      ])
    },
  )

  test('a number that is not whole says so', () => {
    const problems = problemsOf(changed('tokens: 5000000', 'tokens: 1.5'))
    expect(problems).toMatchObject([
      {
        code: 'schema',
        path: '/budget/tokens',
        message: '"tokens" is a whole number, such as 3',
      },
    ])
  })
})

describe('a value that is not in a fixed list', () => {
  const who = '/process/stages/planning/loop/stages/plan_approval/approval/who'

  test('gets a message that names the list', () => {
    const problems = problemsOf(changed('who: approver', 'who: nobody'))
    expect(problems).toEqual([
      {
        level: 'error',
        code: 'schema',
        file: 'project.yaml',
        path: who,
        line: 26,
        column: 25,
        message: '"who" is "approver" or "owner"',
      },
    ])
  })

  test('gets a hint when a value of the list is near', () => {
    const problems = problemsOf(changed('who: approver', 'who: aprover'))
    expect(problems).toMatchObject([
      {
        path: who,
        message: '"who" is "approver" or "owner"',
        hint: 'Did you mean "approver"?',
      },
    ])
  })

  test('names the whole list for the decision of a permission rule', () => {
    const { problems } = parseDefinition({
      'project.yaml': project,
      'agents/planner.md':
        '---\nharness: { type: x }\nenvironment: e\npermissions:\n  - { kind: read, match: "*", decision: alow }\n---\nPlan.\n',
    })
    expect(problems).toEqual([
      {
        level: 'error',
        code: 'schema',
        file: 'agents/planner.md',
        path: '/permissions/0/decision',
        line: 5,
        column: 31,
        message: '"decision" is "allow", "deny" or "ask"',
        hint: 'Did you mean "allow"?',
      },
    ])
  })

  test('of one value names that value', () => {
    const problems = problemsOf(changed('schema: v1', 'schema: v0'))
    expect(problems).toMatchObject([
      { path: '/schema', message: '"schema" is "v1"' },
    ])
  })
})

describe('the key that names the kind of a stage', () => {
  test('when there is none, is one problem at the stage that names the five keys', () => {
    const problems = problemsOf(changed('            agent: planner\n', ''))
    expect(problems).toEqual([
      {
        level: 'error',
        code: 'schema',
        file: 'project.yaml',
        path: plan,
        line: 15,
        column: 11,
        message:
          'a stage needs one of the keys agent, run, approval, signal and loop, which says what kind of stage it is',
      },
    ])
  })

  test('when it is misspelt, gets a hint with the key that was meant', () => {
    const problems = problemsOf(changed('agent: planner', 'agnet: planner'))
    expect(problems).toMatchObject([
      { path: plan, hint: 'Did you mean "agent"?' },
    ])
  })

  test('when there are two, is one problem at the stage that names them', () => {
    const problems = problemsOf(
      changed(
        'agent: planner\n',
        'agent: planner\n            run: npm test\n',
      ),
    )
    expect(problems).toEqual([
      {
        level: 'error',
        code: 'schema',
        file: 'project.yaml',
        path: plan,
        line: 15,
        column: 11,
        message:
          'a stage has only one of the keys agent, run, approval, signal and loop, and this one has "agent" and "run"',
      },
    ])
  })
})

describe('a key "kind" that an author writes', () => {
  test('on a stage is not a key of the kind of stage that its key names', () => {
    const problems = problemsOf(
      changed('agent: planner\n', 'agent: planner\n            kind: agent\n'),
    )
    expect(problems).toEqual([
      {
        level: 'error',
        code: 'unknown_key',
        file: 'project.yaml',
        path: `${plan}/kind`,
        line: 17,
        column: 13,
        message: '"kind" is not a key of an agent stage',
      },
    ])
  })

  test('on an artifact is not a key of an artifact', () => {
    const problems = problemsOf(
      changed('- url: result.pr_url', '- { url: result.pr_url, kind: url }'),
    )
    expect(problems).toMatchObject([
      { code: 'unknown_key', message: '"kind" is not a key of an artifact' },
    ])
  })
})

describe('an artifact without the key that names its kind', () => {
  test('names the three keys', () => {
    const problems = problemsOf(
      changed('- url: result.pr_url', '- title: The change'),
    )
    expect(problems).toMatchObject([
      {
        code: 'schema',
        message:
          'an artifact needs one of the keys url, document and file, which says what kind of artifact it is',
      },
    ])
  })

  test('with two keys names them', () => {
    const problems = problemsOf(
      changed(
        '- url: result.pr_url',
        '- { url: result.pr_url, document: result.text, title: Both }',
      ),
    )
    expect(problems).toMatchObject([
      {
        code: 'schema',
        message:
          'an artifact has only one of the keys url, document and file, and this one has "url" and "document"',
      },
    ])
  })
})

describe('a key that another kind of stage takes', () => {
  // A project with one stage, written as YAML lines under the stage's name.
  const withStage = (lines: string) =>
    `schema: v1\nname: acme\nprocess:\n  start: spec\n  stages:\n    spec:\n${lines
      .split('\n')
      .map((line) => `      ${line}`)
      .join('\n')}\n`
  const unknownKeys = (lines: string) =>
    problemsOf(withStage(lines))
      .filter(({ code }) => code === 'unknown_key')
      .map(({ path, message }) => [path, message])

  test.each([
    [
      'agent: writer\nprompt: Write.\ntimeout: 1h',
      'timeout',
      '"timeout" is for a stage with "run"; an agent\'s time limit is budget.duration in its agent file',
    ],
    [
      'agent: writer\nprompt: Write.\nenvironment: docker-node',
      'environment',
      '"environment" is for a stage with "run"; an agent names its environment in its agent file',
    ],
    [
      'approval: { timeout: 1h }\nwho: approver',
      'who',
      '"who" belongs under "approval"',
    ],
    [
      'loop:\n  stages:\n    write: { agent: writer, prompt: Write. }\npasses: result.ok',
      'passes',
      'a loop has no result of its own; put "passes" on a stage inside it',
    ],
  ])('gets a message that says where it belongs: %s', (lines, key, message) => {
    expect(unknownKeys(lines)).toEqual([
      [`/process/stages/spec/${key}`, message],
    ])
  })

  test.each([
    [
      'run: make\nenvironment: e\nprompt: Write.',
      'prompt',
      '"prompt" is for a stage with "agent"',
    ],
    [
      'agent: writer\nprompt: Write.\nrepeatable: true',
      'repeatable',
      '"repeatable" is for a stage with "run"',
    ],
    [
      'approval: { who: owner }\nenv: { A: b }',
      'env',
      '"env" is for a stage with "agent" or "run"',
    ],
    [
      'signal: { timeout: 1h }\non: { connector: c, event: e }',
      'on',
      '"on" belongs under "signal"',
    ],
    [
      'loop:\n  stages:\n    write: { agent: writer, prompt: Write. }\nmax: 2',
      'max',
      '"max" belongs under "loop"',
    ],
    [
      'loop:\n  stages:\n    write: { agent: writer, prompt: Write. }\nresult: { type: object }',
      'result',
      'a loop has no result of its own; put "result" on a stage inside it',
    ],
  ])('and so does every other such key: %s', (lines, key, message) => {
    expect(unknownKeys(lines)).toEqual([
      [`/process/stages/spec/${key}`, message],
    ])
  })
})

// A piece of a type of TypeScript, or of the text of Effect's formatter.
const typePiece =
  /readonly|Expected|[{}<>|]|\b(string|boolean|undefined|unknown|null|Array|ReadonlyArray|Record)\b/u

describe('the matcher for a piece of a type', () => {
  test.each([
    'Expected { readonly prompt: string }',
    'Expected "approval" | "signal"',
    'expected string, got undefined',
    'ReadonlyArray<string>',
  ])('refuses %s', (message) => {
    expect(message).toMatch(typePiece)
  })

  test.each([
    '"promt" is not a key of an agent stage',
    '"tokens" is a number, not text',
    '"needs" is text or a list, not a map',
    'a duration is a whole number and a unit (ms, s, m, h or d), such as 45m',
  ])('lets %s pass', (message) => {
    expect(message).not.toMatch(typePiece)
  })
})

describe('no message of a problem', () => {
  const broken: ReadonlyArray<readonly [string, string]> = [
    ['name: issue-to-pr', 'name: [a]'],
    ['tokens: 5000000', 'tokens: 1.5'],
    ['tokens: 5000000', 'tokens: many'],
    ['retention: { stream: 90d }', 'retention: { stream: soon, events: 1d }'],
    ['  - connector: slack\n', '  - connectr: slack\n'],
    ['  start: planning\n', '  start: { stage: planning }\n'],
    [
      '      loop:\n        stages:\n',
      '      loop:\n        max: 0\n        stages:\n',
    ],
    ['agent: planner\n', 'agent: planner\n            run: x\n'],
    ['            agent: planner\n', '            agnet: planner\n'],
    [
      '            prompt: Read',
      '            timeout: 1h\n            promt: Read',
    ],
    ['who: approver', 'who: 3'],
    ['who: approver', 'who: nobody, subject: result.plan'],
    ['needs: plan', 'needs: [plan, { a: 1 }]'],
    ['- url: result.pr_url', '- { url: 3, document: 4 }'],
    [
      'run: npm test',
      'run:\n            could_not_run: 300\n            repeatable: maybe',
    ],
    ['environment: docker-node', 'result: nothing'],
    ['passes: result.payload.merged', 'passes: [a]\n      who: approver'],
    ['on: { connector: github, event: pull_request.closed }', 'on: [a, b]'],
  ]

  test.each(broken)('holds a piece of a type: %s becomes %s', (from, to) => {
    const problems = problemsOf(changed(from, to))
    expect(problems.length).toBeGreaterThan(0)
    for (const { message, hint } of problems) {
      expect(message).not.toMatch(typePiece)
      if (hint !== undefined) expect(hint).not.toMatch(typePiece)
    }
  })

  test('of the other files holds a piece of a type', () => {
    const { problems } = parseDefinition({
      'agents/planner.md':
        '---\nharness: { type: 3, modle: x }\nbudget: { tokens: x }\npermissions: [{ kind: reed, match: 1, decision: x }]\nskills: a\n---\nPlan.\n',
      'environments/local.yaml':
        'image: [a]\nwarm: later\nenv: { PORT: 8080, A: null }\n',
      'signals/labeled.yaml':
        'connector: 1\nfilter: { label: x }\nstart: [a]\n',
      'schemas/review.yaml': '- a\n',
    })
    expect(problems.length).toBeGreaterThan(10)
    for (const { message, hint } of problems) {
      expect(message).not.toMatch(typePiece)
      if (hint !== undefined) expect(hint).not.toMatch(typePiece)
    }
  })
})

describe('a key that its place does not have', () => {
  test('names its place and the nearest key in a hint', () => {
    const problems = problemsOf(
      changed('agent: planner\n', 'agent: planner\n            promt: x\n'),
    )
    expect(problems).toEqual([
      {
        level: 'error',
        code: 'unknown_key',
        file: 'project.yaml',
        path: `${plan}/promt`,
        line: 17,
        column: 13,
        message: '"promt" is not a key of an agent stage',
        hint: 'Did you mean "prompt"?',
      },
    ])
  })

  test.each(['__proto__', 'constructor', 'toString'])(
    'names its place also when it is %s',
    (key) => {
      const problems = problemsOf(
        changed('agent: planner\n', `agent: planner\n            ${key}: x\n`),
      )
      expect(problems).toMatchObject([
        {
          code: 'unknown_key',
          path: `${plan}/${key}`,
          message: `"${key}" is not a key of an agent stage`,
        },
      ])
    },
  )

  test('inside a map is placed by the key of the map', () => {
    const problems = problemsOf(
      changed('who: approver, timeout: 72h', 'who: approver, timout: 72h'),
    )
    expect(problems).toMatchObject([
      {
        code: 'unknown_key',
        message: '"timout" is not a key of "approval"',
        hint: 'Did you mean "timeout"?',
      },
    ])
  })

  test('in an item of a list is placed by the key of the list', () => {
    const problems = problemsOf(
      changed(
        'channel: C0123456789\n',
        'channel: C0123456789\n    chanel: x\n',
      ),
    )
    expect(problems).toMatchObject([
      {
        code: 'unknown_key',
        path: '/boards/0/chanel',
        message: '"chanel" is not a key of an item of "boards"',
        hint: 'Did you mean "channel"?',
      },
    ])
  })

  test('names the file that it stands in, and gets no hint when no key is near', () => {
    const problems = problemsOf(`${project}owner: alice\n`)
    expect(problems).toEqual([
      {
        level: 'error',
        code: 'unknown_key',
        file: 'project.yaml',
        path: '/owner',
        line: 51,
        column: 1,
        message: '"owner" is not a key of the project file',
      },
    ])
  })

  test('in the other files names that file', () => {
    const { problems } = parseDefinition({
      'project.yaml': project,
      'agents/planner.md':
        '---\nharness: { type: x }\nenvironment: e\nskils: []\n---\nPlan.\n',
      'environments/local.yaml': 'sandbox: docker\nimgae: node\n',
      'signals/labeled.yaml': 'connector: c\nevent: e\nstrat: plan\n',
    })
    expect(
      problems.map(({ file, message, hint }) => [file, message, hint]),
    ).toEqual([
      [
        'agents/planner.md',
        '"skils" is not a key of an agent file',
        'Did you mean "skills"?',
      ],
      [
        'environments/local.yaml',
        '"imgae" is not a key of an environment file',
        'Did you mean "image"?',
      ],
      [
        'signals/labeled.yaml',
        '"strat" is not a key of a signal file',
        'Did you mean "start"?',
      ],
    ])
  })
})
