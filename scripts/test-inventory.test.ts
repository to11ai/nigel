import assert from 'node:assert/strict'
import { test } from 'node:test'
import { reconcile } from './test-inventory.ts'

const before = 'database: test/cli/list.test.ts > rejects filters'
const after = 'database: test/cli/list.test.ts > rejects invalid filters'
const other = 'pure: test/guards/install.test.ts > refuses unsafe installs'

test('a replacement at the same count leaves the original unexplained until review names a surviving check', () => {
  const original = [before, other]
  const current = [after, other]
  const unexplained = reconcile(original, current, [])
  assert.equal(unexplained.complete, false)
  assert.deepEqual(unexplained.missing, [before])
  assert.deepEqual(unexplained.added, [after])

  const change = {
    from: before,
    disposition: 'moved',
    to: after,
    reason:
      'Valid filters now connect. Invalid filters still fail before connecting.',
  } as const
  const reviewed = reconcile(original, current, [change])
  assert.equal(reviewed.complete, true)
  assert.deepEqual(reviewed.mapping, [
    change,
    {
      from: other,
      disposition: 'retained',
      to: other,
      reason: 'Same purpose, file and full name.',
    },
  ])
  assert.equal(reconcile(original, [other], [change]).complete, false)
  assert.equal(
    reconcile(original, current, [{ ...change, reason: ' ' }]).complete,
    false,
  )
})

test('consolidation and removal can share a survivor, never a duplicate or empty collection', () => {
  const original = [before, after, other]
  const changes = [
    {
      from: before,
      disposition: 'consolidated',
      to: other,
      reason: 'The table includes this refusal.',
    },
    {
      from: after,
      disposition: 'removed',
      to: other,
      reason: 'The row used the identical input.',
    },
  ] as const
  assert.equal(reconcile(original, [other], [...changes]).complete, true)
  assert.equal(
    reconcile(original, [other, other], [...changes]).complete,
    false,
  )
  assert.equal(
    reconcile(original, [other], [...changes, changes[0]]).complete,
    false,
  )
  assert.equal(
    reconcile([...original, before], [other], [...changes]).complete,
    false,
  )
  assert.equal(reconcile([], [], []).complete, false)
})
