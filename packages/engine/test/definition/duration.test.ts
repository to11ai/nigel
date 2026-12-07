import { describe, expect, test } from 'vitest'
import { parseDuration } from '../../src/definition/duration.ts'

describe('reading a duration', () => {
  test.each([
    ['250ms', 250],
    ['1s', 1_000],
    ['45m', 2_700_000],
    ['6h', 21_600_000],
    ['14d', 1_209_600_000],
  ])('reads %s as %d milliseconds', (text, milliseconds) => {
    expect(parseDuration(text)).toBe(milliseconds)
  })

  test.each([
    'soon',
    '',
    '45',
    'm',
    '0m',
    '045m',
    '-1h',
    '1.5h',
    '45 m',
    ' 45m',
    '45M',
    '45min',
    '1w',
    '99999999999999999999d',
  ])('gives nothing for %j and does not throw', (text) => {
    expect(parseDuration(text)).toBeUndefined()
  })
})
