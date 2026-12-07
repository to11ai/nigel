import { describe, expect, test } from 'vitest'
import { validateDefinition } from '../../src/definition/validate.ts'
import { fixture } from '../helpers/fixtures.ts'

// Each expression of a definition parses and keeps its limits on size and
// depth. An expression that does not is an error with the code `expression`
// at the key that holds it.

// The example with one text of project.yaml replaced by another.
async function changed(from: string, to: string) {
  const files = { ...(await fixture('issue-to-pr')) }
  const text = files['project.yaml']
  if (text === undefined || !text.includes(from)) {
    throw new Error(`project.yaml of the fixture has no ${from}`)
  }
  files['project.yaml'] = text.replace(from, to)
  return files
}

// The problems with the code `expression`.
function expressionProblems(files: Readonly<Record<string, string>>) {
  const validated = validateDefinition(files)
  const found = validated.problems.filter(({ code }) => code === 'expression')
  return { validated, found }
}

const stages = '/process/stages'
const implement = `${stages}/build/loop/stages/implement`
const check = `${stages}/build/loop/stages/check`

describe('an expression that does not parse', () => {
  test('in when is an error at its key, with the message of the parser', async () => {
    const { validated, found } = expressionProblems(
      await changed(
        '            needs: implement\n',
        '            needs: implement\n            when: "task.visits.check <"\n',
      ),
    )
    expect(validated.ok).toBe(false)
    expect(validated.definition).toBeUndefined()
    expect(found).toEqual([
      {
        level: 'error',
        code: 'expression',
        file: 'project.yaml',
        path: `${check}/when`,
        line: 43,
        column: 13,
        message: expect.stringContaining('Unexpected token: EOF'),
      },
    ])
  })

  test.each([
    [
      'passes',
      '      passes: result.payload.merged\n',
      '      passes: result.payload.merged &&\n',
      `${stages}/merged/passes`,
    ],
    [
      'stops',
      '              - url: result.pr_url\n',
      '              - url: result.pr_url\n            stops: result.stuck ==\n',
      `${implement}/stops`,
    ],
    [
      'a value of with',
      '              - url: result.pr_url\n',
      '              - url: result.pr_url\n            with: { PLAN: "task.results.plan.plan +" }\n',
      `${implement}/with/PLAN`,
    ],
    [
      'the url of an artifact',
      '              - url: result.pr_url\n',
      '              - url: result.pr_url)\n',
      `${implement}/artifacts/0/url`,
    ],
    [
      'the document of an artifact',
      '              - url: result.pr_url\n',
      '              - url: result.pr_url\n              - { document: "result.(", title: Report }\n',
      `${implement}/artifacts/1/document`,
    ],
  ])('in %s is an error at its key', async (_, from, to, path) => {
    const { found } = expressionProblems(await changed(from, to))
    expect(found.map((problem) => [problem.level, problem.path])).toEqual([
      ['error', path],
    ])
  })

  test('in a with key that needs escaping names the key in the path', async () => {
    const { found } = expressionProblems(
      await changed(
        '              - url: result.pr_url\n',
        '              - url: result.pr_url\n            with: { "A/B": "(" }\n',
      ),
    )
    expect(found.map(({ path }) => path)).toEqual([`${implement}/with/A~1B`])
  })

  test('leaves the other expressions of the stage checked', async () => {
    const { found } = expressionProblems(
      await changed(
        '            needs: implement\n',
        '            needs: implement\n            when: "("\n            passes: "result.ok &&"\n',
      ),
    )
    expect(found.map(({ path }) => path)).toEqual([
      `${check}/when`,
      `${check}/passes`,
    ])
  })
})

describe('the expressions of the example issue-to-pr', () => {
  test('parse and keep their limits', async () => {
    const { validated, found } = expressionProblems(
      await fixture('issue-to-pr'),
    )
    expect(found).toEqual([])
    expect(validated.ok).toBe(true)
  })
})

describe('the size of an expression', () => {
  // `true || true` with spaces between, of exactly that many characters.
  const ofLength = (length: number) => `true ||${' '.repeat(length - 11)}true`

  test('2,000 characters are taken', async () => {
    const { found } = expressionProblems(
      await changed(
        '            needs: implement\n',
        `            needs: implement\n            when: "${ofLength(2_000)}"\n`,
      ),
    )
    expect(found).toEqual([])
  })

  test('2,001 characters are refused with expression, and the message names the limit', async () => {
    const { found } = expressionProblems(
      await changed(
        '            needs: implement\n',
        `            needs: implement\n            when: "${ofLength(2_001)}"\n`,
      ),
    )
    expect(found).toEqual([
      expect.objectContaining({
        level: 'error',
        code: 'expression',
        path: `${check}/when`,
        message: expect.stringContaining('2,000 characters'),
      }),
    ])
  })
})

describe('the depth of an expression', () => {
  const nested = (levels: number) =>
    `${'('.repeat(levels)}true${')'.repeat(levels)}`

  test('32 levels are taken', async () => {
    const { found } = expressionProblems(
      await changed(
        '            needs: implement\n',
        `            needs: implement\n            when: "${nested(32)}"\n`,
      ),
    )
    expect(found).toEqual([])
  })

  test('33 levels are refused with expression, and the message names the limit', async () => {
    const { found } = expressionProblems(
      await changed(
        '            needs: implement\n',
        `            needs: implement\n            when: "${nested(33)}"\n`,
      ),
    )
    expect(found).toEqual([
      expect.objectContaining({
        level: 'error',
        code: 'expression',
        path: `${check}/when`,
        message: expect.stringContaining('32 levels'),
      }),
    ])
  })
})
