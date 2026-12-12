import { constants } from 'node:fs'
import { lstat, mkdir, open } from 'node:fs/promises'
import { dirname } from 'node:path'
import { Effect } from 'effect'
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
  return {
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
          if (!(await handle.stat()).isFile()) throw fault(path, 'not_a_file')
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
