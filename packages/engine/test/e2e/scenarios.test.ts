import { expect, test } from 'vitest'
import { select, verify } from './scenarios.ts'

test('the full run covers every named scenario', () => {
  const names = [
    'issue',
    'questions',
    'redirect',
    'restart',
    'replay',
    'publication',
    'cancel',
    'masking',
    'isolation',
  ]
  expect(select([])).toEqual(names.flatMap((name) => select([name])))
  expect(select([])).toHaveLength(15)
})

test('each publication outcome must pass exactly once in its own file', () => {
  const selected = select(['publication'])
  const result = (history: string) => ({
    file: 'test/e2e/publication.test.ts',
    name: `restart after queue and lost publication report with ${history} history`,
    state: 'passed',
  })
  const complete = result('complete')
  const unknown = result('unknown')
  verify(selected, [unknown, complete])
  expect(() => verify(selected, [complete])).toThrow()
  expect(() => verify(selected, [complete, complete])).toThrow()
  expect(() => verify(selected, [complete, unknown, complete])).toThrow()
  expect(() =>
    verify(selected, [complete, unknown, { ...unknown, state: 'skipped' }]),
  ).toThrow()
  expect(() =>
    verify(selected, [complete, { ...unknown, state: 'skipped' }]),
  ).toThrow()
  expect(() =>
    verify(selected, [complete, { ...unknown, file: 'other.ts' }]),
  ).toThrow()
  expect(() => select(['publication', 'typo'])).toThrow()
})
