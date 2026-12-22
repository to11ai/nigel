import { randomBytes } from 'node:crypto'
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
import { blobDigest, temporaryBlob } from '../runner/blobs.ts'
import { isId } from '../store/ids.ts'
import { LocalError } from './error.ts'

function code(error: unknown) {
  return (error as NodeJS.ErrnoException).code
}

function probe(path: string) {
  return new Promise<string>((resolve, reject) => {
    const client = connect(path)
    // Silence never proves death, even when the owner is suspended.
    client.setTimeout(2000, () =>
      client.destroy(new LocalError('Local owner is not responding')),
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

class RunningDeployment extends LocalError {}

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
        throw new LocalError('Unexpected local lock contents')
      let status: string
      try {
        status = await probe(socket)
      } catch (error) {
        if (code(error) !== 'ECONNREFUSED') throw error
        await unlink(socket)
        continue
      }
      if (status === 'running')
        throw new RunningDeployment('Another local deployment is running')
      throw new LocalError(`Another local deployment is ${status}`)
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

function layout(names: string[], finishing: boolean): State {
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
    if (state === 'initialized') {
      allowed.add('workspaces')
      allowed.add('transcripts')
      allowed.add('blobs')
    }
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
    throw new LocalError(
      'Unrecognized data folder. Choose a separate empty folder.',
    )
  if (state === 'initialized' || finishing) {
    for (const name of ['db.json', 'pg', 'token'])
      if (!names.includes(name))
        throw new LocalError(`Missing ${name} in deployment`)
  }
  if (names.includes('pg') && !names.includes('db.json'))
    throw new LocalError('Missing db.json for existing database')
  return state
}

// Why only the layout: a running owner has secured the tree and may be
// changing database files. Never walk or chmod those files during rotation.
export async function initializedMarker(dir: string) {
  if (layout(await readdir(dir), false) !== 'initialized')
    throw new LocalError('Expected an initialized deployment')
  return join(dir, markers.initialized)
}

async function secure(
  dir: string,
  uid: bigint,
  mode: 'check' | 'prepare' | 'finish',
): Promise<State> {
  const names = await readdir(dir)
  const state = layout(names, mode === 'finish')

  // Inspect the full managed tree before changing even the root mode.
  const changes: { path: string; mode: number; ino: bigint; dev: bigint }[] = []
  async function inspect(
    path: string,
    kind: 'file' | 'directory' | 'either' | 'blob',
  ) {
    const info = await lstat(path, { bigint: true })
    const directory = info.isDirectory()
    if (
      info.uid !== uid ||
      (directory
        ? kind === 'file' || kind === 'blob'
        : kind === 'directory' ||
          !info.isFile() ||
          (info.nlink !== 1n && !(kind === 'blob' && info.nlink === 2n)))
    )
      throw new LocalError('Unsafe file or directory in deployment')
    const mode = directory ? 0o700 : 0o600
    if (Number(info.mode & 0o7777n) !== mode)
      changes.push({ path, mode, ino: info.ino, dev: info.dev })
    return info
  }
  async function database(path: string, root: boolean) {
    const entries = await readdir(path)
    if (root && !entries.includes('PG_VERSION'))
      throw new LocalError('Incomplete database: missing PG_VERSION')
    for (const name of entries) {
      const child = join(path, name)
      const info = await inspect(
        child,
        name === 'PG_VERSION' ? 'file' : 'either',
      )
      if (info.isDirectory()) await database(child, false)
    }
  }
  async function blobs(path: string) {
    for (const task of await readdir(path)) {
      if (!isId('tsk', task))
        throw new LocalError('Unsafe blob folder in deployment')
      const folder = join(path, task)
      await inspect(folder, 'directory')
      // A crash between publication and unlink can leave both names. Account
      // for every link within this task before changing any permissions.
      const unmatched = new Map<string, 'digest' | 'temporary'>()
      for (const name of await readdir(folder)) {
        const digest = blobDigest.test(name)
        if (!digest && !temporaryBlob.test(name))
          throw new LocalError('Unsafe blob name in deployment')
        const info = await inspect(join(folder, name), 'blob')
        if (info.nlink === 1n) continue
        const key = `${info.dev}:${info.ino}`
        const first = unmatched.get(key)
        const kind = digest ? 'digest' : 'temporary'
        if (first === kind)
          throw new LocalError('Unsafe blob links in deployment')
        if (first === undefined) unmatched.set(key, kind)
        else unmatched.delete(key)
      }
      if (unmatched.size)
        throw new LocalError('Unsafe blob links in deployment')
    }
  }
  await inspect(dir, 'directory')
  for (const name of names) {
    const path = join(dir, name)
    if (name === 'workspaces') {
      // A previous attempt may still own the contents, including links.
      await inspect(path, 'directory')
    } else if (name === 'blobs') {
      await inspect(path, 'directory')
      await blobs(path)
    } else if (name === 'pg' || name.startsWith('.pg-init-')) {
      await inspect(path, 'directory')
      await database(path, name === 'pg')
    } else if (name === 'secrets' || name === 'transcripts') {
      await inspect(path, 'directory')
      for (const key of await readdir(path))
        await inspect(join(path, key), 'file')
    } else if (name.startsWith('.nigel-')) {
      await inspect(path, 'directory')
      if ((await readdir(path)).length)
        throw new LocalError('Invalid initialization marker')
    } else await inspect(path, 'file')
  }
  if (mode === 'check' && changes.length)
    throw new LocalError('Unexpected permissions in deployment')
  for (const change of changes) {
    await using handle = await open(
      change.path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    const current = await handle.stat({ bigint: true })
    if (current.dev !== change.dev || current.ino !== change.ino)
      throw new LocalError('Deployment changed during startup')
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
  secrets?: { mode: 'check' | 'prepare'; whileRunning: () => Promise<A> },
) {
  const uid = process.getuid?.()
  if (uid === undefined || !path)
    throw new LocalError('Expected a local data folder on Linux or macOS')
  const dir = resolve(path)
  if (secrets?.mode !== 'check')
    await mkdir(dir, { recursive: true, mode: 0o700 })
  const root = await lstat(dir, { bigint: true })
  if (!root.isDirectory() || root.uid !== BigInt(uid))
    throw new LocalError('Expected your own data directory')
  // Why the account record: HOME and temporary directories can differ
  // between two starts, and another user can reserve a name in /tmp.
  const { homedir } = userInfo()
  const home = await lstat(homedir, { bigint: true })
  if (
    !home.isDirectory() ||
    home.uid !== root.uid ||
    (home.mode & 0o022n) !== 0n
  )
    throw new LocalError('Expected a home directory only you can write')
  if (home.dev === root.dev && home.ino === root.ino)
    throw new LocalError(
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
    throw new LocalError('Unsafe local lock directory')
  const device = root.dev.toString(36)
  const inode = root.ino.toString(36)
  const acquire = () =>
    withLock(base, `${device}-${inode}`, async (lease) => {
      await using directory = await open(
        dir,
        constants.O_DIRECTORY | constants.O_NOFOLLOW,
      )
      const current = await directory.stat({ bigint: true })
      if (current.dev !== root.dev || current.ino !== root.ino)
        throw new LocalError('Data folder changed during startup')
      let state = await secure(dir, root.uid, secrets?.mode ?? 'prepare')
      return await use({
        path: dir,
        get state() {
          return state
        },
        async begin() {
          if (!lease.owned || (state !== 'new' && state !== 'prepared'))
            throw new LocalError('Cannot begin initialization')
          const target = join(dir, markers.interrupted)
          if (state === 'new') await mkdir(target, { mode: 0o700 })
          else await rename(join(dir, markers.prepared), target)
          await directory.sync()
          state = 'interrupted'
        },
        async finish() {
          if (
            !lease.owned ||
            state !== 'interrupted' ||
            (await secure(dir, root.uid, 'finish')) !== 'interrupted'
          )
            throw new LocalError('Cannot finish initialization')
          await rename(
            join(dir, markers.interrupted),
            join(dir, markers.initialized),
          )
          await directory.sync()
          state = 'initialized'
        },
        running: lease.running,
      })
    })
  if (!secrets) return acquire()
  // Why a second lock: a running deployment keeps the first one. Serialize
  // secret commands across both paths, even if the deployment stops.
  return withLock(base, `${device}_${inode}`, async () => {
    try {
      return await acquire()
    } catch (error) {
      if (!(error instanceof RunningDeployment)) throw error
      return secrets.whileRunning()
    }
  })
}

async function withLock<A>(
  base: string,
  key: string,
  use: (lease: { readonly owned: boolean; running: () => void }) => Promise<A>,
) {
  const lock = join(base, key)
  const name = randomBytes(16).toString('base64url')
  // Why check both paths: Unix socket names can be truncated by the runtime.
  if (
    Buffer.byteLength(join(lock, name)) > 103 ||
    Buffer.byteLength(join(base, 'start-XXXXXX', name)) > 103
  )
    throw new LocalError(
      'Home directory path is too long for the local lock socket',
    )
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
    return await use({
      get owned() {
        return owned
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
