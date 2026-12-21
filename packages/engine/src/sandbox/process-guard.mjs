import { spawn } from 'node:child_process'
import { closeSync } from 'node:fs'
import { Socket } from 'node:net'
import { createInterface } from 'node:readline'

/**
 * @typedef {{command: readonly string[], env: Readonly<Record<string,string>>, cwd: string, killDelayMs: number}} GuardRequest
 * @typedef {{kind: 'exited', code: number} | {kind: 'signaled', signal: string} | {kind: 'not_started', detail: string}} GuardResult
 */

/**
 * @param {readonly string[]} command
 * @param {Readonly<Record<string,string>>} env
 * @param {Pick<import('node:child_process').SpawnOptions,'cwd'|'detached'|'stdio'>} options
 */
export function startProcess([program, ...args], env, options) {
  // Why an own, undefined key: Node otherwise copies the runner's coverage path.
  const variables = Object.create(null)
  variables.NODE_V8_COVERAGE = undefined
  return spawn(program ?? '', args, {
    ...options,
    env: Object.freeze(Object.assign(variables, env)),
  })
}

// Only the guard can signal the group. Its own PID cannot be reused while
// it is making the call, even after the command and all its children exit.
function supervise() {
  const control = new Socket({ fd: 3, readable: true, writable: true })
  const killGroup = () => process.kill(-process.pid, 'SIGKILL')
  // A runner can disappear during a request or while we report the result.
  // Handle EOF before readline can deliver a truncated request.
  control.once('end', killGroup)
  control.on('error', killGroup)
  const lines = createInterface({ input: control })
  process.on('SIGTERM', () => {})
  let finished = false
  /** @type {NodeJS.Timeout | undefined} */
  let escalation
  let deadline = 0
  let retryMs = 50
  // The guard itself keeps the group alive. If it is alone, skip the rest
  // of the grace period. Failure to inspect never cancels escalation.
  function checkMembers() {
    if (!finished || !escalation || performance.now() >= deadline) return
    let ps
    try {
      ps = startProcess(
        ['/bin/ps', '-A', '-o', 'pid=,pgid='],
        {},
        { stdio: ['ignore', 'pipe', 'ignore'] },
      )
    } catch {
      return
    }
    let failed = false
    ps.on('error', () => {
      failed = true
    })
    let members = false
    let owner = false
    if (!ps.stdout) return
    const rows = createInterface({ input: ps.stdout })
    rows.on('error', () => {
      failed = true
    })
    rows.on('line', (line) => {
      if (!/^\s*\d+\s+\d+\s*$/.test(line)) failed = true
      const [pid, group] = line.trim().split(/\s+/).map(Number)
      if (group === process.pid && pid === process.pid) owner = true
      if (group === process.pid && pid !== process.pid && pid !== ps.pid)
        members = true
    })
    ps.once('close', (code) => {
      if (code !== 0 || failed || !owner || performance.now() >= deadline)
        return
      // Only a completed snapshot can schedule another. The original group
      // kill also ends any pending timer or in-flight inspection.
      if (members) {
        if (performance.now() + retryMs < deadline)
          setTimeout(checkMembers, retryMs)
        retryMs = Math.min(500, retryMs * 2)
        return
      }
      clearTimeout(escalation)
      control.off('end', killGroup)
      control.end()
    })
  }
  /** @param {GuardResult} result */
  function report(result) {
    finished = true
    control.write(`${JSON.stringify(result)}\n`)
    checkMembers()
  }
  lines.once('line', (line) => {
    /** @type {GuardRequest} */
    const { command, env, cwd, killDelayMs } = JSON.parse(line)
    try {
      const child = startProcess(command, env, { cwd, stdio: [4, 5, 6] })
      child.once('error', (error) =>
        report({ kind: 'not_started', detail: error.message }),
      )
      child.once('exit', (code, signal) =>
        report(
          code === null
            ? { kind: 'signaled', signal: String(signal) }
            : { kind: 'exited', code },
        ),
      )
    } catch (cause) {
      report({ kind: 'not_started', detail: String(cause) })
    } finally {
      // The command inherited the three pipes. Retaining a second copy
      // here would hide EOF from readers until the scope closes.
      for (const fd of [4, 5, 6]) closeSync(fd)
    }
    lines.once('line', () => {
      process.kill(-process.pid, 'SIGTERM')
      deadline = performance.now() + killDelayMs
      escalation = setTimeout(killGroup, killDelayMs)
      checkMembers()
    })
  })
}

if (import.meta.main) supervise()
