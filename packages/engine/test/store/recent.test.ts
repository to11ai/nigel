import { expect, test } from 'vitest'
import { recentlyUsed } from '../../src/store/recent.ts'

test('keeps the entries that were used last, up to its limit', () => {
  const recent = recentlyUsed<string, number>(2)
  recent.set('a', 1)
  recent.set('b', 2)
  // Reading `a` makes `b` the entry that was used longest ago.
  expect(recent.get('a')).toBe(1)
  recent.set('c', 3)
  expect(recent.get('b')).toBeUndefined()
  expect(recent.get('a')).toBe(1)
  expect(recent.get('c')).toBe(3)
})

test('writing an entry again counts as a use and takes no second place', () => {
  const recent = recentlyUsed<string, number>(2)
  recent.set('a', 1)
  recent.set('b', 2)
  recent.set('a', 10)
  recent.set('c', 3)
  expect(recent.get('a')).toBe(10)
  expect(recent.get('b')).toBeUndefined()
  expect(recent.get('c')).toBe(3)
})
