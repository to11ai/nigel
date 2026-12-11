import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { parse } from 'yaml'
import { repositoryRoot } from './source.ts'

// Why packages: a snapshot repeats the version for each set of peers.
function effectVersions(text: string) {
  const { packages } = parse(text)
  return Object.keys(packages).filter((key) => key.startsWith('effect@'))
}

test('pnpm-lock.yaml holds exactly one version of effect', () => {
  const lock = readFileSync(join(repositoryRoot, 'pnpm-lock.yaml'), 'utf8')
  expect(effectVersions(lock)).toHaveLength(1)
})

test('the guard finds a second version, but ignores other packages and snapshots', () => {
  const lock = `
packages:
  '@effect/vitest@4.1.7': {}
  effect@4.1.7: {}
  "effect@4.2.0": {}
snapshots:
  '@effect/vitest@4.1.7(effect@4.1.7)': {}
  effect@4.1.7: {}
`
  expect(effectVersions(lock)).toEqual(['effect@4.1.7', 'effect@4.2.0'])
})
