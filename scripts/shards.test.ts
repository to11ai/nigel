import assert from 'node:assert/strict'
import test from 'node:test'
import { partition } from './shards.ts'

test('independent runners agree on whole files even when imports outweigh tests', () => {
  const files = ['e', 'd', 'c', 'b', 'a']
  const history = [
    { file: 'a', importMs: 11, testMs: 1 },
    { file: 'b', importMs: 1, testMs: 9 },
    { file: 'c', importMs: 2, testMs: 2 },
    { file: 'd', importMs: 1, testMs: 2 },
  ]
  // The unseen file weighs 7. After c, the loads are 16 and 17.
  const expected = [
    { files: ['a', 'c', 'd'], weightMs: 19 },
    { files: ['b', 'e'], weightMs: 17 },
  ]
  assert.deepEqual(partition(files, history, 2), expected)
  assert.deepEqual(
    partition(files.toReversed(), history.toReversed(), 2),
    expected,
  )
})

test('a cold start breaks ties by path then shard index', () => {
  assert.deepEqual(partition(['d', 'Z', 'a', 'c', 'b'], [], 3), [
    { files: ['Z', 'c'], weightMs: 1200 },
    { files: ['a', 'd'], weightMs: 1200 },
    { files: ['b'], weightMs: 600 },
  ])
})
