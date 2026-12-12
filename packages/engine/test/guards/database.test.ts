import { expect, inject, test } from 'vitest'

test('source guards run without a database even in a mixed run', () => {
  // Why compare here: an assertion failure must not print the address.
  expect(inject('databaseOwnerAddress') === undefined).toBe(true)
})
