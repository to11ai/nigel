import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { files, probes, settings } from './probes.ts'

const {
  GITHUB_EVENT_NAME: event,
  GITHUB_RUN_ID: run,
  RUNNER_TEMP,
  SEED,
} = process.env
if (
  !RUNNER_TEMP ||
  !run ||
  !/^\d+$/.test(run) ||
  (event !== 'schedule' && event !== 'workflow_dispatch')
)
  throw Error('Expected a scheduled or manual campaign')

const revision = execFileSync('git', ['rev-parse', 'HEAD'], {
  encoding: 'utf8',
}).trim()
const seed = SEED ? Number(SEED) : Number(BigInt(run) % 2147483647n) + 1
const attempt = Number(process.env.GITHUB_RUN_ATTEMPT)
const startMs = Number(process.env.START_MS)
const timed =
  Number.isSafeInteger(startMs) && startMs > 0 && startMs <= Date.now()
const dir = mkdtempSync(join(RUNNER_TEMP, 'campaign-'))

function results(path: string) {
  const rows = []
  try {
    for (const line of readFileSync(path, 'utf8').trimEnd().split('\n'))
      rows.push(JSON.parse(line))
  } catch {
    // Keep the cases already reported before an interrupted write.
    rows.push(null)
  }
  return rows
}

function caseId(row: { id?: unknown }) {
  return typeof row?.id === 'string' &&
    /^-?\d+(?:_\d+)*$/.test(row.id) &&
    row.id.length <= 64
    ? row.id
    : null
}

function observe(
  path: string,
  phase: string,
  status: number | null,
  control: Set<string> | undefined,
) {
  const rows = results(path)
  const end = rows.at(-1)
  if (end?.event === 'complete') rows.pop()
  const cases = rows.filter((row) => row?.event === 'case')
  const order = cases.map(caseId)
  const firstFailedCase = caseId(cases.find((row) => row.state === 'failed'))
  const matrix = cases.find(
    (row) => row.file === 'test/crash/matrix.crash.ts',
  )?.matrix
  const drops =
    Number.isSafeInteger(matrix?.drops) && matrix.drops > 0
      ? matrix.drops
      : null
  const firstFailedDrop =
    Number.isSafeInteger(matrix?.firstFailedDrop) &&
    matrix.firstFailedDrop > 0 &&
    matrix.firstFailedDrop <= drops
      ? matrix.firstFailedDrop
      : null
  const complete =
    end?.event === 'complete' &&
    end.unhandledErrors === 0 &&
    end.count === cases.length &&
    rows.length === cases.length &&
    cases.length <= 1024 &&
    !order.includes(null) &&
    new Set(order).size === cases.length &&
    cases.every((row) => row.state === 'passed' || row.state === 'failed')
  const comparable =
    phase === 'crash'
      ? drops !== null && matrix.firstFailedDrop === firstFailedDrop
      : end?.tiedTime === true &&
        files.every((file) => cases.some((row) => row.file === file)) &&
        (phase === 'control' ||
          (control?.size === cases.length &&
            order.every((id) => id && control.has(id))))
  let outcome = 'inconclusive'
  if (complete && comparable) {
    if (
      status === 0 &&
      end.reason === 'passed' &&
      !firstFailedCase &&
      !firstFailedDrop
    )
      outcome = 'passed'
    if (
      status === 1 &&
      end.reason === 'failed' &&
      firstFailedCase &&
      phase !== 'control'
    )
      outcome = phase === 'crash' && !firstFailedDrop ? 'failed' : 'new_failure'
  }
  return {
    order: order.slice(0, 1024),
    firstFailedCase,
    drops,
    firstFailedDrop,
    status,
    outcome,
  }
}

const phases = [
  ...probes,
  { phase: 'crash', workers: 1, shuffle: false },
] as const
let firstFailure: string | null = null
if (
  revision !== process.env.GITHUB_SHA ||
  process.env.INSTALL_OUTCOME !== 'success' ||
  !timed ||
  !Number.isInteger(seed) ||
  seed < 1 ||
  seed > 2147483647
) {
  firstFailure = 'setup'
} else {
  let control: Set<string> | undefined
  for (const { phase, workers, shuffle } of phases) {
    const start = performance.now()
    const path = join(dir, phase)
    const command =
      phase === 'crash'
        ? ['test:crash']
        : ['--filter', '@nigel/engine', 'exec', 'vitest', 'run', ...files]
    const { status } = spawnSync(
      'pnpm',
      [...command, ...settings(seed, workers, shuffle)],
      {
        stdio: 'ignore',
        env: {
          ...process.env,
          NIGEL_CRASH_POINT: undefined,
          NIGEL_FLAKE_LOG: path,
        },
      },
    )
    const report = observe(path, phase, status, control)
    if (report.outcome !== 'passed') firstFailure ??= phase
    else if (phase === 'control')
      control = new Set(report.order.filter((id) => id !== null))
    console.log(
      JSON.stringify({
        phase,
        seed,
        workers,
        shuffle,
        ...report,
        executionMs: Math.round(performance.now() - start),
      }),
    )
  }
}
rmSync(dir, { recursive: true })
const runnerMs = timed ? Date.now() - startMs : null
const targetMs = 30 * 60 * 1000
const passed = firstFailure === null && attempt === 1
console.log(
  JSON.stringify({
    event,
    run,
    attempt,
    revision,
    firstFailure,
    runnerMs,
    targetMs,
    withinTarget: runnerMs === null ? null : runnerMs <= targetMs,
    passed,
  }),
)
if (!passed) process.exitCode = 1
