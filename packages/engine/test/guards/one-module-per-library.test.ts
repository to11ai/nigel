import { describe, expect, test } from 'vitest'
import { filesUnder, importsOf, isCode } from './source.ts'

// Why: one module names each of these libraries, so a library can be
// replaced without a change to a caller, and every other module takes what
// the library does from that module.

const libraries = [
  {
    library: 're2js',
    what: 'the pattern engine',
    module: 'src/definition/pattern.ts',
  },
  {
    library: 'ajv',
    what: 'the schema library',
    module: 'src/definition/declared-schema.ts',
  },
  {
    library: '@marcbachmann/cel-js',
    what: 'the CEL library',
    module: 'src/definition/expression.ts',
  },
] as const

function libraryImports(
  library: string,
  text: string,
): Array<{ line: number; specifier: string }> {
  return importsOf(text)
    .filter(
      ({ specifier }) =>
        specifier === library || specifier.startsWith(`${library}/`),
    )
    .map(({ line, specifier }) => ({ line, specifier }))
}

describe.each(libraries)('$library', ({ library, what, module }) => {
  test(`only ${module} imports ${what}`, async () => {
    const files = await filesUnder(['src'])
    const found: string[] = []
    for (const file of files) {
      if (!isCode(file.path) || file.path === module) continue
      for (const { line, specifier } of libraryImports(library, file.text)) {
        found.push(
          `${file.path}:${line}: only ${module} imports ${what}: ${specifier}`,
        )
      }
    }
    expect(found).toEqual([])
    const own = files.find(({ path }) => path === module)
    expect(
      own === undefined ? [] : libraryImports(library, own.text),
      `${module} imports ${what}`,
    ).not.toEqual([])
  })
})

// The guard is only as good as its matcher, so the matcher has tests too.
test('the guard finds each way into a library', () => {
  const text = [
    "import { RE2JS } from 're2js'",
    "import type { Matcher } from 're2js'",
    "export * from 're2js'",
    "const engine = await import('re2js')",
    "const engine = require('re2js/build/index.cjs')",
    "import { Ajv2020 } from 'ajv/dist/2020.js'",
    "import { Environment } from '@marcbachmann/cel-js'",
  ].join('\n')
  expect(libraryImports('re2js', text).map(({ line }) => line)).toEqual([
    1, 2, 3, 4, 5,
  ])
  expect(libraryImports('ajv', text).map(({ line }) => line)).toEqual([6])
  expect(
    libraryImports('@marcbachmann/cel-js', text).map(({ line }) => line),
  ).toEqual([7])
})

test('the guard allows what is not the library', () => {
  const text = [
    "import { compilePattern } from './pattern.ts'",
    "import { RE2 } from 're2'",
    "import { Ajv } from 'ajv-formats'",
    "import { cel } from '@marcbachmann/cel-js-extra'",
    "const text = 're2js is named in one module'",
  ].join('\n')
  for (const { library } of libraries) {
    expect(libraryImports(library, text)).toEqual([])
  }
})
