import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { mock } from 'node:test'
import { Effect, Stream } from 'effect'
import { localSandboxProvider } from '../../src/sandbox/local.ts'

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const provider = yield* localSandboxProvider({ root: process.cwd() })
      const box = yield* provider.create({ id: 'abandoned' })
      if (process.argv[2] === 'managed' || process.argv[2] === 'detached') {
        const survivor = yield* box.spawn(
          [
            process.execPath,
            join(import.meta.dirname, 'survivor.ts'),
            process.argv[2],
          ],
          { env: {} },
        )
        yield* survivor.end
        process.kill(process.pid, 'SIGKILL')
      }
      if (process.argv[2] === 'registering') {
        const { open } = fs
        mock.method(fs, 'open', (path: string, flags: string) => {
          if (path === process.cwd()) process.kill(process.pid, 'SIGKILL')
          return open(path, flags)
        })
        syncBuiltinESMExports()
      }
      const command = yield* box.spawn(
        [
          '/bin/sh',
          '-c',
          `echo "$PPID" > guard
           trap '' TERM
           /bin/sleep 10 & first=$!
           /bin/sleep 10 & second=$!
           echo "$$ $first $second" > pids
           echo ready
           wait`,
        ],
        { env: {} },
      )
      yield* Stream.runHead(command.stdout)
      process.kill(process.pid, 'SIGKILL')
    }),
  ),
)
