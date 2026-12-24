import childProcess, { type SpawnOptions } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { mock } from 'node:test'

const snapshots = String(process.argv[2])
const scenario = process.argv[3]
const retries = scenario === 'persistent' ? [50, 100, 200, 400] : []
let elapsed = 0
if (scenario) {
  mock.timers.enable({ apis: ['setTimeout'] })
  mock.method(performance, 'now', () => elapsed)
}

function advance(ms: number) {
  elapsed += ms
  mock.timers.tick(ms)
}

// Preload in the guard. Release the editor only after ps has taken its snapshot.
const { spawn } = childProcess
mock.method(
  childProcess,
  'spawn',
  (program: string, args: string[], options: SpawnOptions) => {
    if (program !== '/bin/ps') return spawn(program, args, options)
    const ps =
      scenario === 'failed'
        ? spawn('/bin/sh', ['-c', 'echo "$PPID $PPID"; exit 1'], options)
        : spawn(program, args, options)
    let output = ''
    ps.stdout?.on('data', (chunk) => {
      output += chunk
    })
    ps.once('close', () => {
      const members = []
      for (const [, pid, group] of output.matchAll(/(\d+)[ \t]+(\d+)/g)) {
        if (group === String(process.pid) && pid !== String(ps.pid))
          members.push(pid)
      }
      appendFileSync(snapshots, `${members.join(' ')}\n`)
      if (!scenario) return
      // Why: let the guard's close listener handle this snapshot before advancing.
      queueMicrotask(() => {
        const retry = retries.shift()
        if (retry) return advance(retry)
        advance(1199 - elapsed)
        appendFileSync(`${snapshots}.alive`, String(elapsed))
        advance(1)
      })
    })
    return ps
  },
)
syncBuiltinESMExports()
