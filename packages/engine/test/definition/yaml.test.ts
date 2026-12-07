import { Result } from 'effect'
import { describe, expect, test } from 'vitest'
import { readYaml } from '../../src/definition/yaml.ts'

// A map with the key `k` on each of `levels` lines, each line one deeper
// than the one before, and `last` one deeper again.
function nested(levels: number, last: string): string {
  const lines = Array.from(
    { length: levels },
    (_, index) => `${' '.repeat(index)}k:`,
  )
  return `${[...lines, `${' '.repeat(levels)}${last}`].join('\n')}\n`
}

describe('reading one YAML text alone', () => {
  test('gives the value that the text holds', () => {
    expect(readYaml('cases/a.yaml', 'a: 1\nb: [x, "y"]\n')).toEqual(
      Result.succeed({ a: 1, b: ['x', 'y'] }),
    )
  })

  test('keeps on, yes, no and off as text, also under a directive of YAML 1.1', () => {
    const text = 'a: on\nb: yes\nc: no\nd: off\ne: true\n'
    const value = { a: 'on', b: 'yes', c: 'no', d: 'off', e: true }
    expect(readYaml('a.yaml', text)).toEqual(Result.succeed(value))
    expect(readYaml('a.yaml', `%YAML 1.1\n---\n${text}`)).toEqual(
      Result.succeed(value),
    )
  })

  test('reads Windows line endings and a byte-order mark, and counts columns without the mark', () => {
    expect(readYaml('a.yaml', '\uFEFFa: 1\r\nb:\r\n  c: x\r\n')).toEqual(
      Result.succeed({ a: 1, b: { c: 'x' } }),
    )
    expect(readYaml('a.yaml', '\uFEFF{ a: 1, a: 2 }\r\n')).toEqual(
      Result.fail([
        expect.objectContaining({
          code: 'yaml_duplicate_key',
          path: '/a',
          line: 1,
          column: 9,
        }),
      ]),
    )
    expect(readYaml('a.yaml', '\uFEFFa: 1\nb:\n\tc: x\n')).toEqual(
      Result.fail([
        expect.objectContaining({ code: 'yaml_syntax', line: 3, column: 1 }),
      ]),
    )
  })

  test.each([
    ['a tag that YAML knows', 'a: !!str 12\n', 'yaml_tag', '/a', 1, 1],
    ['a tag on a key', '!x k: 1\n', 'yaml_tag', '/k', 1, 4],
    ['a tag in a list', 'a: [b, !x c]\n', 'yaml_tag', '/a/1', 1, 11],
    ['a tag on a map', 'a: !x { b: 1 }\n', 'yaml_tag', '/a', 1, 1],
    ['an alias', 'a: &s { b: 1 }\nc: *s\n', 'yaml_alias', '/c', 2, 1],
    [
      'a merge key',
      'a: &s { b: 1 }\nc:\n  <<: *s\n',
      'yaml_alias',
      '/c/<<',
      3,
      3,
    ],
    [
      'a key that comes twice',
      'a: 1\nb: 2\na: 3\n',
      'yaml_duplicate_key',
      '/a',
      3,
      1,
    ],
    ['a text that is no YAML', 'a: "x\n', 'yaml_syntax', '/', 2, 1],
    ['two documents', 'a: 1\n---\nb: 2\n', 'yaml_syntax', '/', 2, 1],
    ['nothing', '', 'empty_file', '/', 1, 1],
  ])(
    'refuses %s with one problem for the file that the caller names, at its position',
    (_, text, code, path, line, column) => {
      expect(readYaml('cases/a.yaml', text)).toEqual(
        Result.fail([
          expect.objectContaining({
            level: 'error',
            code,
            file: 'cases/a.yaml',
            path,
            line,
            column,
          }),
        ]),
      )
    },
  )

  test('gives one problem for a condition that starts with "!" and holds "&&"', () => {
    expect(readYaml('a.yaml', 'when: !result.ok && x\n')).toEqual(
      Result.fail([
        {
          level: 'error',
          code: 'yaml_tag',
          file: 'a.yaml',
          path: '/when',
          line: 1,
          column: 1,
          message:
            'a value that starts with "!" must stand in quotes, as in when: "!result.ok"',
        },
      ]),
    )
  })

  test('takes a lone anchor and a quoted "!"', () => {
    expect(readYaml('a.yaml', 'a: &s 1\nwhen: "!result.ok"\n')).toEqual(
      Result.succeed({ a: 1, when: '!result.ok' }),
    )
  })

  test('takes maps nested 64 deep', () => {
    const text = nested(63, 'x: 1')
    expect(Result.isSuccess(readYaml('a.yaml', text))).toBe(true)
  })

  test('refuses maps nested 65 deep with one problem where they pass 64', () => {
    expect(readYaml('a.yaml', nested(64, 'x: 1'))).toEqual(
      Result.fail([
        {
          level: 'error',
          code: 'limit',
          file: 'a.yaml',
          path: `/${Array(64).fill('k').join('/')}`,
          line: 64,
          column: 64,
          message:
            'a file of a definition nests maps and lists at most 64 deep',
        },
      ]),
    )
  })

  test('counts a list as a level, as a map', () => {
    expect(readYaml('a.yaml', nested(63, '- [x]'))).toEqual(
      Result.fail([
        expect.objectContaining({
          code: 'limit',
          path: `/${Array(63).fill('k').join('/')}/0`,
        }),
      ]),
    )
  })

  test('refuses lists nested far too deep for the YAML library with the same problem', () => {
    const deep = 100_000
    expect(
      readYaml('a.yaml', `a: ${'['.repeat(deep)}${']'.repeat(deep)}\n`),
    ).toEqual(
      Result.fail([
        expect.objectContaining({
          code: 'limit',
          message:
            'a file of a definition nests maps and lists at most 64 deep',
        }),
      ]),
    )
  })

  // Why 50,000: a file of 1 MB holds about as many keys, and a check that
  // compares each key with every earlier one takes minutes for them.
  test('finds a key that comes twice among 50,000 keys of one map in time', () => {
    const keys = Array.from({ length: 50_000 }, (_, index) => `k${index}: 1`)
    const text = `${keys.join('\n')}\nk0: 2\n`
    expect(readYaml('a.yaml', text)).toEqual(
      Result.fail([
        expect.objectContaining({
          code: 'yaml_duplicate_key',
          path: '/k0',
          line: 50_001,
          column: 1,
        }),
      ]),
    )
  })
})
