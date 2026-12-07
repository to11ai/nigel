import { expect, test } from 'vitest'
import { filesUnder, importsOf, isCode, linesOf } from './source.ts'

// Why: no input or output happens while the lock of a task is held (see
// AGENTS.md). The body of `withTask` takes no service, so the type check
// refuses a body that asks for one. This guard is the second line: the code
// of the store, the process engine and the runs imports no module of Node.js
// that reads a file, starts a process or reaches the network, and calls no
// `fetch`.

const folders = ['src/store', 'src/engine', 'src/runs']

// The files there that never run under the lock of a task. Why each:
// - migrate.ts reads the migration files before the control plane starts.
const outsideTheLock = new Set(['src/store/migrate.ts'])

const modules = [
  // files
  'fs',
  'fs/promises',
  // processes
  'child_process',
  'cluster',
  'worker_threads',
  // the network
  'net',
  'tls',
  'http',
  'https',
  'http2',
  'dgram',
  'dns',
  'dns/promises',
]
const forbidden = new Set(modules.flatMap((name) => [name, `node:${name}`]))
const fetchCall = /\bfetch\s*\(/

// What a text does that the rule forbids, each with its line.
function inputOrOutput(text: string): string[] {
  const found = importsOf(text)
    .filter(({ specifier }) => forbidden.has(specifier))
    .map(({ line, specifier }) => `${line}: imports ${specifier}`)
  for (const { line, text: code } of linesOf({ path: '', text })) {
    if (fetchCall.test(code)) found.push(`${line}: calls fetch`)
  }
  return found
}

test('no code that runs under the lock of a task reads a file, starts a process or reaches the network', async () => {
  const found: string[] = []
  for (const file of await filesUnder(folders)) {
    if (!isCode(file.path) || outsideTheLock.has(file.path)) continue
    for (const what of inputOrOutput(file.text)) {
      found.push(`${file.path}:${what}`)
    }
  }
  expect(found).toEqual([])
})

// The guard is only as good as its patterns, so the patterns have tests too.
test('the guard refuses each module of a file, a process or the network, and fetch', () => {
  const texts = [
    ...[...forbidden].map((name) => `import { x } from '${name}'`),
    "import * as fs from 'node:fs'",
    "const { readFile } = await import('node:fs/promises')",
    "const { spawn } = require('child_process')",
    "export { request } from 'node:https'",
    "const reply = await fetch('https://example.com')",
    'const reply = yield* Effect.promise(() => globalThis.fetch(url))',
    'const reply = fetch (url)',
  ]
  const missed = texts.filter((text) => inputOrOutput(text).length === 0)
  expect(missed).toEqual([])
})

test('the guard allows what does no input or output', () => {
  const texts = [
    "import { createHash } from 'node:crypto'",
    "import { Effect } from 'effect'",
    "import { Database } from './database.ts'",
    "import type { Statements } from './database.ts'",
    "import { fsck } from './fsck.ts'",
    'const prefetched = prefetch(rows)',
    'const fetched = rows.length',
  ]
  const refused = texts.filter((text) => inputOrOutput(text).length > 0)
  expect(refused).toEqual([])
})
