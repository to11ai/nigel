import { Result } from 'effect'
import { describe, expect, test } from 'vitest'
import { compilePattern } from '../../src/definition/pattern.ts'

// The pattern engine behind its module. Two callers use it: `matches` of an
// expression and the patterns of a declared schema.

const compiled = (source: string) => {
  const pattern = compilePattern(source)
  if (Result.isFailure(pattern)) throw pattern.failure
  return pattern.success
}

describe('a compiled pattern', () => {
  test('is found somewhere in the text', () => {
    const pattern = compiled('b+c')
    expect(pattern.test('abbbcd')).toBe(true)
    expect(pattern.test('acd')).toBe(false)
  })

  test('holds to its anchors', () => {
    const pattern = compiled('^b+$')
    expect(pattern.test('bbb')).toBe(true)
    expect(pattern.test('abbb')).toBe(false)
  })

  test('gives its source as its text form', () => {
    const pattern = compiled('^[a-z]+$')
    expect(pattern.source).toBe('^[a-z]+$')
    expect(String(pattern)).toBe('^[a-z]+$')
  })

  test('takes a named group and a class of Unicode', () => {
    expect(compiled('(?P<word>\\p{L}+)').test('größe')).toBe(true)
  })

  test('ends in milliseconds on a text that would keep a backtracking engine busy', () => {
    const pattern = compiled('^(a|aa)+$')
    const started = performance.now()
    expect(pattern.test(`${'a'.repeat(999)}b`)).toBe(false)
    expect(performance.now() - started).toBeLessThan(100)
  })
})

describe('a pattern that the engine does not take', () => {
  test.each([
    ['a look-ahead', 'a(?=b)', 'invalid or unsupported Perl syntax: `(?=`'],
    ['a look-behind', '(?<=a)b', 'invalid named capture: `(?<=a)b`'],
    ['a back-reference', '(a)\\1', 'invalid escape sequence: `\\1`'],
    ['a repeat count above 1,000', 'a{1001}', 'invalid repeat count: `{1001}`'],
    ['a class without its end', '[a-', 'missing closing ]: `[a-`'],
  ])(
    'is a tagged error with the message of the engine: %s',
    (_, source, says) => {
      const pattern = compilePattern(source)
      expect(Result.isFailure(pattern)).toBe(true)
      if (Result.isSuccess(pattern)) return
      expect(pattern.failure._tag).toBe('PatternError')
      expect(pattern.failure.pattern).toBe(source)
      expect(pattern.failure.message).toBe(`error parsing regexp: ${says}`)
    },
  )
})
