import { randomUUID } from 'node:crypto'
import { open, rm, writeFile } from 'node:fs/promises'
import { Socket } from 'node:net'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough, type Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { Effect, Sink, Stream } from 'effect'
import { defaults } from '../store/defaults.ts'
import {
  type GuardRequest,
  type GuardResult,
  startProcess,
} from './process-guard.mjs'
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
  pipe.once('close', () => buffer.end())
  pipe.pipe(buffer)
  const stream = Stream.fromAsyncIterable<Uint8Array, SandboxError>(
    buffer,
    pipeError,
  )
  // After the guard stops, copy the tail without waiting for a slow or
  // absent reader. A process outside the group can still hold the pipe.
  const drain = Effect.callback<void>((resume) => {
    if (pipe.closed) return resume(Effect.void)
    pipe.once('close', () => resume(Effect.void))
    pipe.unpipe(buffer)
    let remaining = defaults.local.drainBytes
    pipe.on('data', (bytes: Buffer) => {
      if (!buffer.destroyed) buffer.write(bytes.subarray(0, remaining))
      remaining -= bytes.length
      if (remaining <= 0) pipe.destroy()
    })
    pipe.resume()
  })
  return { stream, drain }
}

export function groupExists(pid: number) {
  try {
    return process.kill(-pid, 0)
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return false
    if (code === 'EPERM') return true
    throw cause
  }
}

export const workPrefix = '.nigel-work-'

async function syncDirectory(path: string) {
  const folder = await open(path, 'r')
  try {
    await folder.sync()
  } finally {
    await folder.close()
  }
}

export async function guardedProcess(
  dir: string,
  isClosed: () => boolean,
  command: readonly string[],
  env: Readonly<Record<string, string>>,
  cwd: string,
  killDelayMs: number,
): Promise<{ handle: Process; stop: Effect.Effect<void> }> {
  const guard = fileURLToPath(new URL('./process-guard.mjs', import.meta.url))
  const launch = randomUUID()
  let child: ReturnType<typeof startProcess>
  try {
    child = startProcess(
      [process.execPath, guard, launch],
      {},
      {
        detached: true,
        stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
      },
    )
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
  const result = Promise.withResolvers<GuardResult>()
  const closed = Promise.withResolvers<void>()
  child.once('error', (error) => {
    result.resolve({ kind: 'not_started', detail: error.message })
    closed.resolve()
  })
  const end: Effect.Effect<ProcessEnd> = Effect.promise(() => result.promise)
  // Node can run out of descriptors before it creates any pipes.
  const pipes = child.stdio ?? []
  const [control, input, stdout, stderr] = pipes.slice(3)
  if (
    !child.pid ||
    !(input instanceof Socket) ||
    !(stdout instanceof Socket) ||
    !(stderr instanceof Socket) ||
    !(control instanceof Socket)
  ) {
    for (const pipe of pipes) pipe?.destroy()
    // No request has left the runner. Only the newly spawned guard can
    // exist, and a failed spawn without a pid reports its own error.
    if (child.pid) {
      result.resolve({ kind: 'not_started', detail: 'Incomplete guard pipes.' })
      child.once('exit', () => closed.resolve())
      child.kill('SIGKILL')
    }
    return {
      handle: {
        stdin: Sink.fail(pipeError(undefined)),
        stdout: Stream.empty,
        stderr: Stream.empty,
        end,
      },
      stop: Effect.promise(() => closed.promise),
    }
  }
  const pid = child.pid
  // Readline detaches at EOF, before a pending write can emit EPIPE.
  // The guard's exit still settles the result and the scope.
  control.on('error', () => {})
  const lines = createInterface({ input: control })
  lines.on('error', () => {})
  lines.once('line', (line) => result.resolve(JSON.parse(line)))
  const drained = new Promise<void>((resolve) =>
    control.once('close', () => resolve()),
  )
  child.once('exit', async (_code, signal) => {
    await drained
    result.resolve(
      signal
        ? { kind: 'signaled', signal }
        : {
            kind: 'not_started',
            detail: 'The process guard exited without a result.',
          },
    )
    closed.resolve()
  })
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
  const out = output(stdout)
  const error = output(stderr)
  const handle = {
    stdin,
    stdout: out.stream,
    stderr: error.stream,
    end,
  }
  const record = join(dir, workPrefix + launch)
  const request: GuardRequest = { command, env, cwd, killDelayMs }
  let registered = false
  try {
    const line = `${JSON.stringify(request)}\n`
    await writeFile(
      record,
      JSON.stringify({ sandbox: basename(dir), guard: pid, launch }),
      {
        flag: 'wx',
        mode: 0o600,
        flush: true,
      },
    )
    await syncDirectory(dir)
    await syncDirectory(dirname(dir))
    registered = true
    if (isClosed()) throw new Error('Sandbox closed during registration.')
    control.write(line)
  } catch (cause) {
    result.resolve({ kind: 'not_started', detail: String(cause) })
    control.destroy()
  }
  const stop = Effect.gen(function* () {
    if (!control.destroyed) control.write('stop\n')
    yield* Effect.promise(() => closed.promise)
    input.destroy()
    yield* Effect.timeoutOption(
      Effect.interruptible(
        Effect.all([out.drain, error.drain], { concurrency: 'unbounded' }),
      ),
      killDelayMs,
    )
    stdout.destroy()
    stderr.destroy()
    // SIGKILL ends the owner too. A descendant can still be exiting, but
    // a reused number or an unreaped zombie can stay visible indefinitely.
    for (let waited = 0; groupExists(pid); waited += 10) {
      if (waited >= killDelayMs)
        return yield* Effect.die(
          new Error(`Process group ${pid} is still present.`),
        )
      yield* Effect.sleep(10)
    }
    if (registered) yield* Effect.promise(() => rm(record, { force: true }))
  })
  return { handle, stop }
}
