import { hash } from 'node:crypto'
import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { type fakeTaskCache, restore } from './task-cache.ts'

type Work =
  | { layer: 'pure' }
  | { layer: 'database'; postgres: string }
  | { layer: 'acceptance'; postgres: string; scenarios: readonly string[] }
  | {
      layer: 'crash'
      postgres: string
      control: readonly string[]
      injections: readonly number[]
    }

export type TestFile = {
  work: Work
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
  work: Work
}

function distinct(names: readonly string[]) {
  return (
    Array.isArray(names) &&
    names.length > 0 &&
    new Set(names).size === names.length &&
    names.every((name) => typeof name === 'string' && name.trim())
  )
}

function known(work: Work, cwd: string, files: Record<string, string>) {
  if (work?.layer === 'pure') return true
  if (
    !files['migration.sql'] ||
    typeof work?.postgres !== 'string' ||
    !/^\d+\.\d+$/.test(work.postgres)
  )
    return false
  if (work.layer === 'database') return true
  if (work.layer === 'acceptance') {
    if (!files['edition.mjs'] || !files['editions.json']) return false
    const editions = JSON.parse(
      readFileSync(resolve(cwd, 'editions.json'), 'utf8'),
    )
    return (
      distinct(work.scenarios) &&
      work.scenarios.every((name) => Object.hasOwn(editions, name))
    )
  }
  return (
    work.layer === 'crash' &&
    distinct(work.control) &&
    Array.isArray(work.injections) &&
    work.injections.length > 0 &&
    new Set(work.injections).size === work.injections.length &&
    work.injections.every(
      (n) => Number.isSafeInteger(n) && n >= 1 && n <= work.control.length,
    )
  )
}

// Why the whole directory: this closed fixture reads data outside its import graph.
function observe(cwd: string, task: TestFile, files: Record<string, string>) {
  if (
    task.purpose !== 'ordinary' ||
    !Object.hasOwn(files, task.file) ||
    !task.platform.trim() ||
    !task.runtime.trim() ||
    !distinct(task.cases)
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
    if (!known(task.work, cwd, files)) return
    return hash('sha256', JSON.stringify({ task, files }))
  } catch {
    // An unreadable input leaves execution to the runner.
    return
  }
}

export function fileResults(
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
    task: TestFile,
    execute: (cwd: string, task: TestFile) => Result,
  ) {
    const key = observe(cwd, task, files)
    if (!key || !credential)
      return { cache: 'disabled', result: execute(cwd, task) }
    const expected = {
      exit: 0,
      file: task.file,
      passed: true,
      cases: task.cases.map((name) => ({ name, status: 'passed' })),
      work: task.work,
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
          remote.upload(credential, key, JSON.stringify(expected)),
        )
      } catch {
        // A read-only handle still gets the fresh result.
      }
    }
    return { cache: entry.cache === 'hit' ? 'miss' : entry.cache, result }
  }
}
