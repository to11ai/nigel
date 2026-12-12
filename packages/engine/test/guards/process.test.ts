import { expect, expectTypeOf, test } from 'vitest'
import type { startProcess } from '../../src/sandbox/process.ts'
import { filesUnder, importsOf, isCode, type SourceFile } from './source.ts'

function starters(files: SourceFile[]) {
  return files
    .filter((file) =>
      importsOf(file.text).some(({ specifier }) =>
        /^(?:node:)?child_process$/.test(specifier),
      ),
    )
    .map((file) => file.path)
}

test('only the process starter imports child_process and it requires the environment', async () => {
  const files = (await filesUnder(['src'])).filter((file) => isCode(file.path))
  expect(starters(files)).toEqual(['src/sandbox/process.ts'])
  expect(
    starters([
      { path: 'other.ts', text: "import {spawn} from 'node:child_process'" },
      { path: 'another.js', text: "import('child_process')" },
    ]),
  ).toEqual(['other.ts', 'another.js'])
  expectTypeOf<Parameters<typeof startProcess>[1]>().toEqualTypeOf<
    Readonly<Record<string, string>>
  >()
})

function readsEnvironment(text: string) {
  return (
    /\bprocess\s*(?:\??\.\s*env\b|\[\s*['"`]env['"`]\s*\])|\{[^{}]*\benv\b[^{}]*\}\s*=\s*process\b/.test(
      text,
    ) ||
    importsOf(text).some(
      ({ specifier, names }) =>
        /^(?:node:)?process$/.test(specifier) &&
        (!names || names.includes('env')),
    )
  )
}

test('no engine module reads its own environment', async () => {
  const allowed: string[] = []
  const files = await filesUnder(['src'])
  expect(
    files
      .filter((file) => isCode(file.path) && readsEnvironment(file.text))
      .map((file) => file.path),
  ).toEqual(allowed)
  for (const text of [
    'process.env.HOME',
    `process['env']`,
    'const { env: vars } = process',
    "import {env as vars} from 'node:process'",
  ])
    expect(readsEnvironment(text)).toBe(true)
})
