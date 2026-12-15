import { randomBytes } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import {
  constants,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rename,
  rmdir,
  unlink,
} from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { blobKind } from '../runner/blobs.ts'
import { isId } from '../store/ids.ts'

function code(error: unknown) {
  return (error as NodeJS.ErrnoException).code
}

function probe(path: string) {
  return new Promise<string>((resolve, reject) => {
    const client = connect(path)
    // Silence never proves death, even when the owner is suspended.
    client.setTimeout(2000, () =>
      client.destroy(new Error('Local owner is not responding')),
    )
    let status = ''
    client.on('data', (chunk) => {
      status += chunk
    })
    client.once('end', () =>
      resolve(status === 'running' ? 'running' : 'starting'),
    )
    client.once('error', reject)
  })
}

// Publish a listening socket in one rename. A dead owner's socket has a
// unique name: two contenders cleaning it cannot unlink a successor's socket.
async function claim(candidate: string, lock: string) {
  for (;;) {
    try {
      await rename(candidate, lock)
      return
    } catch (error) {
      if (code(error) !== 'ENOTEMPTY' && code(error) !== 'EEXIST') throw error
    }
    try {
      const entries = await readdir(lock)
      const [name] = entries
      if (!name) continue
      const socket = join(lock, name)
      if (entries.length !== 1 || !(await lstat(socket)).isSocket())
        throw new Error('Unexpected local lock contents')
      let status: string
      try {
        status = await probe(socket)
      } catch (error) {
        if (code(error) !== 'ECONNREFUSED') throw error
        await unlink(socket)
        continue
      }
      throw new Error(`Another local deployment is ${status}`)
    } catch (error) {
      if (code(error) !== 'ENOENT') throw error
    }
  }
}

const markers = {
  prepared: '.nigel-prepared',
  interrupted: '.nigel-initializing',
  initialized: '.nigel-initialized',
} as const

type State = 'new' | keyof typeof markers

async function secure(
  dir: string,
  uid: bigint,
  finishing = false,
): Promise<State> {
  const names = await readdir(dir)
  const state = names.includes(markers.initialized)
    ? 'initialized'
    : names.includes(markers.interrupted)
      ? 'interrupted'
      : names.includes(markers.prepared)
        ? 'prepared'
        : 'new'
  const allowed = new Set<string>()
  if (state !== 'new') {
    allowed.add(markers[state])
    allowed.add('settings.json')
    allowed.add('secrets')
    if (state === 'initialized') allowed.add('blobs')
    if (state !== 'prepared')
      for (const name of [
        'db.json',
        'pg',
        'token',
        'trusted_local',
        'trusted_local.id',
      ])
        allowed.add(name)
    if (state === 'interrupted' && !finishing && !names.includes('db.json'))
      allowed.add('.db-new')
    if (state === 'interrupted' && !finishing && !names.includes('token'))
      allowed.add('.token-new')
    if (state !== 'prepared' && names.includes('db.json'))
      for (const name of names)
        if (/^\.pg-init-[a-f0-9]{16}$/u.test(name)) allowed.add(name)
  }
  if (names.some((name) => !allowed.has(name)))
    throw new Error('Unrecognized data folder. Choose a separate empty folder.')
  if (state === 'initialized' || finishing) {
    for (const name of ['db.json', 'pg', 'token'])
      if (!names.includes(name))
        throw new Error(`Missing ${name} in deployment`)
  }
  if (names.includes('pg') && !names.includes('db.json'))
    throw new Error('Missing db.json for existing database')

  // Inspect the full managed tree before changing even the root mode.
  const changes: { path: string; mode: number; ino: bigint; dev: bigint }[] = []
  const pairs: { digest: string; temporary: string; info: BigIntStats }[] = []
  async function inspect(
    path: string,
    kind: 'file' | 'directory' | 'either',
    known?: BigIntStats,
  ) {
    const info = known ?? (await lstat(path, { bigint: true }))
    const directory = info.isDirectory()
    if (
      info.uid !== uid ||
      (directory
        ? kind === 'file'
        : kind === 'directory' || !info.isFile() || info.nlink !== 1n)
    )
      throw new Error('Unsafe file or directory in deployment')
    const mode = directory ? 0o700 : 0o600
    if (Number(info.mode & 0o7777n) !== mode)
      changes.push({ path, mode, ino: info.ino, dev: info.dev })
    return directory
  }
  async function database(path: string, root: boolean) {
    const entries = await readdir(path)
    if (root && !entries.includes('PG_VERSION'))
      throw new Error('Incomplete database: missing PG_VERSION')
    for (const name of entries) {
      const child = join(path, name)
      if (await inspect(child, name === 'PG_VERSION' ? 'file' : 'either'))
        await database(child, false)
    }
  }
  await inspect(dir, 'directory')
  for (const name of names) {
    const path = join(dir, name)
    if (name === 'pg' || name.startsWith('.pg-init-')) {
      await inspect(path, 'directory')
      await database(path, name === 'pg')
    } else if (name === 'blobs') {
      await inspect(path, 'directory')
      for (const task of await readdir(path)) {
        if (!isId('tsk', task)) throw new Error('Unexpected task folder')
        const folder = join(path, task)
        await inspect(folder, 'directory')
        // Publication can stop after linking the digest but before unlinking
        // the temporary name. Account for both links in this task alone.
        const pending = new Map<
          string,
          { path: string; kind: 'temporary' | 'digest' }
        >()
        for (const file of await readdir(folder)) {
          const kind = blobKind(file)
          if (!kind) throw new Error('Unexpected task file')
          const path = join(folder, file)
          const info = await lstat(path, { bigint: true })
          if (info.nlink !== 2n || !info.isFile() || info.uid !== uid) {
            await inspect(path, 'file', info)
            continue
          }
          const key = `${info.dev}:${info.ino}`
          const other = pending.get(key)
          if (!other) pending.set(key, { path, kind })
          else {
            if (other.kind === kind)
              throw new Error('Unexpected task file links')
            pending.delete(key)
            pairs.push({
              digest: kind === 'digest' ? path : other.path,
              temporary: kind === 'temporary' ? path : other.path,
              info,
            })
          }
        }
        if (pending.size) throw new Error('Unexpected task file links')
      }
    } else if (name === 'secrets') {
      await inspect(path, 'directory')
      for (const key of await readdir(path))
        await inspect(join(path, key), 'file')
    } else if (name.startsWith('.nigel-')) {
      await inspect(path, 'directory')
      if ((await readdir(path)).length)
        throw new Error('Invalid initialization marker')
    } else await inspect(path, 'file')
  }
  for (const { digest, temporary, info } of pairs) {
    for (const path of [digest, temporary]) {
      const current = await lstat(path, { bigint: true })
      if (
        current.dev !== info.dev ||
        current.ino !== info.ino ||
        current.nlink !== 2n
      )
        throw new Error('Deployment changed during startup')
    }
    await unlink(temporary)
    await inspect(digest, 'file')
  }
  for (const change of changes) {
    await using handle = await open(
      change.path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    const current = await handle.stat({ bigint: true })
    if (current.dev !== change.dev || current.ino !== change.ino)
      throw new Error('Deployment changed during startup')
    await handle.chmod(change.mode)
  }
  return state
}

export type Folder = {
  readonly path: string
  readonly state: State
  begin: () => Promise<void>
  finish: () => Promise<void>
  running: () => void
}

export async function withFolder<A>(
  path: string,
  use: (folder: Folder) => Promise<A>,
) {
  const uid = process.getuid?.()
  if (uid === undefined || !path)
    throw new Error('Expected a local data folder on Linux or macOS')
  const dir = resolve(path)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const root = await lstat(dir, { bigint: true })
  if (!root.isDirectory() || root.uid !== BigInt(uid))
    throw new Error('Expected your own data directory')
  // Why the account record: HOME and temporary directories can differ
  // between two starts, and another user can reserve a name in /tmp.
  const { homedir } = userInfo()
  const home = await lstat(homedir, { bigint: true })
  if (
    !home.isDirectory() ||
    home.uid !== root.uid ||
    (home.mode & 0o022n) !== 0n
  )
    throw new Error('Expected a home directory only you can write')
  if (home.dev === root.dev && home.ino === root.ino)
    throw new Error(
      'Choose a separate data folder outside the home directory root',
    )
  const base = join(homedir, '.nigel-locks')
  await mkdir(base, { recursive: true, mode: 0o700 })
  const parent = await lstat(base, { bigint: true })
  if (
    !parent.isDirectory() ||
    parent.uid !== root.uid ||
    (parent.mode & 0o777n) !== 0o700n
  )
    throw new Error('Unsafe local lock directory')
  const lock = join(base, `${root.dev.toString(36)}-${root.ino.toString(36)}`)
  const name = randomBytes(16).toString('base64url')
  // Why check both paths: Unix socket names can be truncated by the runtime.
  if (
    Buffer.byteLength(join(lock, name)) > 103 ||
    Buffer.byteLength(join(base, 'start-XXXXXX', name)) > 103
  )
    throw new Error('Home directory path is too long for the local lock socket')
  const candidate = await mkdtemp(join(base, 'start-'))
  let status = 'starting'
  const server = createServer((socket) =>
    socket.on('error', () => {}).end(status),
  )
  let owned = false
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(join(candidate, name), resolve)
    })
    await claim(candidate, lock)
    owned = true
    await using directory = await open(
      dir,
      constants.O_DIRECTORY | constants.O_NOFOLLOW,
    )
    const current = await directory.stat({ bigint: true })
    if (current.dev !== root.dev || current.ino !== root.ino)
      throw new Error('Data folder changed during startup')
    let state = await secure(dir, root.uid)
    return await use({
      path: dir,
      get state() {
        return state
      },
      async begin() {
        if (!owned || (state !== 'new' && state !== 'prepared'))
          throw new Error('Cannot begin initialization')
        const target = join(dir, markers.interrupted)
        if (state === 'new') await mkdir(target, { mode: 0o700 })
        else await rename(join(dir, markers.prepared), target)
        await directory.sync()
        state = 'interrupted'
      },
      async finish() {
        if (
          !owned ||
          state !== 'interrupted' ||
          (await secure(dir, root.uid, true)) !== 'interrupted'
        )
          throw new Error('Cannot finish initialization')
        await rename(
          join(dir, markers.interrupted),
          join(dir, markers.initialized),
        )
        await directory.sync()
        state = 'initialized'
      },
      running: () => {
        status = 'running'
      },
    })
  } finally {
    server.close()
    if (owned) {
      owned = false
      await unlink(join(lock, name)).catch((error) => {
        if (code(error) !== 'ENOENT') throw error
      })
      await rmdir(lock).catch((error) => {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(code(error) ?? ''))
          throw error
      })
    } else await rmdir(candidate)
  }
}
