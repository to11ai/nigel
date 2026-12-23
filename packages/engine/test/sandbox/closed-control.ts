import assert from 'node:assert/strict'
import childProcess, { type SpawnOptions } from 'node:child_process'
import { type EventEmitter, errorMonitor } from 'node:events'
import { closeSync, openSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { Socket } from 'node:net'
import { mock } from 'node:test'
import { Effect } from 'effect'
import { localSandboxProvider } from '../../src/sandbox/local.ts'

// Hold one write until the guard dies. At EOF readline detaches, then the
// socket flushes the pending write. An unhandled EPIPE ends this runner.
const request = process.argv[2] === 'request'
const incomplete = process.argv[2] === 'incomplete'
const exhausted = process.argv[2] === 'exhausted'
const { spawn } = childProcess
let failed = false
mock.method(
  childProcess,
  'spawn',
  (program: string, args: string[], options: SpawnOptions) => {
    if (exhausted) {
      const files: number[] = []
      try {
        assert.throws(
          () => {
            while (files.length < 64) files.push(openSync('/dev/null', 'r'))
          },
          { code: 'EMFILE' },
        )
        return spawn(program, args, options)
      } finally {
        for (const fd of files) closeSync(fd)
      }
    }
    const guard = spawn(program, args, options)
    if (incomplete) {
      guard.stdio.pop()?.destroy()
      guard.once('exit', () => {
        failed = guard.stdio.every((pipe) => !pipe || pipe.destroyed)
      })
      return guard
    }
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
    if (request) {
      const write = control.write.bind(control)
      mock.method(
        control,
        'write',
        (chunk: string) => {
          breakPipe()
          return write(chunk)
        },
        { times: 1 },
      )
    } else control.once('data', breakPipe)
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
      const end = yield* child.end.pipe(
        /* external deadline: guard never reports a broken pipe */ Effect.timeout(
          '1 second',
        ),
      )
      if (exhausted) {
        assert(end.kind === 'not_started')
        assert.match(end.detail, /EMFILE/)
        failed = true
        return
      }
      assert.equal(
        end.kind,
        incomplete ? 'not_started' : request ? 'signaled' : 'exited',
      )
    }),
  ),
)
assert(failed)
