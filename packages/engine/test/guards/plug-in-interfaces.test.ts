import { dirname, join } from 'node:path'
import { expect, test } from 'vitest'
import { filesUnder, importsOf } from './source.ts'

const interfaces = ['src/sandbox/types.ts', 'src/harness/types.ts']

function refusedImports(path: string, text: string) {
  return importsOf(text).filter(({ specifier, typeOnly }) => {
    if (specifier === 'effect' || specifier.startsWith('effect/')) return false
    if (!specifier.startsWith('.')) return true
    const target = join(dirname(path), specifier)
    if (interfaces.includes(target)) return false
    return (
      !typeOnly ||
      !target.startsWith('src/') ||
      target.includes('/node_modules/')
    )
  })
}

test('a plug-in interface imports only Effect, the interfaces and types of the engine', async () => {
  const files = await filesUnder(['src/harness', 'src/sandbox'])
  const found: string[] = []
  expect(files.map(({ path }) => path)).toEqual(
    expect.arrayContaining(interfaces),
  )
  for (const { path, text } of files) {
    if (!interfaces.includes(path)) continue
    for (const { line, specifier } of refusedImports(path, text)) {
      found.push(
        `${path}:${line}: import outside the plug-in interface: ${specifier}`,
      )
    }
  }
  expect(found).toEqual([])
})

test('the guard refuses a library, protocol or engine value but allows the other interface and engine types', () => {
  const text = [
    "import type { Session } from '@agentclientprotocol/sdk'",
    "export * from 'pg'",
    "const yaml = await import('yaml')",
    "import { type TaskId, makeTaskId } from '../store/ids.ts'",
    "import type { Other } from '../../node_modules/other/index.ts'",
    "import type { Process } from 'node:process'",
    "import { SandboxError } from '../sandbox/types.ts'",
    "import { Effect, Schema } from 'effect'",
    "import type { TaskId } from '../store/ids.ts'",
    "export { type RunId, type TaskId } from '../store/ids.ts'",
    "import type{ RunId } from '../store/ids.ts'",
  ].join('\n')
  expect(
    refusedImports('src/harness/types.ts', text).map(({ line }) => line),
  ).toEqual([1, 2, 3, 4, 5, 6])
})
