import { describe, expect, test } from 'vitest'
import {
  type Problem,
  problemCodePattern,
} from '../../src/definition/problem.ts'
import { validateDefinition } from '../../src/definition/validate.ts'
import { changed } from '../helpers/changed.ts'
import { fixture } from '../helpers/fixtures.ts'

// A definition is validated as a whole: the parser and the cross-checks in
// one pass, with every problem at its place.

// Each problem as its level, code, file and path, sorted.
function found(
  problems: ReadonlyArray<{
    readonly level: string
    readonly code: string
    readonly file?: string
    readonly path: string
  }>,
) {
  return problems
    .map(({ level, code, file, path }) => `${level} ${code} ${file} ${path}`)
    .sort()
}

// The definition validated, with the problems that the change brought: a
// problem that the example has as well, at the same file and path, is left
// out, so that a test names only what its change caused.
async function changeOnly(files: Record<string, string>) {
  const key = ({ level, code, file, path }: Problem) =>
    `${level} ${code} ${file} ${path}`
  const example = validateDefinition(await fixture('issue-to-pr'))
  const known = new Set(example.problems.map(key))
  const validated = validateDefinition(files)
  return {
    ...validated,
    problems: validated.problems.filter((problem) => !known.has(key(problem))),
  }
}

const stages = '/process/stages'
const plan = `${stages}/planning/loop/stages/plan`
const check = `${stages}/build/loop/stages/check`

test('workspace permissions require an exact relative edit path', async () => {
  const invalid = [
    '../report',
    'a/../report',
    './report',
    '/report',
    'a//b',
    '*.json',
    'a?',
    '[ab]',
    'C:/report',
    'a\\b',
  ]
  const files = await changed(
    'agents/planner.md',
    'permissions:',
    [
      'permissions:',
      ...invalid.map(
        (match) =>
          `  - { kind: edit, workspace: true, match: '${match}', decision: allow }`,
      ),
      '  - { kind: execute, workspace: true, match: report, decision: allow }',
      '  - { kind: edit, workspace: true, match: report.json, decision: allow }',
      '  - { kind: edit, match: "*.json", decision: deny }',
    ].join('\n'),
  )
  const { problems } = await changeOnly(files)
  expect(found(problems)).toEqual(
    [
      ...invalid.map(
        (_, index) =>
          `error workspace_edit agents/planner.md /permissions/${index}/match`,
      ),
      `error workspace_edit agents/planner.md /permissions/${invalid.length}/kind`,
    ].sort(),
  )
})

test('reports invalid capabilities and stage overrides at their keys', async () => {
  const file = 'agents/planner.md'
  const files = await changed(
    file,
    'harness:',
    `capabilities:
  files: edit
  shell: "false"
  web: read
  delegation: on
  enforcement: strict
  profile: reviewer
harness:`,
  )
  const { problems } = await changeOnly(files)
  for (const [index, key] of [
    'files',
    'shell',
    'web',
    'delegation',
    'enforcement',
    'profile',
  ].entries()) {
    expect(problems).toContainEqual(
      expect.objectContaining({
        level: 'error',
        file,
        path: `/capabilities/${key}`,
        line: index + 3,
        column: 3,
      }),
    )
  }
  const override = await changed(
    'project.yaml',
    'agent: planner',
    'agent: planner\n            capabilities: {}',
  )
  expect((await changeOnly(override)).problems).toEqual([
    expect.objectContaining({
      level: 'error',
      code: 'unknown_key',
      file: 'project.yaml',
      path: `${plan}/capabilities`,
      line: 17,
      column: 13,
    }),
  ])
})

test('required delegation needs a qualified harness of the agent’s type', async () => {
  const policy = (choice: string) =>
    changed(
      'agents/planner.md',
      'harness:',
      `capabilities: { delegation: ${choice} }\nharness:`,
    )
  const required = await policy('required')
  expect(found((await changeOnly(required)).problems)).toEqual([
    'error delegation_unavailable agents/planner.md /capabilities/delegation',
  ])
  const deployment = { subAgents: ['claude-code'] }
  expect(validateDefinition(required, deployment).ok).toBe(true)
  expect(validateDefinition(await policy('always'), deployment).ok).toBe(false)
  expect(validateDefinition(await policy('auto')).ok).toBe(true)
})

describe('the files that a stage declares', () => {
  test('approved_by names an approval with files, even inside a loop', async () => {
    const files = await changed(
      'project.yaml',
      'agent: builder',
      `agent: builder
            files: [{ approved_by: plan_approval }, { approved_by: plan }, { approved_by: unknown }]`,
    )
    const errors = async () =>
      (await changeOnly(files)).problems.map((p) => [
        p.code,
        p.path.split('/').slice(-2).join('/'),
      ])
    expect(await errors()).toEqual(
      [0, 1, 2].map((i) => ['file_selector', `${i}/approved_by`]),
    )
    files['project.yaml'] = String(files['project.yaml']).replace(
      'timeout: 72h',
      'timeout: 72h, files: [cut]',
    )
    expect(await errors()).toEqual(
      [1, 2].map((i) => ['file_selector', `${i}/approved_by`]),
    )
  })

  test('an approval requires a nonempty list of valid selectors when files is present', async () => {
    const approval = async (files: string) =>
      changeOnly(
        await changed(
          'project.yaml',
          'timeout: 72h',
          `timeout: 72h, files: ${files}`,
        ),
      )
    const path = `${plan}_approval/approval/files`
    expect(found((await approval("['out/**', '../bad']")).problems)).toEqual([
      `error file_selector project.yaml ${path}/1`,
    ])
    expect((await approval('[]')).problems.map((p) => p.path)).toEqual([
      `${path}/0`,
    ])
  })

  test('checks selectors at the path, allowing only component and recursive stars', async () => {
    const { problems } = await changeOnly(
      await changed(
        'project.yaml',
        'agent: planner',
        `agent: planner
            files: ['**/*.wav', 'a*b*c', { path: 'out/**', optional: true }, '../a', 'a**', '***', { path: '/x', optional: true }, 'a?', '[ab]', '!no', '\${HOME}']`,
      ),
    )
    expect(problems.map(({ code, path }) => [code, path])).toEqual(
      ['3', '4', '5', '6/path', '7', '8', '9', '10'].map((index) => [
        'file_selector',
        `${plan}/files/${index}`,
      ]),
    )
  })

  test('checks each path at its key and names every declaration of a repeated path once', async () => {
    const full = 'é'.repeat(250)
    const paths = [
      '/a',
      'a/../b',
      'a//b',
      'a/',
      '',
      'a/./b',
      'C:/a',
      'a\\b',
      `${full}a`,
      full,
      'x',
      'x',
      'x',
      '/a',
    ]
    const validated = await changeOnly(
      await changed(
        'project.yaml',
        '- url: result.pr_url',
        paths
          .map((path) => `- file: ${JSON.stringify(path)}`)
          .join('\n              '),
      ),
    )
    const at = `${stages}/build/loop/stages/implement/artifacts`
    expect(validated.ok).toBe(false)
    expect(validated.problems).toMatchObject([
      ...paths.slice(0, 9).map((_, index) => ({
        code: 'file_path',
        path: `${at}/${index}/file`,
        line: 40 + index,
        column: 17,
      })),
      { code: 'file_path', path: `${at}/13/file` },
      {
        code: 'file_twice',
        path: `${at}/13/file`,
        message: expect.stringMatching(/"\/a".*1 and 14/u),
      },
      {
        code: 'file_twice',
        path: `${at}/11/file`,
        message: expect.stringMatching(/"x".*11, 12 and 13/u),
      },
    ])
  })
})

describe('the example issue-to-pr', () => {
  test('is valid, has no error and gives its definition', async () => {
    const validated = validateDefinition(await fixture('issue-to-pr'))
    expect(validated.ok).toBe(true)
    expect(validated.problems.filter(({ level }) => level === 'error')).toEqual(
      [],
    )
    expect(validated.definition?.project.name).toBe('issue-to-pr')
  })
})

describe('the agent of an agent stage inside a loop', () => {
  test('that names no file under agents/ is unknown_agent at the key, with the nearest name', async () => {
    const validated = await changeOnly(
      await changed(
        'project.yaml',
        '            agent: planner\n',
        '            agent: plnner\n',
      ),
    )
    expect(validated.ok).toBe(false)
    expect(validated.definition).toBeUndefined()
    expect(validated.problems).toEqual([
      {
        level: 'error',
        code: 'unknown_agent',
        file: 'project.yaml',
        path: `${plan}/agent`,
        line: 16,
        column: 13,
        message: 'the agent "plnner" has no file agents/plnner.md',
        hint: 'Did you mean "planner"?',
      },
    ])
  })
})

describe('the agent of an agent stage', () => {
  test('at the top of the process that names no file is unknown_agent', async () => {
    const validated = await changeOnly(
      await changed(
        'project.yaml',
        '      passes: result.payload.merged\n',
        '      passes: result.payload.merged\n    review:\n      needs: merged\n      agent: reviewer\n      prompt: Review the change.\n',
      ),
    )
    expect(validated.problems).toMatchObject([
      {
        level: 'error',
        code: 'unknown_agent',
        file: 'project.yaml',
        path: `${stages}/review/agent`,
        message: 'the agent "reviewer" has no file agents/reviewer.md',
      },
    ])
    expect(validated.problems[0]?.hint).toBeUndefined()
  })

  test('whose file could not be read is no unknown_agent', async () => {
    const validated = await changeOnly(
      await changed('agents/planner.md', '---\nharness', 'harness'),
    )
    expect(found(validated.problems)).toEqual([
      'error front_matter agents/planner.md /',
      'unchecked file_unchecked agents/planner.md /',
    ])
  })

  test('that is not read is no unknown_agent', async () => {
    const validated = await changeOnly(
      await changed(
        'project.yaml',
        '            agent: planner\n',
        '            agent: [planner]\n',
      ),
    )
    expect(validated.problems.map(({ code }) => code)).not.toContain(
      'unknown_agent',
    )
    expect(validated.ok).toBe(false)
  })
})

describe('an environment', () => {
  test('of an action stage that names no file is unknown_environment, with the nearest name', async () => {
    const validated = await changeOnly(
      await changed(
        'project.yaml',
        '            environment: docker-node\n',
        '            environment: docker-nod\n',
      ),
    )
    expect(validated.problems).toEqual([
      {
        level: 'error',
        code: 'unknown_environment',
        file: 'project.yaml',
        path: `${check}/environment`,
        line: 44,
        column: 13,
        message:
          'the environment "docker-nod" has no file environments/docker-nod.yaml',
        hint: 'Did you mean "docker-node"?',
      },
    ])
  })

  test('of an agent file that names no file is unknown_environment', async () => {
    const validated = await changeOnly(
      await changed(
        'agents/builder.md',
        'environment: docker-node',
        'environment: dockr-node',
      ),
    )
    expect(validated.problems).toEqual([
      {
        level: 'error',
        code: 'unknown_environment',
        file: 'agents/builder.md',
        path: '/environment',
        line: 3,
        column: 1,
        message:
          'the environment "dockr-node" has no file environments/dockr-node.yaml',
        hint: 'Did you mean "docker-node"?',
      },
    ])
  })

  test('missing from an action stage is missing_key and no unknown_environment', async () => {
    const validated = await changeOnly(
      await changed(
        'project.yaml',
        '            environment: docker-node\n',
        '',
      ),
    )
    expect(found(validated.problems)).toEqual([
      `error missing_key project.yaml ${check}/environment`,
    ])
  })
})

describe('a skill', () => {
  const skill = { 'skills/tdd/SKILL.md': '# Test first\n' }

  test('of an agent file that is a folder with SKILL.md is no problem', async () => {
    const validated = await changeOnly(
      await changed(
        'agents/builder.md',
        'environment: docker-node\n',
        'environment: docker-node\nskills: [tdd]\n',
        skill,
      ),
    )
    expect(validated.problems.filter(({ level }) => level === 'error')).toEqual(
      [],
    )
  })

  test('of an agent file that is no folder is unknown_skill, with the nearest name', async () => {
    const validated = await changeOnly(
      await changed(
        'agents/builder.md',
        'environment: docker-node\n',
        'environment: docker-node\nskills: [tdd, tddd]\n',
        skill,
      ),
    )
    expect(validated.problems).toEqual([
      {
        level: 'error',
        code: 'unknown_skill',
        file: 'agents/builder.md',
        path: '/skills/1',
        line: 4,
        column: 15,
        message: 'the skill "tddd" has no folder skills/tddd',
        hint: 'Did you mean "tdd"?',
      },
    ])
  })

  test('of a stage that is a folder without SKILL.md is unknown_skill', async () => {
    const validated = await changeOnly(
      await changed(
        'project.yaml',
        '            agent: builder\n',
        '            agent: builder\n            skills: [tdd]\n',
        { 'skills/tdd/README.md': '# Test first\n' },
      ),
    )
    expect(found(validated.problems)).toEqual([
      `error unknown_skill project.yaml ${stages}/build/loop/stages/implement/skills/0`,
    ])
    expect(validated.problems[0]?.message).toBe(
      'the skill "tdd" has no file skills/tdd/SKILL.md',
    )
  })

  test('with a label is later_milestone with 0.3 and the skill registry', async () => {
    const validated = await changeOnly(
      await changed(
        'agents/planner.md',
        'environment: docker-node\n',
        'environment: docker-node\nskills: [tdd@stable]\n',
        skill,
      ),
    )
    expect(validated.problems).toEqual([
      {
        level: 'error',
        code: 'later_milestone',
        file: 'agents/planner.md',
        path: '/skills/0',
        line: 4,
        column: 10,
        message:
          '"tdd@stable" comes with 0.3 (the skill registry). 0.1 does not accept it.',
      },
    ])
  })
})

describe('one run', () => {
  test('reports an unknown key and an agent that no file has in one file', async () => {
    const validated = await changeOnly(
      await changed(
        'project.yaml',
        'name: issue-to-pr\n',
        'name: issue-to-pr\ncolour: blue\n',
      ).then((files) => ({
        ...files,
        'project.yaml': (files['project.yaml'] ?? '').replace(
          'agent: planner',
          'agent: plnner',
        ),
      })),
    )
    expect(found(validated.problems)).toEqual([
      `error unknown_agent project.yaml ${plan}/agent`,
      'error unknown_key project.yaml /colour',
    ])
    expect(validated.ok).toBe(false)
    expect(validated.definition).toBeUndefined()
  })

  test('gives every problem a code of the form of a code, and a position', async () => {
    const validated = validateDefinition(
      await changed(
        'agents/builder.md',
        'environment: docker-node\n',
        'environment: dockr\nskills: [x@1, y]\ncolour: blue\n',
      ),
    )
    expect(validated.problems.length).toBeGreaterThan(3)
    for (const problem of validated.problems) {
      expect(problem.code).toMatch(problemCodePattern)
      expect(problem.line).toBeGreaterThanOrEqual(1)
      expect(problem.column).toBeGreaterThanOrEqual(1)
    }
  })
})
