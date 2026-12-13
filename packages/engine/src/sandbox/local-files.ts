import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  rename,
  rm,
  statfs,
} from 'node:fs/promises'
import { dirname } from 'node:path'
import { Effect, Stream } from 'effect'
import { defaults } from '../store/defaults.ts'
import { checkTransfer, transfer } from './task-files.ts'
import { type Sandbox, SandboxError, SandboxFileError } from './types.ts'

function fault(
  path: string,
  reason: SandboxFileError['reason'],
  cause?: unknown,
) {
  return new SandboxFileError({ reason, message: `${path}: ${reason}`, cause })
}

function fileOperation<A>(path: string, run: () => Promise<A>) {
  return Effect.tryPromise({
    try: run,
    catch: (cause) => {
      if (cause instanceof SandboxFileError) return cause
      const code = (cause as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return fault(path, 'not_found', cause)
      if (code === 'EEXIST') return fault(path, 'already_exists', cause)
      if (code === 'ELOOP' || code === 'ENOTDIR' || code === 'EISDIR')
        return fault(path, 'not_a_file', cause)
      return new SandboxError({
        reason: 'not_supported',
        message: `Cannot access ${path}: ${cause}`,
        cause,
      })
    },
  })
}

export function localFiles(
  paths: Pick<Sandbox, 'workspace' | 'home' | 'config' | 'temp'>,
  active: <A, E>(
    operation: Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | SandboxError>,
) {
  const roots = Object.values(paths)
  async function locate(
    path: string,
    mode: 'exists' | 'directory' | 'read' | 'write',
  ) {
    const absolute = path.startsWith('/') ? path : `${paths.workspace}/${path}`
    const base = roots.find(
      (dir) => absolute === dir || absolute.startsWith(`${dir}/`),
    )
    if (!base || path.includes('\0')) throw fault(path, 'outside')
    const parts = absolute.slice(base.length).split('/').filter(Boolean)
    // Check the boundary even if an earlier folder is missing.
    let depth = 0
    for (const part of parts) {
      if (part === '.') continue
      depth += part === '..' ? -1 : 1
      if (depth < 0) throw fault(path, 'outside')
    }
    const file = mode === 'read' || mode === 'write'
    if (file && /(?:^|\/)\.{0,2}$/.test(path)) throw fault(path, 'not_a_file')
    let name = base
    if (!(await lstat(dirname(base))).isDirectory())
      throw fault(path, 'not_a_file')
    // Walk before simplifying: a link followed by `..` is still a link.
    // A write cannot invent a missing folder to step back through it.
    const lastParentStep = parts.lastIndexOf('..')
    for (const [index, part] of parts.entries()) {
      try {
        if (!(await lstat(name)).isDirectory()) throw fault(path, 'not_a_file')
      } catch (cause) {
        if (
          mode !== 'write' ||
          index <= lastParentStep ||
          (cause as NodeJS.ErrnoException).code !== 'ENOENT'
        )
          throw cause
        await mkdir(name).catch(async (error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error
          if (!(await lstat(name)).isDirectory())
            throw fault(path, 'not_a_file')
        })
      }
      if (part === '..') name = dirname(name)
      else if (part !== '.') name += `/${part}`
    }
    const stat = await lstat(name).catch((cause: NodeJS.ErrnoException) => {
      if (mode === 'write' && cause.code === 'ENOENT') return undefined
      throw cause
    })
    if (
      (file && stat && !stat.isFile()) ||
      (mode === 'directory' && !stat?.isDirectory())
    )
      throw fault(path, 'not_a_file')
    return { name, stat }
  }

  const safe = constants.O_NOFOLLOW | constants.O_NONBLOCK
  const readTaskFile: Sandbox['readTaskFile'] = (path, maxBytes, beforeRead) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* checkTransfer(path, maxBytes)
        const handle = yield* Effect.acquireRelease(
          active(
            fileOperation(path, async () => {
              const { name } = await locate(path, 'read')
              return open(name, safe | constants.O_RDONLY)
            }),
          ),
          (file) => Effect.promise(() => file.close()),
        )
        const stat = yield* active(fileOperation(path, () => handle.stat()))
        // A replacement can leave the open file with no name.
        if (!stat.isFile() || stat.nlink > 1)
          return yield* fault(path, 'not_a_file')
        if (stat.size > maxBytes) return yield* fault(path, 'too_large')
        if (beforeRead) yield* beforeRead(stat.size)
        return Stream.unfold(0, (offset) =>
          active(
            fileOperation(path, async () => {
              const data = new Uint8Array(
                Math.min(defaults.fileChunkBytes, maxBytes - offset + 1),
              )
              const { bytesRead } = await handle.read(data)
              if (offset + bytesRead > maxBytes) throw fault(path, 'too_large')
              if (!bytesRead && offset < stat.size)
                throw fault(path, 'short_read')
              if (!bytesRead) return undefined
              return [data.subarray(0, bytesRead), offset + bytesRead] as const
            }),
          ),
        )
      }),
    )
  async function taskDestination(path: string) {
    const { name, stat } = await locate(path, 'write')
    if (stat && stat.nlink !== 1) throw fault(path, 'not_a_file')
    return name
  }
  const writer =
    (folder: string): Sandbox['writeTaskFile'] =>
    (relative, source, expectedBytes) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* checkTransfer(relative, expectedBytes)
          const path = folder + relative
          const temp = `${dirname(paths.workspace)}/${randomUUID()}`
          const handle = yield* Effect.acquireRelease(
            active(
              fileOperation(path, async () => {
                await taskDestination(path)
                return open(temp, 'wx', 0o600)
              }),
            ),
            (file) =>
              Effect.promise(async () => {
                try {
                  await file.close()
                } finally {
                  await rm(temp, { force: true })
                }
              }),
          )
          yield* transfer(path, source, expectedBytes, (part) =>
            active(fileOperation(path, () => handle.writeFile(part))),
          )
          const name = yield* active(
            fileOperation(path, async () => {
              await handle.close()
              return taskDestination(path)
            }),
          )
          // Only the filesystem knows which spellings name the same file.
          // A handoff must never replace a file already restored under an alias.
          yield* active(
            fileOperation(relative, () =>
              folder ? link(temp, name) : rename(temp, name),
            ),
          )
        }),
      )
  return {
    readTaskFile,
    writeTaskFile: writer(''),
    prepareTaskFiles: active(
      fileOperation(paths.workspace, async () => {
        await locate(paths.workspace, 'directory')
        const path = await mkdtemp(`${paths.workspace}/.nigel-files-`)
        const { bavail, bsize } = await statfs(path)
        return {
          path,
          availableBytes: bavail * bsize,
          writeTaskFile: writer(`${path}/`),
        }
      }),
    ),
    directory: (path: string) =>
      fileOperation(path, async () => (await locate(path, 'directory')).name),
    exists: (path: string) =>
      fileOperation(path, async () => {
        const { stat } = await locate(path, 'exists')
        return !path.endsWith('/') || stat?.isDirectory() === true
      }).pipe(
        Effect.catchIf(
          (error) => error.reason === 'not_found',
          () => Effect.succeed(false),
        ),
      ),
    writeFile: (path: string, data: Uint8Array) =>
      fileOperation(path, async () => {
        const { name } = await locate(path, 'write')
        const handle = await open(
          name,
          safe | constants.O_WRONLY | constants.O_CREAT,
          0o600,
        )
        try {
          const stat = await handle.stat()
          if (!stat.isFile() || stat.nlink !== 1)
            throw fault(path, 'not_a_file')
          await handle.truncate()
          await handle.writeFile(data)
        } finally {
          await handle.close()
        }
      }),
    readFile: (path: string, maxBytes: number) =>
      fileOperation(path, async () => {
        const { name } = await locate(path, 'read')
        const handle = await open(name, safe | constants.O_RDONLY)
        try {
          const stat = await handle.stat()
          if (!stat.isFile()) throw fault(path, 'not_a_file')
          if (!(stat.size <= maxBytes)) throw fault(path, 'too_large')
          // A growing file must not make the read allocate past the limit.
          const bytes = new Uint8Array(stat.size)
          let offset = 0
          while (offset < bytes.length) {
            const { bytesRead } = await handle.read(bytes.subarray(offset))
            if (!bytesRead) break
            offset += bytesRead
          }
          return bytes.subarray(0, offset)
        } finally {
          await handle.close()
        }
      }),
  }
}
