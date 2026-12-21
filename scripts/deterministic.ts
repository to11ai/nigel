import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { scenarios, select } from '../packages/engine/test/e2e/scenarios.ts'

const { GITHUB_EVENT_NAME: event, SCHEDULE, CREATED, RUNNER_TEMP } = process.env
if (
  !RUNNER_TEMP ||
  !['schedule', 'workflow_dispatch', 'push'].includes(event ?? '')
) {
  throw new Error('Expected a deterministic acceptance run')
}

function scheduleDelay() {
  const hour = /^17 (0|6|12|18) \* \* \*$/.exec(SCHEDULE ?? '')?.[1]
  const created = Date.parse(CREATED ?? '')
  if (event !== 'schedule' || !hour || !Number.isFinite(created)) return null
  const slot = new Date(created)
  slot.setUTCHours(Number(hour), 17, 0, 0)
  if (slot.getTime() > created) slot.setUTCDate(slot.getUTCDate() - 1)
  return created - slot.getTime()
}

const revision = execFileSync('git', ['rev-parse', 'HEAD'], {
  encoding: 'utf8',
}).trim()
const dir = mkdtempSync(join(RUNNER_TEMP, 'suite-'))
const path = join(dir, 'states')
const start = performance.now()
const result =
  revision === process.env.GITHUB_SHA &&
  process.env.INSTALL_OUTCOME === 'success'
    ? spawnSync('pnpm', ['test:e2e'], {
        stdio: 'ignore',
        env: { ...process.env, NIGEL_CASE_STATES: path },
      })
    : null
const executionMs = result && Math.round(performance.now() - start)
const raw = existsSync(path) ? readFileSync(path, 'utf8') : ''
rmSync(dir, { recursive: true })
const count = select([]).length
const states =
  raw.length === count && /^[PF?]+$/.test(raw) ? raw : '?'.repeat(count)
const outcomes: Record<string, string> = {}
let offset = 0
for (const [scenario, [, ...cases]] of scenarios) {
  outcomes[scenario] = states.slice(offset, offset + cases.length)
  offset += cases.length
}
const passed = result?.status === 0 && states === 'P'.repeat(count)
console.log(
  JSON.stringify({
    event,
    revision,
    attempt: Number(process.env.GITHUB_RUN_ATTEMPT),
    scheduleDelayMs: scheduleDelay(),
    executionMs,
    scenarios: outcomes,
    passed,
  }),
)
if (!passed) process.exitCode = 1
