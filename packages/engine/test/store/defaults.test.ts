import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { defaults } from '../../src/store/defaults.ts'
import { repositoryRoot } from '../guards/source.ts'

// A default number changes in the table of docs/design/implementation.md and
// in the code together.
const design = readFileSync(
  join(repositoryRoot, 'docs/design/implementation.md'),
  'utf8',
)

// The value of a row of the table of default numbers.
function defaultOf(what: string): string | undefined {
  return design
    .split('\n')
    .find((line) => line.startsWith(`| ${what} |`))
    ?.split('|')[2]
    ?.trim()
}

test('the page of a thread is the one of the table of default numbers', () => {
  expect(defaultOf('Events in one page of a thread')).toBe(
    `${defaults.thread.page}`,
  )
})

test('the nesting of a canonical value is the one of the table of default numbers', () => {
  expect(
    defaultOf(
      'Maps and lists inside one another in a value that is written in the canonical form',
    ),
  ).toBe(`${defaults.canonical.nesting} levels`)
})
