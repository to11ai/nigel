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

describe('matches in an expression', () => {
  // The example with a `when` on `check`, written in single quotes of YAML,
  // where a backslash is a backslash.
  const withWhen = (when: string) =>
    changed(
      '            needs: implement\n',
      `            needs: implement\n            when: '${when}'\n`,
    )

  test.each([
    ['matches(text, pattern)', 'matches(task.labels[0], "^area:")'],
    ['inside a macro', 'task.labels.exists(l, matches(l, "^area:"))'],
  ])('is taken: %s', async (_, when) => {
    const { found } = expressionProblems(await withWhen(when))
    expect(found).toEqual([])
  })

  test.each([
    [
      'the form of the library',
      'task.labels[0].matches("^area:")',
      'the form text.matches(pattern) runs on another pattern engine and is refused; write matches(text, pattern)',
    ],
    [
      'the form of the library inside a macro',
      'task.labels.exists(l, l.matches("^area:"))',
      'the form text.matches(pattern) runs on another pattern engine and is refused; write matches(text, pattern)',
    ],
    [
      'a pattern that is no literal',
      'matches(task.labels[0], task.labels[1])',
      'the pattern of matches is a literal text, such as matches(result.title, "^fix")',
    ],
    [
      'a pattern built with +',
      'matches(task.labels[0], "^area" + ":")',
      'the pattern of matches is a literal text, such as matches(result.title, "^fix")',
    ],
    [
      'a repetition inside a repetition',
      'matches(task.labels[0], "^(a+)+$")',
      'the pattern "^(a+)+$" of matches holds a repetition inside a repetition: a group that holds *, + or {n,} is itself followed by *, + or {n,}',
    ],
    [
      'a back-reference',
      'matches(task.labels[0], "(a)\\\\1")',
      'the pattern "(a)\\\\1" of matches holds a back-reference, which the pattern engine does not take',
    ],
    [
      'a back-reference after a control character, which the message escapes',
      'matches(task.labels[0], "\\x1b(a)\\\\1")',
      'the pattern "\\u001b(a)\\\\1" of matches holds a back-reference, which the pattern engine does not take',
    ],
    [
      'a look-ahead, with the message of the engine',
      'matches(task.labels[0], "a(?=b)")',
      'the pattern "a(?=b)" of matches is not taken by the pattern engine: error parsing regexp: invalid or unsupported Perl syntax: `(?=`',
    ],
  ])('refuses %s with expression at its key', async (_, when, message) => {
    const { validated, found } = expressionProblems(await withWhen(when))
    expect(validated.ok).toBe(false)
    expect(found).toEqual([
      {
        level: 'error',
        code: 'expression',
        file: 'project.yaml',
        path: `${check}/when`,
        line: 43,
        column: 13,
        message,
      },
    ])
  })

  describe('a repetition inside a repetition', () => {
    test.each([
      '(a+)+',
      '(?:a*)*',
      '(a{2,})+',
      '(a+){2,}',
      '((a+)b)*',
      '(a(b|c+))+',
      '(a+)+?',
      '(?P<x>[a-z]+)*',
    ])('is %s', async (pattern) => {
      const { found } = expressionProblems(
        await withWhen(`matches(task.labels[0], "${pattern}")`),
      )
      expect(found.map(({ message }) => message)).toEqual([
        expect.stringContaining('a repetition inside a repetition'),
      ])
    })

    test.each([
      ['a group with ? after it', '(a+)?'],
      ['a group with a count with an upper end after it', '(a+){1,3}'],
      ['a group with ? inside it', '(a?)+'],
      ['a group with a count with an upper end inside it', '(a{1,3})+'],
      ['a group of choices without a repetition', '^(a|aa)+$'],
      ['two repetitions one after the other', '(a+)(b+)'],
      ['an escaped + inside the group', '(\\\\+)+'],
      ['a + inside a class inside the group', '([+*])+'],
      ['a group inside a class', '[(a+)]+'],
    ])('is not %s', async (_, pattern) => {
      const { found } = expressionProblems(
        await withWhen(`matches(task.labels[0], "${pattern}")`),
      )
      expect(found).toEqual([])
    })
  })
})
