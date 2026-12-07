import { Schema } from 'effect'
import { describe, expect, test } from 'vitest'
import { parseDefinition } from '../../src/definition/parse.ts'
import { once, Problem } from '../../src/definition/problem.ts'

const problem = {
  level: 'error',
  file: 'project.yaml',
  path: '/name',
  message: 'expected text',
}

const decode = Schema.decodeUnknownResult(Problem)

describe('a problem', () => {
  test('of a parse is plain data that comes back the same from JSON', () => {
    const { problems } = parseDefinition({
      'project.yaml': 'schema: v1\nname: [acme]\nowner: alice\n',
    })
    expect(problems.length).toBe(4)
    const json = JSON.stringify(
      Schema.encodeSync(Schema.Array(Problem))(problems),
    )
    expect(
      Schema.decodeUnknownSync(Schema.Array(Problem))(JSON.parse(json)),
    ).toEqual(problems)
  })

  test.each(['schema', 'unknown_key', 'yaml_duplicate_key', 'limit'])(
    'takes the code %s',
    (code) => {
      expect(decode({ ...problem, code })._tag).toBe('Success')
    },
  )

  test.each([
    'Unknown_key',
    'unknown-key',
    'unknown__key',
    '_key',
    'key_',
    '1key',
    '',
  ])('refuses the code %j', (code) => {
    expect(decode({ ...problem, code })._tag).toBe('Failure')
  })

  test('has a level of error, warning or unchecked', () => {
    for (const level of ['error', 'warning', 'unchecked']) {
      expect(decode({ ...problem, code: 'schema', level })._tag).toBe('Success')
    }
    expect(decode({ ...problem, code: 'schema', level: 'fatal' })._tag).toBe(
      'Failure',
    )
  })
})

describe('once', () => {
  const unknownKey = {
    level: 'error',
    code: 'unknown_key',
    file: 'project.yaml',
    path: '/colour',
    message: '"colour" is not a key of a project',
  } as const

  test('reports the same file, path, code and message once', () => {
    expect(once([unknownKey, { ...unknownKey, line: 2, column: 1 }])).toEqual([
      unknownKey,
    ])
  })

  test('keeps two problems that differ in their code only', () => {
    const other = { ...unknownKey, code: 'later_milestone' }
    expect(once([unknownKey, other])).toEqual([unknownKey, other])
  })
})
