import { createHash } from 'node:crypto'
import { type BigIntStats, createReadStream } from 'node:fs'
import {
  link,
  lstat,
  mkdtemp,
  mkdtempDisposable,
  open,
  rename,
  rmdir,
  unlink,
} from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { Effect, Result, Schema, Stream } from 'effect'
import { pathFault } from '../definition/file-path.ts'
import { eventTypes } from '../store/event-types.ts'
import { isId } from '../store/ids.ts'
import { isRemovalMark } from '../store/structure.ts'
import { configuredClient, readFault } from './client.ts'
import type { parse } from './commands.ts'
import { jsonLine, type renderer } from './render.ts'
import type { CliIo } from './run.ts'
import { bytes, incompatible, snapshot } from './show.ts'

type Style = ReturnType<typeof renderer>
type Options = ReturnType<typeof parse>
const integrity = {
  code: 'file_integrity_error',
  message: 'File size or SHA-256 did not match. Discard the download.',
}
const failed = {
  code: 'failed',
  message:
    'Cannot save the download. Check the destination and available space.',
}

const missing = {
  code: 'file_not_found',
  message: 'No file at this path or cursor. Check task files.',
}
const removed = {
  code: 'file_removed',
  message: 'This file version was removed.',
}

function fileFault(error: Parameters<typeof readFault>[0]) {
  if (error._tag === 'ApiError') {
    switch (error.error.code) {
      case 'not_found':
        return {
          code: 'not_found',
          message:
            'Check the task reference and whether the event is still retained.',
        }
      case 'capacity_exceeded':
        return {
          code: 'capacity_exceeded',
          message: 'Too many downloads. Try again later.',
        }
      case 'file_not_found':
        return missing
      case 'file_removed':
        return removed
      case 'file_integrity_error':
        return integrity
      case 'file_unavailable':
        return {
          code: 'file_unavailable',
          message: 'Storage unavailable. Try again later.',
        }
      case 'invalid_cursor':
        return {
          code: 'invalid_cursor',
          message: 'Invalid cursor.',
          ...(error.error.field === 'cursor' && { field: 'cursor' }),
        }
    }
  }
  return readFault(error)
}

const select = Effect.fnUntraced(function* (
  reference: string,
  options: Options,
  io: CliIo,
) {
  const client = yield* configuredClient(io.env ?? {})
  if (options.cursor) {
    const id = isId('tsk', reference)
      ? reference
      : (yield* snapshot(client, reference)).id
    const event = yield* client
      .event(id, options.cursor)
      .pipe(Effect.mapError(fileFault))
    if (event.task !== id) return yield* Effect.fail(incompatible)
    const { payload, cursor, trust } = event
    if (event.type !== 'artifact.added') return yield* Effect.fail(missing)
    if (isRemovalMark(payload)) return yield* Effect.fail(removed)
    if (event.v !== 1) return yield* Effect.fail(incompatible)
    const attachment = yield* Schema.decodeUnknownEffect(
      eventTypes['artifact.added'].payload,
    )(payload).pipe(Effect.mapError(() => incompatible))
    if (!('path' in attachment)) return yield* Effect.fail(missing)
    const { path, stage, size, digest } = attachment
    return { client, id, file: { path, stage, size, digest, cursor, trust } }
  }
  const task = yield* snapshot(client, reference)
  const file = task.files.find((f) => f.path === options.path)
  if (!file) return yield* Effect.fail(missing)
  return { client, id: task.id, file }
})

type Selection = Effect.Success<ReturnType<typeof select>>

class DownloadWriteError extends Schema.TaggedError<DownloadWriteError>()(
  'DownloadWriteError',
  {
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

const transfer = Effect.fnUntraced(
  function* (
    { client, id, file }: Selection,
    write: (chunk: Uint8Array) => Promise<void>,
  ) {
    const response = yield* client
      .download(id, file.cursor)
      .pipe(Effect.mapError(fileFault))
    if (response.digest !== file.digest || response.size !== file.size)
      return yield* Effect.fail(integrity)
    yield* Stream.runForEach(response.bytes, (chunk) =>
      Effect.tryPromise({
        try: () => write(chunk),
        catch: (cause) =>
          new DownloadWriteError({ cause, message: failed.message }),
      }),
    ).pipe(
      Effect.mapError((error) =>
        error._tag === 'DownloadWriteError' ? failed : integrity,
      ),
    )
  },
  Effect.scoped,
  Effect.result,
)

async function existing(destination: string) {
  try {
    return await lstat(destination, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

const changed = {
  code: 'failed',
  message: 'Destination changed during download. Check it before retrying.',
}

async function replace(
  path: string,
  destination: string,
  old: BigIntStats,
  signal?: AbortSignal,
) {
  const current = await existing(destination)
  if (
    !current?.isFile() ||
    current.dev !== old.dev ||
    current.ino !== old.ino ||
    current.ctimeNs !== old.ctimeNs
  )
    return changed

  // Why separate from staging: failed restoration must survive staging cleanup.
  const dir = await mkdtemp(join(dirname(destination), '.nigel-backup-'))
  const backup = join(dir, 'original')
  try {
    signal?.throwIfAborted()
    await rename(destination, backup)
  } catch (error) {
    await rmdir(dir)
    throw error
  }

  let failure: typeof failed | undefined
  try {
    // Rename changes ctime. Check the file actually moved, then claim the
    // vacant name without replacing a concurrent save, even on rollback.
    const moved = await lstat(backup, { bigint: true })
    if (
      !moved.isFile() ||
      moved.dev !== old.dev ||
      moved.ino !== old.ino ||
      moved.mtimeNs !== old.mtimeNs ||
      moved.size !== old.size
    )
      failure = changed
    else {
      signal?.throwIfAborted()
      await link(path, destination)
    }
  } catch {
    failure = failed
  }
  if (failure) {
    try {
      await link(backup, destination)
    } catch {
      return {
        code: 'failed',
        message:
          'Cannot restore the destination safely. Recover the original from the backup.',
        backup,
      }
    }
  }
  const outcome = failure ? 'Destination restored.' : 'Verified download saved.'
  try {
    await unlink(backup)
  } catch {
    return {
      code: 'failed',
      message: `${outcome} Could not remove the backup.`,
      backup,
    }
  }
  try {
    await rmdir(dir)
  } catch {
    return {
      code: 'failed',
      message: `${outcome} Could not remove the empty backup directory.`,
    }
  }
  return failure
}

async function save(
  selection: Selection,
  destination: string,
  io: CliIo,
  options: Options,
  out: Style,
) {
  const old = await existing(destination)
  if (old && !old.isFile())
    return {
      code: 'failed',
      message: 'Choose a regular file, not a symlink or directory.',
    }
  if (old && !options.flags.has('--force')) {
    if (!io.tty || io.ci || options.flags.has('--json') || !io.readLine)
      return {
        code: 'failed',
        message:
          'Destination exists. Choose another file or use --force to replace it.',
      }
    for (;;) {
      io.signal?.throwIfAborted()
      io.stdout(
        `Destination:\n${out.quote(destination)}\n${out.command('? Replace this file? (y/N)')}`,
      )
      const answer = (
        await io.readLine(io.signal ?? new AbortController().signal)
      )
        ?.trim()
        .toLowerCase()
      if (answer === 'y' || answer === 'yes') break
      if (!answer || answer === 'n' || answer === 'no')
        return {
          code: 'failed',
          message: 'Download cancelled. Destination unchanged.',
        }
    }
  }
  await using dir = await mkdtempDisposable(
    join(dirname(destination), '.nigel-'),
  )
  const path = join(dir.path, 'file')
  {
    await using handle = await open(path, 'wx', 0o600)
    const progress =
      io.tty &&
      !io.ascii &&
      !io.ci &&
      !options.flags.has('--json') &&
      io.progress
    let count = 0
    let visible = false
    const timer = progress
      ? setInterval(() => {
          visible = true
          const percent = selection.file.size
            ? Math.floor((count * 100) / selection.file.size)
            : 100
          progress(`${bytes(count)} · ${percent}%`)
        }, 500)
      : undefined
    try {
      const result = await Effect.runPromise(
        transfer(selection, async (chunk) => {
          await handle.writeFile(chunk)
          count += chunk.byteLength
        }),
        { signal: io.signal },
      )
      if (Result.isFailure(result)) return result.failure
    } finally {
      clearInterval(timer)
      if (visible) io.progress?.('')
    }
  }
  const hash = createHash('sha256')
  let size = 0
  for await (const part of createReadStream(path, { signal: io.signal })) {
    size += part.length
    hash.update(part)
  }
  if (
    size !== selection.file.size ||
    hash.digest('hex') !== selection.file.digest
  )
    return integrity
  // Why await: leaving this scope disposes the staged file that replace links.
  if (old) return await replace(path, destination, old, io.signal)
  io.signal?.throwIfAborted()
  await link(path, destination)
}

export async function downloadFile(
  reference: string,
  options: Options,
  io: CliIo,
  out: Style,
  err: Style,
) {
  const json = options.flags.has('--json')
  function fail(error: typeof failed & { backup?: string }) {
    if (io.signal?.aborted && !error.backup)
      error = { code: 'interrupted', message: 'Download interrupted.' }
    if (json) io.stdout(jsonLine({ error }))
    else {
      io.stderr(`${err.error} ${error.message} [${error.code}]`)
      if (error.backup) io.stderr(err.quote(error.backup))
    }
    return io.signal?.aborted ? (io.signal.reason === 'SIGTERM' ? 143 : 130) : 1
  }
  try {
    const result = await Effect.runPromise(
      Effect.result(select(reference, options, io)),
      { signal: io.signal },
    )
    if (Result.isFailure(result)) return fail(result.failure)
    const { file, id } = result.success
    if (pathFault(file.path)) return fail(incompatible)
    if (options.output === '-') {
      if (!io.writeBytes) return fail(failed)
      const streamed = await Effect.runPromise(
        transfer(result.success, io.writeBytes),
        { signal: io.signal },
      )
      if (Result.isFailure(streamed)) return fail(streamed.failure)
      io.stderr(
        `${err.success} Verified download to stdout · ${bytes(file.size)}`,
      )
      return 0
    }
    const destination = options.output ?? basename(file.path)
    const error = await save(result.success, destination, io, options, out)
    if (error) return fail(error)
    io.stdout(
      json
        ? jsonLine({ ...file, id, destination, verified: true })
        : `${out.success} Verified download · ${bytes(file.size)}\n${out.quote(destination)}`,
    )
    return 0
  } catch {
    return fail(failed)
  }
}
