import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { expect, test } from 'vitest'
import { engineRoot, filesUnder, importsOf, isCode } from './source.ts'

// Why the guard reads the installed Effect and keeps no list of its own:
// Effect marks each module `@stability stable`, `unstable` or `experimental`
// in its type files, and that mark moves with the version in the lock file.
//
// Where the mark stands:
// - in the doc comment that opens the type file of a module, before its
//   imports;
// - for a module whose file opens without one, at its entry in the barrel of
//   its folder: `/** @stability … */ export * as Name from "./Name.ts"`;
// - for a name that a barrel re-exports, in the doc comment before the name.

const rule = 'code in src imports a module that Effect does not mark stable'
const effect = join(engineRoot, 'node_modules/effect')
const exportMap: Record<string, string | null> = JSON.parse(
  readFileSync(join(effect, 'package.json'), 'utf8'),
).exports

// The type file of an import path, resolved through the export map as Node.js
// resolves it: an exact key, or else the pattern with the longest prefix.
function typeFileOf(specifier: string): string | undefined {
  const subpath = `.${specifier.slice('effect'.length)}`
  let target = exportMap[subpath]
  if (!(subpath in exportMap)) {
    const pattern = Object.keys(exportMap)
      .filter((key) => {
        const [prefix, suffix, ...rest] = key.split('*')
        return (
          prefix !== undefined &&
          suffix !== undefined &&
          rest.length === 0 &&
          subpath.length >= key.length - 1 &&
          subpath.startsWith(prefix) &&
          subpath.endsWith(suffix)
        )
      })
      .sort((a, b) => b.indexOf('*') - a.indexOf('*') || b.length - a.length)
      .at(0)
    if (pattern === undefined) return undefined
    const star = subpath.slice(
      pattern.indexOf('*'),
      subpath.length - (pattern.length - pattern.indexOf('*') - 1),
    )
    target = exportMap[pattern]?.replace('*', star) ?? null
  }
  if (typeof target !== 'string') return undefined
  const file = join(effect, target.replace(/\.js$/, '.d.ts'))
  return existsSync(file) ? file : undefined
}

const docComment = String.raw`\/\*\*((?:(?!\*\/)[\s\S])*)\*\/`

function tagOf(doc: string | undefined): string | undefined {
  return doc?.match(/@stability\s+(\w+)/)?.[1]
}

function headerTagOf(text: string): string | undefined {
  return tagOf(text.match(new RegExp(`^\\s*${docComment}`))?.[1])
}

// The tag of each module or name that a barrel re-exports.
function entriesOf(barrel: string): Map<string, string | undefined> {
  const entry = new RegExp(
    `${docComment}\\s*(?:export\\s+\\*\\s+as\\s+)?(?!export\\b)([A-Za-z_$][\\w$]*)`,
    'g',
  )
  const text = readFileSync(barrel, 'utf8')
  return new Map(
    [...text.matchAll(entry)].map((match) => [match[2] ?? '', tagOf(match[1])]),
  )
}

function isBarrel(file: string): boolean {
  return basename(file) === 'index.d.ts'
}

function moduleTagOf(file: string): string | undefined {
  const header = headerTagOf(readFileSync(file, 'utf8'))
  if (header !== undefined || isBarrel(file)) return header
  const barrel = join(dirname(file), 'index.d.ts')
  if (!existsSync(barrel)) return undefined
  return entriesOf(barrel).get(basename(file, '.d.ts'))
}

// What keeps an import of Effect from being stable, or undefined when it is.
// A barrel imported by name is judged by those names; a barrel taken whole is
// judged by itself and by everything it re-exports.
function instabilityOf(
  specifier: string,
  names: ReadonlyArray<string> | undefined,
): string | undefined {
  const file = typeFileOf(specifier)
  if (file === undefined) return 'not exported by effect'
  if (!isBarrel(file)) {
    const tag = moduleTagOf(file)
    return tag === 'stable' ? undefined : (tag ?? 'no @stability tag')
  }
  const entries = entriesOf(file)
  if (names === undefined) {
    const tag = moduleTagOf(file)
    if (tag !== 'stable') return tag ?? 'no @stability tag'
  }
  for (const name of names ?? entries.keys()) {
    const tag = entries.get(name)
    if (tag !== 'stable') return `${name}: ${tag ?? 'no @stability tag'}`
  }
  return undefined
}

interface Found {
  readonly line: number
  readonly specifier: string
  readonly stability: string
}

function unstableEffectImports(text: string): Found[] {
  return importsOf(text).flatMap(({ line, specifier, names }) => {
    if (specifier !== 'effect' && !specifier.startsWith('effect/')) return []
    const stability = instabilityOf(specifier, names)
    return stability === undefined ? [] : [{ line, specifier, stability }]
  })
}

test('no code in src imports a module that Effect does not mark stable', async () => {
  const found: string[] = []
  for (const file of await filesUnder(['src'])) {
    if (!isCode(file.path)) continue
    for (const { line, specifier, stability } of unstableEffectImports(
      file.text,
    )) {
      found.push(`${file.path}:${line}: ${rule}: ${specifier} (${stability})`)
    }
  }
  expect(found).toEqual([])
})

// The guard is only as good as its matcher, so the matcher has tests too.
// They read the installed Effect, as the guard does.
test('the guard reads the names that an import takes', () => {
  const text = [
    "import { Effect, type Layer, Schema as S } from 'effect'",
    "import type { SqlError } from 'effect/sql/SqlError'",
    "import * as Sql from 'effect/sql'",
    "export { TestClock } from 'effect/testing'",
    "export * from 'effect/http'",
    "const m = await import('effect/Graph')",
  ].join('\n')
  expect(importsOf(text).map(({ names }) => names)).toEqual([
    ['Effect', 'Layer', 'Schema'],
    ['SqlError'],
    undefined,
    ['TestClock'],
    undefined,
    undefined,
  ])
})

test('the guard refuses an import of a module that Effect does not mark stable', () => {
  const lines = [
    // a module whose own header says unstable
    "import * as Graph from 'effect/Graph'",
    "import type { SqlError } from 'effect/sql/SqlError'",
    "const client = await import('effect/sql/SqlClient')",
    // a module whose tag stands only at its entry in the barrel
    "import { Arbitrary } from 'effect'",
    "import * as Arbitrary from 'effect/Arbitrary'",
    "import { TestConsole } from 'effect/testing'",
    // a folder whose barrel re-exports unstable modules
    "import * as Sql from 'effect/sql'",
    "import { SqlClient } from 'effect/sql'",
    "export * from 'effect/http'",
    // the root barrel taken whole re-exports unstable modules too
    "import * as Everything from 'effect'",
    // experimental is less than stable
    "import * as Codegen from 'effect/Codegen'",
    // a path that the export map of Effect does not offer
    "import { x } from 'effect/internal/version'",
  ]
  const missed = lines.filter(
    (line) => unstableEffectImports(line).length === 0,
  )
  expect(missed).toEqual([])
})

test('the guard names the tag that Effect gives the module', () => {
  const text = [
    "import { Effect, Arbitrary } from 'effect'",
    "import * as Codegen from 'effect/Codegen'",
    "import { x } from 'effect/internal/version'",
  ].join('\n')
  expect(unstableEffectImports(text)).toEqual([
    { line: 1, specifier: 'effect', stability: 'Arbitrary: unstable' },
    { line: 2, specifier: 'effect/Codegen', stability: 'experimental' },
    {
      line: 3,
      specifier: 'effect/internal/version',
      stability: 'not exported by effect',
    },
  ])
})

test('the guard allows the stable core of Effect and other packages', () => {
  const lines = [
    "import { Clock, Effect, Layer, Result, Schema, Stream } from 'effect'",
    "import { pipe, flow } from 'effect'",
    "import type { Duration } from 'effect'",
    "import * as Schema from 'effect/Schema'",
    "import * as Arr from 'effect/Array'",
    "import { TestClock } from 'effect/testing'",
    "import * as TestClock from 'effect/testing/TestClock'",
    "import { Pool } from 'pg'",
    "import { readFile } from 'node:fs/promises'",
    "import { Database } from '../store/database.ts'",
  ]
  const refused = lines.filter((line) => unstableEffectImports(line).length > 0)
  expect(refused).toEqual([])
})
