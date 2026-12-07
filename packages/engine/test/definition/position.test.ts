import { describe, expect, test } from 'vitest'
import { parseDefinition } from '../../src/definition/parse.ts'
import { positionOf } from '../../src/definition/position.ts'
import { fixture } from '../helpers/fixtures.ts'

const plan = '/process/stages/planning/loop/stages/plan'

describe('the position of a path', () => {
  test('is the line and the column of the key that the path names', async () => {
    const files = await fixture('issue-to-pr')
    expect(positionOf(files, 'project.yaml', `${plan}/prompt`)).toEqual({
      line: 17,
      column: 13,
    })
  })

  test('that the file does not hold is the position of the nearest key above it', async () => {
    const files = await fixture('issue-to-pr')
    expect(positionOf(files, 'project.yaml', `${plan}/promt/x`)).toEqual({
      line: 15,
      column: 11,
    })
  })

  test.each([
    [
      'an entry of a list',
      '/process/stages/build/loop/stages/implement/artifacts/0/url',
      { line: 40, column: 17 },
    ],
    [
      'an entry of a list written in brackets',
      `${plan}/result/required/0`,
      { line: 20, column: 26 },
    ],
    [
      'the first entry of `needs: plan`, which holds a text and no list',
      '/process/stages/planning/loop/stages/plan_approval/needs/0',
      { line: 24, column: 13 },
    ],
  ])('of %s is found in the list', async (_, path, position) => {
    const files = await fixture('issue-to-pr')
    expect(positionOf(files, 'project.yaml', path)).toEqual(position)
  })

  test.each([
    ['/', '/'],
    ['a key that the file does not hold at its top', '/packs'],
  ])('of %s is line 1, column 1', async (_, path) => {
    const files = await fixture('issue-to-pr')
    expect(positionOf(files, 'project.yaml', path)).toEqual({
      line: 1,
      column: 1,
    })
  })

  test('in a file that the map does not hold is nothing', async () => {
    const files = await fixture('issue-to-pr')
    expect(positionOf(files, 'agents/reviewer.md', '/')).toBeUndefined()
    expect(positionOf(files, 'toString', '/')).toBeUndefined()
    expect(positionOf(files, '__proto__', '/')).toBeUndefined()
  })
})

describe('a problem of a definition', () => {
  // The fixture with the text of one file changed.
  async function example(file: string, from: string, to: string) {
    const files = await fixture('issue-to-pr')
    const text = files[file] ?? ''
    if (!text.includes(from)) throw new Error(`${file} has no ${from}`)
    return { ...files, [file]: text.replace(from, to) }
  }

  test('has the line and the column of the key that its path names', async () => {
    const { problems } = parseDefinition(
      await example(
        'project.yaml',
        'agent: planner\n',
        'agent: planner\n            promt: x\n',
      ),
    )
    expect(problems).toMatchObject([
      { file: 'project.yaml', path: `${plan}/promt`, line: 17, column: 13 },
    ])
  })

  test('about a key that the file does not hold is at the nearest key above it', async () => {
    const { problems } = parseDefinition(
      await example(
        'project.yaml',
        '            prompt: Read the issue. Write a short plan. Ask if anything is unclear. Do not edit code.\n',
        '',
      ),
    )
    expect(problems).toMatchObject([
      { file: 'project.yaml', path: `${plan}/prompt`, line: 15, column: 11 },
    ])
  })

  test('in the front matter of an agent file counts the lines from the top of the file', async () => {
    const { problems } = parseDefinition(
      await example(
        'agents/planner.md',
        'environment: docker-node\n',
        'environment: docker-node\ncolour: blue\n',
      ),
    )
    expect(problems).toMatchObject([
      { file: 'agents/planner.md', path: '/colour', line: 4, column: 1 },
    ])
  })

  test('with a tag is at the key of the tagged value', async () => {
    const { problems } = parseDefinition(
      await example(
        'environments/docker-node.yaml',
        'sandbox: docker\n',
        'sandbox: !custom docker\n',
      ),
    )
    expect(problems).toMatchObject([
      {
        code: 'yaml_tag',
        file: 'environments/docker-node.yaml',
        path: '/sandbox',
        line: 1,
        column: 1,
      },
    ])
  })

  test('about a file that the map does not hold has no position', async () => {
    const files: Record<string, string> = await fixture('issue-to-pr')
    delete files['project.yaml']
    const { problems } = parseDefinition(files)
    expect(problems).toHaveLength(1)
    expect(problems[0]).not.toHaveProperty('line')
    expect(problems[0]).not.toHaveProperty('column')
  })
})

// Why 50,000: a file of 1 MB holds about as many keys. A lookup that scans
// every key of a map for each problem takes minutes for them.
test('a file of 50,000 unknown keys gives each its position in time', async () => {
  const files = await fixture('issue-to-pr')
  const keys = Array.from({ length: 50_000 }, (_, index) => `k${index}: 1`)
  const project = `${files['project.yaml']}${keys.join('\n')}\n`
  const lines = project.split('\n').length - 1
  const { problems } = parseDefinition({ ...files, 'project.yaml': project })
  expect(problems).toHaveLength(50_000)
  expect(problems.at(-1)).toEqual(
    expect.objectContaining({
      code: 'unknown_key',
      path: '/k49999',
      line: lines,
      column: 1,
    }),
  )
}, 20_000)

describe('the position of a path in an agent file', () => {
  const agent = `---
harness:
  type: claude-code
  modle: x
environment: docker-node
---
You plan.
---
modle: y
`

  test('counts the lines from the top of the file', () => {
    const files = { 'agents/planner.md': agent }
    expect(positionOf(files, 'agents/planner.md', '/harness/modle')).toEqual({
      line: 4,
      column: 3,
    })
    expect(positionOf(files, 'agents/planner.md', '/environment')).toEqual({
      line: 5,
      column: 1,
    })
  })

  test('is found in the front matter only', () => {
    const files = { 'agents/planner.md': agent }
    expect(positionOf(files, 'agents/planner.md', '/modle')).toEqual({
      line: 1,
      column: 1,
    })
  })

  test('without front matter is line 1, column 1', () => {
    const files = {
      'agents/planner.md': '# The planner\n\nenvironment: docker-node\n',
    }
    expect(positionOf(files, 'agents/planner.md', '/environment')).toEqual({
      line: 1,
      column: 1,
    })
  })
})
