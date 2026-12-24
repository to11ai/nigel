import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { globSync, readFileSync } from 'node:fs'
import { sep } from 'node:path'
import { inventory } from './ci-trials.ts'

type Timing = { file: string; importMs: number; testMs: number }
type Result = Timing & { project: string; cases: string[] }
const engine = 'packages/engine'

export function partition(files: string[], history: Timing[], count: number) {
  assert(Number.isSafeInteger(count) && count > 0 && count <= files.length)
  assert.equal(new Set(files).size, files.length, 'Repeated file')
  const weights = new Map<string, number>()
  for (const { file, importMs, testMs } of history) {
    assert(typeof file === 'string' && file && !weights.has(file))
    const ms = importMs + testMs
    assert(Number.isFinite(importMs) && importMs >= 0)
    assert(
      Number.isFinite(testMs) && testMs >= 0 && Number.isFinite(ms) && ms > 0,
    )
    weights.set(file, ms)
  }
  const sorted = [...weights.values()].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  const upper = sorted[middle] ?? 600
  const lower = sorted[middle - 1] ?? upper
  const median = sorted.length % 2 ? upper : lower + (upper - lower) / 2
  const weighted = files.map((file) => ({
    file,
    ms: weights.get(file) ?? median,
  }))
  weighted.sort((a, b) => b.ms - a.ms || (a.file < b.file ? -1 : 1))
  const shards = Array.from({ length: count }, () => ({
    files: [] as string[],
    weightMs: 0,
  }))
  for (const { file, ms } of weighted) {
    const next = shards.reduce((a, b) => (a.weightMs <= b.weightMs ? a : b))
    next.files.push(file)
    next.weightMs += ms
  }
  return shards
}

export function replay(files: string[], history: Timing[], count: number) {
  assert(!process.env.NIGEL_TEST_DATABASE_URL, 'Use embedded PostgreSQL')
  const plan = partition(files, history, count)
  const clusters = new Set<string>()
  const start = performance.now()
  const shards = plan.map(({ files, weightMs }) => {
    const before = performance.now()
    const child = spawnSync(
      process.execPath,
      ['test/helpers/run-shard.ts', ...files],
      {
        cwd: engine,
        stdio: ['ignore', 2, 2, 'pipe'],
        timeout: 600_000,
        maxBuffer: 8 * 1024 * 1024,
      },
    )
    const ms = Math.round(performance.now() - before)
    if (child.error) throw child.error
    assert.equal(
      child.status,
      0,
      `Shard failed: ${child.signal ?? child.status}`,
    )
    const report = child.output[3]?.toString()
    assert(report, 'Missing shard report')
    const { cluster, results }: { cluster: string | null; results: Result[] } =
      JSON.parse(report)
    assert.deepEqual(results.map(({ file }) => file).sort(), files.toSorted())
    if (results.some(({ project }) => project === 'database')) {
      assert(
        cluster && !clusters.has(cluster),
        'Missing or shared PostgreSQL cluster',
      )
      clusters.add(cluster)
    }
    return { weightMs, ms, cluster, results }
  })
  const elapsedMs = Math.round(performance.now() - start)
  const observed = shards.flatMap(({ results }) =>
    results.map(({ file }) => file),
  )
  assert.deepEqual(inventory(new Set(files), observed), {
    missing: [],
    unexpected: [],
    duplicate: [],
  })
  return {
    elapsedMs,
    longestMs: Math.max(...shards.map(({ ms }) => ms)),
    workMs: shards.reduce((sum, { ms }) => sum + ms, 0),
    shards,
  }
}

if (import.meta.main) {
  const [count, previous, extra] = process.argv.slice(2)
  assert(count && !extra, 'Usage: node scripts/shards.ts COUNT [previous.json]')
  const files = globSync('test/**/*.test.ts', { cwd: engine }).map((file) =>
    file.split(sep).join('/'),
  )
  const history = previous
    ? JSON.parse(readFileSync(previous, 'utf8')).shards.flatMap(
        ({ results }: { results: Timing[] }) => results,
      )
    : []
  console.log(JSON.stringify(replay(files, history, Number(count))))
}
