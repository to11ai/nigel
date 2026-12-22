import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { reconcile } from './database-inventory.ts'

function collected(name: string) {
  return {
    projectName: 'database',
    file: resolve('packages/engine/test/store/a.test.ts'),
    name,
  }
}

const family = {
  tier: 'affected',
  reason: 'Reads a fixed response.',
  fault: 'Accepts an empty reply.',
  cases: ['store/a.test.ts > reply 1', 'store/a.test.ts > reply 2'],
} as const

test('a generated replacement cannot hide behind an unchanged count', () => {
  const report = reconcile(
    [collected('reply 3'), collected('reply 1')],
    [family],
  )
  assert.deepEqual(report.added, ['store/a.test.ts > reply 3'])
  assert.deepEqual(report.missing, ['store/a.test.ts > reply 2'])
  assert.equal(report.counts.mandatory, 1)
  assert.equal(report.counts.affected, 1)
  assert.equal(report.complete, false)
})

test('overlapping reviews and repeated collection both stay mandatory', () => {
  const report = reconcile(
    [collected('reply 2'), collected('reply 1'), collected('reply 2')],
    [family, { ...family, tier: 'scheduled', cases: [family.cases[0]] }],
  )
  assert.deepEqual(report.overlaps, ['store/a.test.ts > reply 1'])
  assert.deepEqual(report.duplicates, ['store/a.test.ts > reply 2'])
  assert.deepEqual(report.counts, { mandatory: 3, affected: 0, scheduled: 0 })
  assert.equal(report.complete, false)
})

test('only an exact nonempty inventory with reasons and faults passes', () => {
  const cases = [collected('reply 2'), collected('reply 1')]
  assert.equal(reconcile(cases, [family]).complete, true)
  const mixed = reconcile(cases, [
    { ...family, cases: [family.cases[0]] },
    { ...family, cases: [family.cases[1]], tier: 'mandatory' },
  ])
  assert.deepEqual(mixed.mixed, ['store/a.test.ts'])
  assert.equal(reconcile([], []).complete, false)
  assert.throws(() => reconcile(cases, [{ ...family, fault: '' }]))
  assert.throws(() => reconcile(cases, [{ ...family, reason: ' ' }]))
})
