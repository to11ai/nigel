import { expect, test } from 'vitest'
import pkg from '../../package.json' with { type: 'json' }
import { filesUnder, importsOf, isCode } from './source.ts'

// Why: a package that only another package installs can still be imported.
// The optional harness adapter installs a model SDK in this way.

const rule = 'code in src imports a package that package.json does not name'
const manifest: {
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
} = pkg
const declared = new Set(
  Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies }),
)

// A relative import and a `node:` built-in belong to no package.
function packageOf(specifier: string): string | undefined {
  if (specifier.startsWith('.') || specifier.startsWith('node:')) {
    return undefined
  }
  const parts = specifier.split('/')
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

function undeclaredImports(
  text: string,
  names: ReadonlySet<string>,
): Array<{ line: number; specifier: string }> {
  return importsOf(text)
    .filter(({ specifier }) => {
      const name = packageOf(specifier)
      return name !== undefined && !names.has(name)
    })
    .map(({ line, specifier }) => ({ line, specifier }))
}

test('no code in src imports a package that package.json does not name', async () => {
  const found: string[] = []
  for (const file of await filesUnder(['src'])) {
    if (!isCode(file.path)) continue
    for (const { line, specifier } of undeclaredImports(file.text, declared)) {
      found.push(`${file.path}:${line}: ${rule}: ${specifier}`)
    }
  }
  expect(found).toEqual([])
})

// The guard is only as good as its patterns, so the patterns have tests too.
test('the guard reads each form of an import, with its line', () => {
  const text = [
    "import a from 'pkg-a'",
    "import type { B } from '@scope/pkg-b/sub/path.js'",
    'import {',
    '  c,',
    "} from 'pkg-c/sub'",
    "export * from 'pkg-d'",
    "export { e } from 'pkg-e'",
    "import 'pkg-f'",
    "const g = await import('pkg-g')",
    "const h = require('pkg-h')",
    "import { readFile } from 'node:fs/promises'",
    "import { i } from './i.ts'",
    'export const k = "text from \'no-import\'"',
  ].join('\n')
  const read = importsOf(text).map(({ line, specifier }) => ({
    line,
    specifier,
  }))
  expect(read).toEqual([
    { line: 1, specifier: 'pkg-a' },
    { line: 2, specifier: '@scope/pkg-b/sub/path.js' },
    { line: 5, specifier: 'pkg-c/sub' },
    { line: 6, specifier: 'pkg-d' },
    { line: 7, specifier: 'pkg-e' },
    { line: 8, specifier: 'pkg-f' },
    { line: 9, specifier: 'pkg-g' },
    { line: 10, specifier: 'pkg-h' },
    { line: 11, specifier: 'node:fs/promises' },
    { line: 12, specifier: './i.ts' },
  ])
})

test('the guard refuses a package that the manifest does not name', () => {
  const text = [
    "import { Effect } from 'effect'",
    "import { Pool } from 'pg'",
    "import postgres from 'postgres'",
    "import type { Message } from '@anthropic-ai/sdk/resources'",
    "const yaml = await import('yaml')",
  ].join('\n')
  expect(undeclaredImports(text, new Set(['effect', 'pg']))).toEqual([
    { line: 3, specifier: 'postgres' },
    { line: 4, specifier: '@anthropic-ai/sdk/resources' },
    { line: 5, specifier: 'yaml' },
  ])
})

test('the guard allows a declared package, a relative import and a built-in', () => {
  const text = [
    "import { Effect, Schema } from 'effect'",
    "import * as SqlClient from 'effect/sql/SqlClient'",
    "import { Pool } from 'pg'",
    "import { readFile } from 'node:fs/promises'",
    "import { Database } from '../store/database.ts'",
    "export * from './ids.ts'",
  ].join('\n')
  expect(undeclaredImports(text, new Set(['effect', 'pg']))).toEqual([])
})
