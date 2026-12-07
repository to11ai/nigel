import { describe, expect, test } from 'vitest'
import { problemCodePattern } from '../../src/definition/problem.ts'
import { validateDefinition } from '../../src/definition/validate.ts'
import { fixture } from '../helpers/fixtures.ts'

// A definition is validated as a whole: the parser and the cross-checks in
// one pass, with every problem at its place.

// The example with one text of one file replaced by another, and with files
// added or taken away (`undefined`).
async function changed(
  file: string,
  from: string,
  to: string,
  more: Record<string, string | undefined> = {},
) {
  const files: Record<string, string | undefined> = {
    ...(await fixture('issue-to-pr')),
  }
  const text = files[file]
  if (text === undefined || !text.includes(from)) {
    throw new Error(`${file} of the fixture has no ${from}`)
  }
  files[file] = text.replace(from, to)
  Object.assign(files, more)
  return Object.fromEntries(
    Object.entries(files).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  )
}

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

const stages = '/process/stages'
const plan = `${stages}/planning/loop/stages/plan`
const check = `${stages}/build/loop/stages/check`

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
    const validated = validateDefinition(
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
    const validated = validateDefinition(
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
    const validated = validateDefinition(
      await changed('agents/planner.md', '---\nharness', 'harness'),
    )
    expect(found(validated.problems)).toEqual([
      'error front_matter agents/planner.md /',
      'unchecked file_unchecked agents/planner.md /',
    ])
  })

  test('that is not read is no unknown_agent', async () => {
    const validated = validateDefinition(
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
    const validated = validateDefinition(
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
    const validated = validateDefinition(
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
    const validated = validateDefinition(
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
    const validated = validateDefinition(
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
    const validated = validateDefinition(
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
    const validated = validateDefinition(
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
    const validated = validateDefinition(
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
    const validated = validateDefinition(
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
