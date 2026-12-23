import { hash } from 'node:crypto'
import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { type fakeTaskCache, restore } from './task-cache.ts'

export type PureFile = {
  purpose: 'ordinary' | 'benchmark' | 'control' | 'audit' | 'flake'
  file: string
  cases: readonly string[]
  env: Record<string, string>
  platform: string
  runtime: string
}

type Result = {
  exit: number | null
  file: string
  passed: boolean
  cases: { name: string; status: string }[]
}

// Why the whole directory: this closed fixture reads data outside its import graph.
function observe(cwd: string, task: PureFile, files: Record<string, string>) {
  if (
    task.purpose !== 'ordinary' ||
    !Object.hasOwn(files, task.file) ||
    !task.platform.trim() ||
    !task.runtime.trim() ||
    !task.cases.length ||
    task.cases.some((name) => !name.trim()) ||
    new Set(task.cases).size !== task.cases.length
  )
    return
  try {
    // Why: the child resolves its tools from the physical parent of the suite.
    if (realpathSync(cwd) !== cwd) return
    const entries = readdirSync(cwd, { withFileTypes: true })
    if (
      entries.some((entry) => !entry.isFile()) ||
      entries.length !== Object.keys(files).length
    )
      return
    const tools = realpathSync(resolve(cwd, '../node_modules'))
    if (tools !== realpathSync('packages/engine/node_modules')) return
    // Why: a new program could read outside the suite with the same file names.
    for (const { name } of entries) {
      if (
        !Object.hasOwn(files, name) ||
        hash('sha256', readFileSync(resolve(cwd, name))) !== files[name]
      )
        return
    }
    return hash('sha256', JSON.stringify({ task, files }))
  } catch {
    // An unreadable input leaves execution to the runner.
    return
  }
}

export function pureResults(
  remote: ReturnType<typeof fakeTaskCache>['remote'],
  reviewed: Record<string, string>,
) {
  const files = Object.fromEntries(
    Object.entries(reviewed).map(([name, text]) => [
      name,
      hash('sha256', text),
    ]),
  )
  // Only the trusted driver records which upload followed a complete execution.
  const receipts = new Map<string, number>()
  return function run(
    credential: symbol | undefined,
    cwd: string,
    task: PureFile,
    execute: (cwd: string, task: PureFile) => Result,
  ) {
    const key = observe(cwd, task, files)
    if (!key || !credential)
      return { cache: 'disabled', result: execute(cwd, task) }
    const expected = {
      exit: 0,
      file: task.file,
      passed: true,
      cases: task.cases.map((name) => ({ name, status: 'passed' })),
    }
    const entry = restore(remote, credential, key)
    if (
      entry.cache === 'hit' &&
      receipts.get(key) === entry.id &&
      entry.value === JSON.stringify(expected) &&
      observe(cwd, task, files) === key
    )
      return { cache: 'hit', result: expected }

    const result = execute(cwd, task)
    if (
      isDeepStrictEqual(result, expected) &&
      observe(cwd, task, files) === key
    ) {
      try {
        receipts.set(
          key,
          remote.upload(credential, key, JSON.stringify(result)),
        )
      } catch {
        // A read-only handle still gets the fresh result.
      }
    }
    return { cache: entry.cache === 'hit' ? 'miss' : entry.cache, result }
  }
}
