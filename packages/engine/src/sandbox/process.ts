import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { PassThrough, type Readable } from 'node:stream'
import { Clock, Effect, Sink, Stream } from 'effect'
import { type Process, type ProcessEnd, SandboxError } from './types.ts'

function pipeError(cause: unknown) {
  return new SandboxError({
    reason: 'ended',
    message: 'The command pipe closed.',
    cause,
  })
}

function output(pipe: Readable) {
  // Node drains unread pipes on exit. Keep the bytes for a later reader.
  const buffer = new PassThrough()
  buffer.on('error', () => {})
  buffer.once('close', () => pipe.resume())
  pipe.on('error', (error) => buffer.destroy(error))
  pipe.pipe(buffer)
  return Stream.fromAsyncIterable<Uint8Array, SandboxError>(buffer, pipeError)
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0) {
  try {
    return process.kill(-pid, signal)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw cause
  }
}

export function startProcess(
  command: readonly string[],
  env: Readonly<Record<string, string>>,
  cwd: string,
  killDelayMs: number,
): { handle: Process; stop: Effect.Effect<void> } {
  const [program, ...args] = command
  let child: ChildProcessWithoutNullStreams
  try {
    // Why an own, undefined key: Node otherwise copies the runner's coverage path.
    const variables: NodeJS.ProcessEnv = Object.create(null)
    variables.NODE_V8_COVERAGE = undefined
    child = spawn(program ?? '', args, {
      cwd,
      detached: true,
      // Fail the start if Node tries to add its permission flags to NODE_OPTIONS.
      env: Object.freeze(Object.assign(variables, env)),
    })
  } catch (cause) {
    return {
      handle: {
        stdin: Sink.fail(pipeError(cause)),
        stdout: Stream.empty,
        stderr: Stream.empty,
        end: Effect.succeed({ kind: 'not_started', detail: String(cause) }),
      },
      stop: Effect.void,
    }
  }
  const result = Promise.withResolvers<ProcessEnd>()
  child.once('error', (error) =>
    result.resolve({ kind: 'not_started', detail: error.message }),
  )
  const end = Effect.promise(() => result.promise)
  // Node can run out of descriptors before it creates any pipes.
  if (!child.stdin)
    return {
      handle: {
        stdin: Sink.fail(pipeError(undefined)),
        stdout: Stream.empty,
        stderr: Stream.empty,
        end,
      },
      stop: Effect.void,
    }
  let group = child.pid
  child.once('exit', (code, signal) => {
    // Forget a vanished group before the system can reuse its number.
    if (group && !signalGroup(group, 0)) group = undefined
    result.resolve(
      code === null
        ? { kind: 'signaled', signal: String(signal) }
        : { kind: 'exited', code },
    )
  })
  const input = child.stdin
  // A failed write reports the error to its callback and emits it as well.
  input.on('error', () => {})
  const write = (chunk: Uint8Array) =>
    Effect.callback<void, SandboxError>((resume) => {
      input.write(chunk, (error) =>
        resume(error ? Effect.fail(pipeError(error)) : Effect.void),
      )
    })
  const stdin = Sink.forEach(write).pipe(
    Sink.ensuring(Effect.sync(() => input.end())),
  )
  const stop = Effect.gen(function* () {
    if (group && signalGroup(group, 'SIGTERM')) {
      // The leader can exit while its children still hold the group.
      const start = yield* Clock.currentTimeNanos
      while (group && signalGroup(group, 0)) {
        const elapsed =
          Number((yield* Clock.currentTimeNanos) - start) / 1_000_000
        if (elapsed >= killDelayMs) {
          signalGroup(group, 'SIGKILL')
          break
        }
        yield* Effect.sleep(Math.min(25, killDelayMs - elapsed))
      }
    }
    yield* end
  })
  return {
    handle: {
      stdin,
      stdout: output(child.stdout),
      stderr: output(child.stderr),
      end,
    },
    stop,
  }
}
