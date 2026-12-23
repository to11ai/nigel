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
  cases: readonly { name: string; status: string }[]
}

type Execution = { result: Result } & (
  | { cache: 'hit'; source: 'local' | 'remote'; avoidedMs: number }
  | { cache: 'miss' | 'disabled' | 'unavailable' }
)

function expectedResult(task: PureFile) {
  return {
    exit: 0,
    file: task.file,
    passed: true,
    cases: task.cases.map((name) => ({ name, status: 'passed' })),
  }
}

const now = () =>
  /* performance probe: separate task time avoided from shard and audit time */ performance.now()

export function auditShard(
  {
    runId,
    attempt,
    tasks,
  }: { runId: string; attempt: number; tasks: readonly PureFile[] },
  run: (invocation: symbol) =>
    | {
        invocation: symbol
        exit: number | null
        tasks: readonly Execution[]
      }
    | undefined,
  execute: (task: PureFile) => Result,
) {
  // Why: different shards and local repeats can share a run ID and attempt.
  const invocation = Symbol()
  const started = now()
  const summary = run(invocation)
  const elapsedMs = now() - started
  const missing = {
    elapsedMs,
    hits: null,
    avoidedMs: null,
    passed: false,
    verification: null,
  }
  if (
    summary?.invocation !== invocation ||
    summary.tasks.length !== tasks.length
  )
    return missing
  const pending = new Map(tasks.map((task) => [task.file, task]))
  const report = { elapsedMs, hits: { local: 0, remote: 0 }, avoidedMs: 0 }
  let passed = summary.exit === 0
  let sample: { task: PureFile; result: Result; rank: string } | undefined
  for (const row of summary.tasks) {
    const task = pending.get(row.result.file)
    if (!task) return missing
    pending.delete(task.file)
    if (!isDeepStrictEqual(row.result, expectedResult(task))) passed = false
    if (row.cache !== 'hit') continue
    report.hits[row.source]++
    report.avoidedMs += row.avoidedMs
    const rank = hash('sha256', `${runId}:${attempt}:${task.file}`)
    if (!sample || rank < sample.rank)
      sample = { task, result: row.result, rank }
  }
  if (!passed || !sample) return { ...report, passed, verification: null }

  const start = now()
  let outcome: 'passed' | 'failed' | 'disagreed'
  try {
    const result = execute({ ...sample.task, purpose: 'audit' })
    if (result.exit !== 0 || !result.passed) outcome = 'failed'
    else
      outcome = isDeepStrictEqual(result, sample.result)
        ? 'passed'
        : 'disagreed'
  } catch {
    outcome = 'failed'
  }
  return {
    ...report,
    passed: outcome === 'passed',
    verification: {
      task: sample.task.file,
      outcome,
      durationMs: now() - start,
    },
  }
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
  const receipts = new Map<string, { id: number; durationMs: number }>()
  return function run(
    credential: symbol | undefined,
    cwd: string,
    task: PureFile,
    execute: (cwd: string, task: PureFile) => Result,
  ): Execution {
    const key = observe(cwd, task, files)
    if (!key || !credential)
      return { cache: 'disabled', result: execute(cwd, task) }
    const expected = expectedResult(task)
    const entry = restore(remote, credential, key)
    const receipt = receipts.get(key)
    if (
      entry.cache === 'hit' &&
      receipt?.id === entry.id &&
      entry.value === JSON.stringify(expected) &&
      observe(cwd, task, files) === key
    )
      return {
        cache: 'hit',
        source: 'remote',
        avoidedMs: receipt.durationMs,
        result: expected,
      }

    const start = now()
    const result = execute(cwd, task)
    const durationMs = now() - start
    if (
      isDeepStrictEqual(result, expected) &&
      observe(cwd, task, files) === key
    ) {
      try {
        const id = remote.upload(credential, key, JSON.stringify(result))
        receipts.set(key, { id, durationMs })
      } catch {
        // A read-only handle still gets the fresh result.
      }
    }
    return { cache: entry.cache === 'hit' ? 'miss' : entry.cache, result }
  }
}
