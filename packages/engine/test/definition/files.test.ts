import { describe, expect, test } from 'vitest'
import { parseDefinition } from '../../src/definition/parse.ts'
import { fixture } from '../helpers/fixtures.ts'

describe('the example', () => {
  test('is read from its folder, file by file', async () => {
    const files = await fixture('issue-to-pr')
    expect(Object.keys(files).sort()).toEqual([
      'agents/builder.md',
      'agents/planner.md',
      'environments/docker-node.yaml',
      'project.yaml',
      'signals/labeled-issue.yaml',
    ])
  })

  test('parses as a whole without problems', async () => {
    const { definition, problems } = parseDefinition(
      await fixture('issue-to-pr'),
    )
    expect(problems).toEqual([])
    expect(definition?.project.name).toBe('issue-to-pr')
    expect(Object.keys(definition?.agents ?? {}).sort()).toEqual([
      'builder',
      'planner',
    ])
    expect(Object.keys(definition?.environments ?? {})).toEqual(['docker-node'])
    expect(Object.keys(definition?.signals ?? {})).toEqual(['labeled-issue'])
    expect(definition?.skills).toEqual({})
  })
})

// The fixture with the text of one file replaced or added.
async function example(changes: Record<string, string | undefined> = {}) {
  const files: Record<string, string | undefined> = {
    ...(await fixture('issue-to-pr')),
    ...changes,
  }
  return Object.fromEntries(
    Object.entries(files).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  )
}

describe('an agent file', () => {
  test('has front matter as its configuration and a body as its instructions', async () => {
    const { definition, problems } = parseDefinition(await example())
    expect(problems).toEqual([])
    expect(definition?.agents.planner).toEqual({
      harness: {
        type: 'claude-code',
        model: 'claude-sonnet-5-5',
        auth: 'ANTHROPIC_API_KEY',
      },
      environment: 'docker-node',
      budget: { duration: 45 * minute, tokens: 2_000_000 },
      permissions: [
        { kind: 'execute', match: 'git push --force*', decision: 'deny' },
      ],
      skills: [],
      secrets: [],
      instructions: 'You plan changes for the acme/api repository.\n',
    })
  })

  test('is read with every key that it takes', async () => {
    const { definition, problems } = parseDefinition(
      await example({
        'agents/planner.md': `---
harness: { type: codex }
environment: docker-node
permissions:
  - { kind: "*", match: "*", decision: ask }
skills: [grilling, tdd@stable]
secrets: [GH_TOKEN]
---
You plan.
---
This line is part of the instructions.
`,
      }),
    )
    expect(problems).toEqual([])
    expect(definition?.agents.planner).toEqual({
      harness: { type: 'codex' },
      environment: 'docker-node',
      budget: {},
      permissions: [{ kind: '*', match: '*', decision: 'ask' }],
      skills: ['grilling', 'tdd@stable'],
      secrets: ['GH_TOKEN'],
      instructions: 'You plan.\n---\nThis line is part of the instructions.\n',
    })
  })
})

describe('an agent file without front matter', () => {
  test.each([
    ['no line "---"', 'You plan.\n'],
    ['no closing line "---"', '---\nenvironment: docker-node\nYou plan.\n'],
    [
      'text before the first line "---"',
      'You plan.\n---\nenvironment: x\n---\n',
    ],
  ])(
    'with %s is one problem at the file, and the file is not checked',
    async (_, text) => {
      const { definition, problems } = parseDefinition(
        await example({ 'agents/planner.md': text }),
      )
      expect(problems).toMatchObject([
        {
          level: 'error',
          code: 'front_matter',
          file: 'agents/planner.md',
          path: '/',
        },
        {
          level: 'unchecked',
          code: 'file_unchecked',
          file: 'agents/planner.md',
          path: '/',
        },
      ])
      expect(definition).toBeUndefined()
    },
  )
})

describe('an environment file', () => {
  test('is read with its sandbox, image, secrets and commands', async () => {
    const { definition } = parseDefinition(await example())
    expect(definition?.environments['docker-node']).toEqual({
      sandbox: 'docker',
      image: 'node:24',
      secrets: ['GITHUB_TOKEN'],
      setup: [
        'git clone "https://x-access-token:$GITHUB_TOKEN@github.com/acme/api.git" .',
        'npm ci',
      ],
      start: [
        'git fetch origin',
        'git checkout "task/$NIGEL_TASK_ID" 2>/dev/null || git checkout -b "task/$NIGEL_TASK_ID"',
      ],
      env: {},
    })
  })

  test('holds env as text and warm as a duration', async () => {
    const { definition, problems } = parseDefinition(
      await example({
        'environments/local.yaml': `sandbox: local
env: { LANG: en, PORT: "8080" }
warm: 30m
`,
      }),
    )
    expect(problems).toEqual([])
    expect(definition?.environments.local).toEqual({
      sandbox: 'local',
      secrets: [],
      setup: [],
      start: [],
      env: { LANG: 'en', PORT: '8080' },
      warm: 30 * minute,
    })
  })

  test('refuses a warm period that is no duration and a value of env that is a number', async () => {
    const { problems } = parseDefinition(
      await example({
        'environments/local.yaml':
          'sandbox: local\nenv: { PORT: 8080 }\nwarm: soon\n',
      }),
    )
    expect(filesCodesAndPaths(problems)).toEqual([
      ['environments/local.yaml', 'schema', '/env/PORT'],
      ['environments/local.yaml', 'schema', '/warm'],
    ])
  })
})

describe('a signal file', () => {
  test('is read with its connector, event, filter and start', async () => {
    const { definition } = parseDefinition(await example())
    expect(definition?.signals['labeled-issue']).toEqual({
      connector: 'github',
      event: 'issue.labeled',
      filter: { repo: ['acme/api'], label: ['agent'] },
      start: 'planning',
    })
  })
})

describe('a result that is a name', () => {
  // The example with one more stage, a review inside the loop `build`, whose
  // result is the given text.
  async function withReview(result: string, schemas = reviewSchema) {
    const files = await example()
    return parseDefinition({
      ...files,
      'project.yaml': (files['project.yaml'] ?? '').replace(
        '          check:\n',
        `          review:
            needs: implement
            agent: builder
            prompt: Review the change.
            result: ${result}
          check:
`,
      ),
      ...schemas,
    })
  }
  const reviewSchema = {
    'schemas/review.yaml': `type: object
required: [findings]
properties:
  findings: { type: array, items: { type: string } }
`,
  }
  const review = '/process/stages/build/loop/stages/review'

  test('is replaced by the schema of the file of that name', async () => {
    const { definition, problems } = await withReview('review')
    expect(problems).toEqual([])
    expect(definition?.project.process.stages.build).toMatchObject({
      loop: {
        stages: {
          review: {
            kind: 'agent',
            result: {
              type: 'object',
              required: ['findings'],
              properties: {
                findings: { type: 'array', items: { type: 'string' } },
              },
            },
          },
        },
      },
    })
  })

  test('of an action stage is replaced in the same way', async () => {
    const files = await example(reviewSchema)
    const { definition, problems } = parseDefinition({
      ...files,
      'project.yaml': (files['project.yaml'] ?? '').replace(
        'run: npm test\n',
        'run: npm test\n            result: review\n',
      ),
    })
    expect(problems).toEqual([])
    expect(definition?.project.process.stages.build).toMatchObject({
      loop: {
        stages: { check: { kind: 'run', result: { required: ['findings'] } } },
      },
    })
  })

  test('that no file has is a problem at the path of result', async () => {
    const { definition, problems } = await withReview('reviews')
    expect(problems).toMatchObject([
      {
        level: 'error',
        code: 'unknown_schema',
        file: 'project.yaml',
        path: `${review}/result`,
      },
    ])
    expect(definition).toBeUndefined()
  })

  // Why: these names are properties of every object of JavaScript.
  test.each(['__proto__', 'constructor', 'toString'])(
    'that no file has is a problem also when it is %s',
    async (name) => {
      const { definition, problems } = await withReview(name)
      expect(problems).toMatchObject([
        {
          code: 'unknown_schema',
          path: `${review}/result`,
          message: `no file schemas/${name}.yaml holds a schema of this name`,
        },
      ])
      expect(definition).toBeUndefined()
    },
  )

  test('of a file that holds no map is a problem of that file alone', async () => {
    const { problems } = await withReview('review', {
      'schemas/review.yaml': '- findings\n',
    })
    expect(filesCodesAndPaths(problems)).toEqual([
      ['schemas/review.yaml', 'schema', '/'],
    ])
  })
})

describe('a key that its file does not have', () => {
  test.each([
    'project.yaml',
    'environments/docker-node.yaml',
    'signals/labeled-issue.yaml',
  ])('is an unknown key with the name of the file %s', async (file) => {
    const files = await example()
    const { definition, problems } = parseDefinition({
      ...files,
      [file]: `${files[file]}colour: blue\n`,
    })
    expect(problems).toMatchObject([
      { level: 'error', code: 'unknown_key', file, path: '/colour' },
    ])
    expect(definition).toBeUndefined()
  })

  test('is an unknown key in the front matter of an agent file', async () => {
    const files = await example()
    const { problems } = parseDefinition({
      ...files,
      'agents/planner.md': (files['agents/planner.md'] ?? '').replace(
        'environment: docker-node\n',
        'environment: docker-node\ncolour: blue\n',
      ),
    })
    expect(problems).toMatchObject([
      {
        level: 'error',
        code: 'unknown_key',
        file: 'agents/planner.md',
        path: '/colour',
      },
    ])
  })
})

describe('a YAML text of another file that is not plain data', () => {
  const tag = (file: string, path: string, line: number) => ({
    level: 'error',
    code: 'yaml_tag',
    file,
    path,
    line,
    column: 1,
    message:
      'a value that starts with "!" must stand in quotes, as in when: "!result.ok"',
  })
  const colour = (file: string, line: number) => ({
    level: 'error',
    code: 'unknown_key',
    file,
    path: '/colour',
    line,
    column: 1,
    message: expect.stringContaining('"colour" is not a key of'),
  })
  const twice = (file: string, key: string, line: number) => ({
    level: 'error',
    code: 'yaml_duplicate_key',
    file,
    path: `/${key}`,
    message: `"${key}" comes twice in this map; a key stands once`,
    line,
    column: 1,
  })

  test.each([
    [
      'a tag',
      'image: node:24\n',
      'image: !custom node:24\ncolour: blue\n',
      [
        tag('environments/docker-node.yaml', '/image', 2),
        colour('environments/docker-node.yaml', 3),
      ],
    ],
    [
      'a key that comes twice',
      'sandbox: docker\n',
      'sandbox: docker\nsandbox: docker\ncolour: blue\n',
      [
        twice('environments/docker-node.yaml', 'sandbox', 2),
        colour('environments/docker-node.yaml', 3),
      ],
    ],
  ])(
    'with %s in an environment file costs the value of that key, with the name of the file, and the rest is read',
    async (_, from, to, expected) => {
      const files = await example()
      const { definition, problems } = parseDefinition({
        ...files,
        'environments/docker-node.yaml': (
          files['environments/docker-node.yaml'] ?? ''
        ).replace(from, to),
      })
      expect(problems).toEqual(expected)
      expect(definition).toBeUndefined()
    },
  )

  test.each([
    [
      'a tag',
      'environment: docker-node\n',
      'environment: !custom docker-node\ncolour: blue\n',
      [
        tag('agents/planner.md', '/environment', 3),
        colour('agents/planner.md', 4),
      ],
    ],
    [
      'a key that comes twice',
      'environment: docker-node\n',
      'environment: docker-node\nenvironment: docker-node\ncolour: blue\n',
      [
        twice('agents/planner.md', 'environment', 4),
        colour('agents/planner.md', 5),
      ],
    ],
  ])(
    'with %s in the front matter of an agent file costs the value of that key, with the name of the file, and the rest is read',
    async (_, from, to, expected) => {
      const files = await example()
      const { definition, problems } = parseDefinition({
        ...files,
        'agents/planner.md': (files['agents/planner.md'] ?? '').replace(
          from,
          to,
        ),
      })
      expect(problems).toEqual(expected)
      expect(definition).toBeUndefined()
    },
  )
})

describe('an agent file that starts with a byte-order mark', () => {
  test('is read like the same file without it', async () => {
    const files = await example()
    const { definition, problems } = parseDefinition({
      ...files,
      'agents/planner.md': `\uFEFF${files['agents/planner.md']}`,
    })
    expect(problems).toEqual([])
    expect(definition?.agents.planner).toEqual(
      parseDefinition(files).definition?.agents.planner,
    )
  })
})

describe('a definition without project.yaml', () => {
  test('is one problem, and no definition is returned', async () => {
    const { definition, problems } = parseDefinition(
      await example({ 'project.yaml': undefined }),
    )
    expect(problems).toMatchObject([
      {
        level: 'error',
        code: 'project_missing',
        file: 'project.yaml',
        path: '/',
      },
    ])
    expect(definition).toBeUndefined()
  })
})

describe('a skill', () => {
  test('keeps its files by their path inside the skill', async () => {
    const { definition, problems } = parseDefinition(
      await example({
        'skills/grilling/SKILL.md': '---\nname: grilling\n---\nAsk.\n',
        'skills/grilling/reference/questions.md': 'Why?\n',
        'skills/tdd/SKILL.md': 'Test first.\n',
      }),
    )
    expect(problems).toEqual([])
    expect(definition?.skills).toEqual({
      grilling: {
        'SKILL.md': '---\nname: grilling\n---\nAsk.\n',
        'reference/questions.md': 'Why?\n',
      },
      tdd: { 'SKILL.md': 'Test first.\n' },
    })
  })

  test.each(['__proto__', 'toString'])(
    'named %s gets the rule of a name',
    async (name) => {
      const { definition, problems } = parseDefinition(
        await example({ [`skills/${name}/SKILL.md`]: 'Ask.\n' }),
      )
      expect(problems).toMatchObject([
        { code: 'name_form', file: `skills/${name}`, path: '/' },
      ])
      expect(definition).toBeUndefined()
    },
  )

  test('named constructor is kept as any other skill', async () => {
    const { definition, problems } = parseDefinition(
      await example({ 'skills/constructor/SKILL.md': 'Ask.\n' }),
    )
    expect(problems).toEqual([])
    expect(definition?.skills).toEqual({
      constructor: { 'SKILL.md': 'Ask.\n' },
    })
    expect(Object.hasOwn(definition?.skills ?? {}, 'constructor')).toBe(true)
  })
})

// The file, the code and the path of each problem, sorted.
function filesCodesAndPaths(
  problems: ReadonlyArray<{
    readonly file?: string
    readonly code: string
    readonly path: string
  }>,
) {
  return problems
    .map(({ file, code, path }) => [file, code, path])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
}

const minute = 60_000
