import { describe, expect, test } from 'vitest'
import { readYaml as readText } from '../../src/definition/yaml.ts'

// What the reader gives for a text, without the document of the library.
function readYaml(file: string, text: string) {
  const { value, problems, unread } = readText(file, text)
  return { value, problems, unread }
}

// A text that is read with no problem.
function read(value: unknown) {
  return { value, problems: [], unread: [] }
}

// A text that cannot be read at all.
function notRead(problems: ReadonlyArray<unknown>) {
  return { value: undefined, problems, unread: [] }
}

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
      read({ a: 1, b: ['x', 'y'] }),
    )
  })

  test('keeps on, yes, no and off as text, also under a directive of YAML 1.1', () => {
    const text = 'a: on\nb: yes\nc: no\nd: off\ne: true\n'
    const value = { a: 'on', b: 'yes', c: 'no', d: 'off', e: true }
    expect(readYaml('a.yaml', text)).toEqual(read(value))
    expect(readYaml('a.yaml', `%YAML 1.1\n---\n${text}`)).toEqual(read(value))
  })

  test('reads Windows line endings and a byte-order mark, and counts columns without the mark', () => {
    expect(readYaml('a.yaml', '\uFEFFa: 1\r\nb:\r\n  c: x\r\n')).toEqual(
      read({ a: 1, b: { c: 'x' } }),
    )
    expect(readYaml('a.yaml', '\uFEFF{ a: 1, a: 2 }\r\n').problems).toEqual([
      expect.objectContaining({
        code: 'yaml_duplicate_key',
        path: '/a',
        line: 1,
        column: 9,
      }),
    ])
    expect(readYaml('a.yaml', '\uFEFFa: 1\nb:\n\tc: x\n')).toEqual(
      notRead([
        expect.objectContaining({ code: 'yaml_syntax', line: 3, column: 1 }),
      ]),
    )
  })

  test.each([
    ['a tag that YAML knows', 'a: !!str 12\nb: 1\n', 'yaml_tag', '/a', 1, 1],
    ['a tag on a key', '!x k: 1\nb: 1\n', 'yaml_tag', '/k', 1, 4],
    ['a tag in a list', 'a: [b, !x c]\nb: 1\n', 'yaml_tag', '/a/1', 1, 11],
    ['a tag on a map', 'a: !x { b: 1 }\nb: 1\n', 'yaml_tag', '/a', 1, 1],
    ['an alias', 'a: &s { b: 1 }\nc: *s\nb: 1\n', 'yaml_alias', '/c', 2, 1],
    [
      'a merge key',
      'a: &s { b: 1 }\nc:\n  <<: *s\nb: 1\n',
      'yaml_alias',
      '/c/<<',
      3,
      3,
    ],
    [
      'a key that comes twice',
      'a: 1\nb: 1\na: 3\n',
      'yaml_duplicate_key',
      '/a',
      3,
      1,
    ],
  ])(
    'refuses %s with one problem for the file that the caller names, at its position, and reads the rest',
    (_, text, code, path, line, column) => {
      const { value, problems, unread } = readYaml('cases/a.yaml', text)
      expect(problems).toEqual([
        expect.objectContaining({
          level: 'error',
          code,
          file: 'cases/a.yaml',
          path,
          line,
          column,
        }),
      ])
      expect(unread).toEqual([path.slice(1).split('/')])
      expect(value).toMatchObject({ b: 1 })
    },
  )

  test.each([
    ['a text that is no YAML', 'a: "x\n', 'yaml_syntax', 2, 1],
    ['two documents', 'a: 1\n---\nb: 2\n', 'yaml_syntax', 2, 1],
    ['nothing', '', 'empty_file', 1, 1],
  ])(
    'does not read %s, with one problem at / of the file that the caller names',
    (_, text, code, line, column) => {
      expect(readYaml('cases/a.yaml', text)).toEqual(
        notRead([
          expect.objectContaining({
            level: 'error',
            code,
            file: 'cases/a.yaml',
            path: '/',
            line,
            column,
          }),
        ]),
      )
    },
  )

  test('reads an alias that is repeated inside another one as nothing, without making its value', () => {
    const levels = Array.from(
      { length: 30 },
      (_, index) => `l${index + 1}: &l${index + 1} [*l${index}, *l${index}]`,
    )
    const text = `l0: &l0 [x]\n${levels.join('\n')}\n`
    const { value, problems } = readYaml('a.yaml', text)
    expect(problems).toHaveLength(60)
    expect(value).toMatchObject({ l0: ['x'], l30: [null, null] })
  })

  test('gives one problem for a condition that starts with "!" and holds "&&"', () => {
    expect(readYaml('a.yaml', 'when: !result.ok && x\n').problems).toEqual([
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
    ])
  })

  test('takes a lone anchor and a quoted "!"', () => {
    expect(readYaml('a.yaml', 'a: &s 1\nwhen: "!result.ok"\n')).toEqual(
      read({ a: 1, when: '!result.ok' }),
    )
  })

  test('takes maps nested 64 deep', () => {
    const text = nested(63, 'x: 1')
    expect(readYaml('a.yaml', text).problems).toEqual([])
  })

  test('refuses maps nested 65 deep with one problem where they pass 64', () => {
    expect(readYaml('a.yaml', nested(64, 'x: 1'))).toEqual(
      notRead([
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
      notRead([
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
      notRead([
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
    expect(readYaml('a.yaml', text).problems).toEqual([
      expect.objectContaining({
        code: 'yaml_duplicate_key',
        path: '/k0',
        line: 50_001,
        column: 1,
      }),
    ])
  })
})
