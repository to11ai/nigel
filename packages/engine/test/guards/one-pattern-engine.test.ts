import { expect, test } from 'vitest'
import { filesUnder, importsOf, isCode } from './source.ts'

// Why: one module names the pattern engine, so the engine can be replaced
// without a change to a caller. Every other module takes patterns from it.

const engine = 're2js'
const theModule = 'src/definition/pattern.ts'
const rule = `only ${theModule} imports the pattern engine`

function engineImports(
  text: string,
): Array<{ line: number; specifier: string }> {
  return importsOf(text)
    .filter(
      ({ specifier }) =>
        specifier === engine || specifier.startsWith(`${engine}/`),
    )
    .map(({ line, specifier }) => ({ line, specifier }))
}

test('only the module of patterns imports the pattern engine', async () => {
  const files = await filesUnder(['src'])
  const found: string[] = []
  for (const file of files) {
    if (!isCode(file.path) || file.path === theModule) continue
    for (const { line, specifier } of engineImports(file.text)) {
      found.push(`${file.path}:${line}: ${rule}: ${specifier}`)
    }
  }
  expect(found).toEqual([])
  const own = files.find(({ path }) => path === theModule)
  expect(
    own === undefined ? [] : engineImports(own.text),
    `${theModule} imports the engine`,
  ).not.toEqual([])
})

// The guard is only as good as its matcher, so the matcher has tests too.
test('the guard finds each way into the pattern engine', () => {
  const text = [
    "import { RE2JS } from 're2js'",
    "import type { Matcher } from 're2js'",
    "export * from 're2js'",
    "const engine = await import('re2js')",
    "const engine = require('re2js/build/index.cjs')",
  ].join('\n')
  expect(engineImports(text).map(({ line }) => line)).toEqual([1, 2, 3, 4, 5])
})

test('the guard allows what is not the pattern engine', () => {
  const text = [
    "import { compilePattern } from './pattern.ts'",
    "import { RE2 } from 're2'",
    "const text = 're2js is named in one module'",
  ].join('\n')
  expect(engineImports(text)).toEqual([])
})
