import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { PassThrough, type Readable } from 'node:stream'
import { Clock, Effect, Fiber, type Scope, Sink, Stream } from 'effect'
import { type Process, type ProcessEnd, SandboxError } from './types.ts'

function pipeError(cause: unknown) {
  return new SandboxError({
    reason: 'ended',
    message: 'The command pipe closed.',
    cause,
  })
}

function output(pipe: Readable) {
  // Keep early bytes across a fast exit. A full buffer pauses the pipe,
  // so callers drain both streams concurrently with waiting for the exit.
  const buffer = new PassThrough()
  buffer.on('error', () => {})
  buffer.once('close', () => pipe.resume())
  pipe.on('error', (error) => buffer.destroy(error))
  pipe.pipe(buffer)
  return Stream.fromAsyncIterable<Uint8Array, SandboxError>(buffer, pipeError)
}

function send(target: number, signal: NodeJS.Signals | 0) {
  try {
    return process.kill(target, signal)
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return false
    if (code === 'EPERM' && signal === 0) return true
    throw cause
  }
}

export const startProcess = Effect.fnUntraced(function* (
  command: readonly string[],
  env: Readonly<Record<string, string>>,
  cwd: string,
  killDelayMs: number,
): Effect.fn.Return<
  { handle: Process; stop: Effect.Effect<void> },
  never,
  Scope.Scope
> {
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
  const pid = child.pid
  let exited = false
  let retired = false
  function signalGroup(signal: NodeJS.Signals | 0) {
    if (!pid || retired) return false
    // After reaping our leader, a live process with its PID belongs to a
    // different lifetime. Check again before escalation, even between polls.
    if ((exited && send(pid, 0)) || !send(-pid, signal)) retired = true
    return !retired
  }
  child.once('exit', (code, signal) => {
    exited = true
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
  const handle = {
    stdin,
    stdout: output(child.stdout),
    stderr: output(child.stderr),
    end,
  }
  // A service started in the background can outlive its command. Retire
  // the number when the group empties, not at the end of a long-lived scope.
  const watcher = yield* Effect.forkScoped(
    Effect.gen(function* () {
      yield* end
      while (signalGroup(0)) yield* Effect.sleep(25)
    }),
  )
  const stop = Effect.gen(function* () {
    yield* Fiber.interrupt(watcher)
    if (signalGroup('SIGTERM')) {
      // The leader can exit while its children still hold the group.
      const start = yield* Clock.currentTimeNanos
      while (signalGroup(0)) {
        const elapsed =
          Number((yield* Clock.currentTimeNanos) - start) / 1_000_000
        if (elapsed >= killDelayMs) {
          signalGroup('SIGKILL')
          break
        }
        yield* Effect.sleep(Math.min(25, killDelayMs - elapsed))
      }
    }
    yield* end
  })
  return { handle, stop }
})
