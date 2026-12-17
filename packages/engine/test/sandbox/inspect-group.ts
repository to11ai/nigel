import childProcess, { type SpawnOptions } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { mock } from 'node:test'

// Preload in the guard. Release the editor only after ps has taken its snapshot.
const { spawn } = childProcess
mock.method(
  childProcess,
  'spawn',
  (program: string, args: string[], options: SpawnOptions) => {
    if (program !== '/bin/ps') return spawn(program, args, options)
    const ps =
      process.argv[3] === 'failed'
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
      appendFileSync(String(process.argv[2]), `${members.join(' ')}\n`)
    })
    return ps
  },
)
syncBuiltinESMExports()
