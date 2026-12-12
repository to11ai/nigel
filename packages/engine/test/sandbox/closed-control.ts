import assert from 'node:assert/strict'
import childProcess, { type SpawnOptions } from 'node:child_process'
import { type EventEmitter, errorMonitor } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import { Socket } from 'node:net'
import { mock } from 'node:test'
import { Effect } from 'effect'
import { localSandboxProvider } from '../../src/sandbox/local.ts'

// Hold one write until the guard dies. At EOF readline detaches, then the
// socket flushes the pending write. An unhandled EPIPE ends this runner.
const request = process.argv[2] === 'request'
const { spawn } = childProcess
let failed = false
mock.method(
  childProcess,
  'spawn',
  (program: string, args: string[], options: SpawnOptions) => {
    const guard = spawn(program, args, options)
    const control = guard.stdio[3]
    assert(control instanceof Socket)
    const events: EventEmitter = control
    events.on(errorMonitor, (error: NodeJS.ErrnoException) => {
      assert.equal(error.code, 'EPIPE')
      failed = true
    })
    const breakPipe = () => {
      control.cork()
      guard.kill('SIGKILL')
    }
    if (request) breakPipe()
    else control.once('data', breakPipe)
    return guard
  },
)
syncBuiltinESMExports()

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const provider = yield* localSandboxProvider({ root: process.cwd() })
      const box = yield* provider.create({ id: 'guard' })
      const child = yield* box.spawn(['/bin/true'], { env: {} })
      assert.equal((yield* child.end).kind, request ? 'signaled' : 'exited')
    }),
  ),
)
assert(failed)
