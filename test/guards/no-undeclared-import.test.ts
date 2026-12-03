import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import pkg from '../../package.json' with { type: 'json' }

// Why: a package that only another package installs can still be imported.
// The optional harness adapter installs a model SDK in this way.

const root = fileURLToPath(new URL('../..', import.meta.url))
const declared = new Set(
  Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies }),
)

const forms = [
  // import … from 'x' and export … from 'x', also over several lines
  /^\s*(?:import|export)\b[^'"`;=()]*?\bfrom\s*['"]([^'"]+)['"]/gm,
  // import 'x'
  /^\s*import\s*['"]([^'"]+)['"]/gm,
  // import('x') and require('x')
  /\b(?:import|require)\s*\(\s*['"`]([^'"`]+)['"`]/g,
]

function importsOf(text: string): string[] {
  return forms.flatMap((form) =>
    [...text.matchAll(form)].map((match) => match[1] ?? ''),
  )
}

// A relative import and a `node:` built-in belong to no package.
function packageOf(specifier: string): string | undefined {
  if (specifier.startsWith('.') || specifier.startsWith('node:')) {
    return undefined
  }
  const parts = specifier.split('/')
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

// A folder that does not exist yet has no files.
async function codeUnder(folder: string): Promise<string[]> {
  const entries = await readdir(folder, {
    recursive: true,
    withFileTypes: true,
  }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  return entries
    .filter((entry) => entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
}

test('no code in src imports a package that package.json does not name', async () => {
  const found: string[] = []
  for (const file of await codeUnder(join(root, 'src'))) {
    for (const specifier of importsOf(await readFile(file, 'utf8'))) {
      const name = packageOf(specifier)
      if (name !== undefined && !declared.has(name)) {
        found.push(`${relative(root, file)}: ${specifier}`)
      }
    }
  }
  expect(found).toEqual([])
})

// The guard is only as good as its patterns, so the patterns have a test too.
test('the guard reads each form of an import', () => {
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
    "import { j } from '../j.ts'",
    'export const k = "text from \'no-import\'"',
  ].join('\n')
  const names = importsOf(text).map(packageOf)
  expect(names.filter((name) => name !== undefined).sort()).toEqual([
    '@scope/pkg-b',
    'pkg-a',
    'pkg-c',
    'pkg-d',
    'pkg-e',
    'pkg-f',
    'pkg-g',
    'pkg-h',
  ])
})
