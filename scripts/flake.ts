import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { files, probes, settings } from './probes.ts'

const seed = Number(process.argv[2])
if (
  !Number.isSafeInteger(seed) ||
  seed < 1 ||
  seed > 2147483647 ||
  process.argv.length !== 3
) {
  throw new Error('Usage: pnpm test:flake <seed from 1 to 2147483647>')
}
const revision = execFileSync('git', ['rev-parse', 'HEAD'], {
  encoding: 'utf8',
}).trim()
const dirty = execFileSync('git', ['status', '--porcelain']).length > 0
mkdirSync('.amp/out', { recursive: true })
const evidence = `${mkdtempSync('.amp/out/flake-')}/attempts.jsonl`
console.log(evidence)

function run(workers: number, shuffle: boolean, retry: boolean) {
  const start = {
    event: 'start',
    revision,
    dirty,
    seed,
    workers,
    shuffle,
    retry,
    files,
  }
  appendFileSync(evidence, `${JSON.stringify(start)}\n`)
  const result = spawnSync(
    process.execPath,
    [
      'node_modules/vitest/vitest.mjs',
      'run',
      ...files,
      ...settings(seed, workers, shuffle),
    ],
    {
      cwd: 'packages/engine',
      stdio: 'inherit',
      env: { ...process.env, NIGEL_FLAKE_LOG: resolve(evidence) },
    },
  )
  const last = JSON.parse(
    readFileSync(evidence, 'utf8').trimEnd().split('\n').at(-1) ?? '{}',
  )
  const complete =
    last.event === 'complete' &&
    last.reason !== 'interrupted' &&
    last.tiedTime &&
    files.every((file) => last.files.includes(file))
  if (!complete)
    console.error(
      'Incomplete fixture: expected the tied-time case and both files',
      ...files,
    )
  const status = result.status === 0 && !complete ? 1 : (result.status ?? 1)
  appendFileSync(
    evidence,
    `${JSON.stringify({ event: 'exit', status, signal: result.signal })}\n`,
  )
  return status
}

for (const { workers, shuffle } of probes) {
  const status = run(workers, shuffle, false)
  if (status !== 0) {
    process.exitCode = status
    run(workers, shuffle, true)
    break
  }
}
