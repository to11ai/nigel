import { Effect, Stream } from 'effect'
import { localSandboxProvider } from '../../src/sandbox/local.ts'

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const provider = yield* localSandboxProvider({ root: process.cwd() })
      const box = yield* provider.create({ id: 'abandoned' })
      const command = yield* box.spawn(
        [
          '/bin/sh',
          '-c',
          `trap '' TERM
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
