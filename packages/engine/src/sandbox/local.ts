import { constants } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  rm,
  writeFile as writeMark,
} from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Deferred, Duration, Effect, Schema, Semaphore } from 'effect'
import { defaults } from '../store/defaults.ts'
import { localFiles } from './local-files.ts'
import { groupExists, guardedProcess, workPrefix } from './process.ts'
import { type Sandbox, SandboxError, type SandboxProvider } from './types.ts'

const mark = '.nigel-sandbox'
const sandboxId = /^[a-zA-Z0-9_-]+$/
const decodeRecord = Schema.decodeUnknownSync(
  Schema.Struct({
    sandbox: Schema.String,
    guard: Schema.Int.check(
      Schema.isBetween({ minimum: 2, maximum: 0x7fffffff }),
    ),
    launch: Schema.String.check(Schema.isUUID(4)),
  }),
)

async function ownedFolder(path: string) {
  const info = await lstat(path)
  return (
    info.isDirectory() &&
    info.uid === process.geteuid?.() &&
    (info.mode & 0o022) === 0
  )
}

async function markedFolder(dir: string) {
  if (!(await ownedFolder(dir))) return false
  const file = await lstat(join(dir, mark))
  return file.isFile() && file.uid === process.geteuid?.() && file.size === 0
}

async function inspectGroups(
  root: string,
  id: string,
): Promise<'unknown' | 'occupied' | 'absent'> {
  if (!sandboxId.test(id) || !(await ownedFolder(root))) return 'unknown'
  const dir = join(root, id)
  if (!(await markedFolder(dir))) return 'unknown'
  const names = (await readdir(dir)).filter((name) =>
    name.startsWith(workPrefix),
  )
  if (!names.length) return 'unknown'
  let occupied = false
  for (const name of names) {
    const file = await open(
      join(dir, name),
      constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_RDONLY,
    )
    try {
      const info = await file.stat()
      // The id is ASCII. The rest is fixed JSON, a UUID and at most ten digits.
      if (
        !info.isFile() ||
        info.uid !== process.geteuid?.() ||
        info.size > id.length + 100
      )
        return 'unknown'
      const bytes = Buffer.alloc(info.size + 1)
      const { bytesRead } = await file.read(bytes)
      if (bytesRead !== info.size) return 'unknown'
      const text = bytes.toString('utf8', 0, bytesRead)
      const record = decodeRecord(JSON.parse(text))
      if (
        record.sandbox !== id ||
        workPrefix + record.launch !== name ||
        JSON.stringify(record) !== text
      )
        return 'unknown'
      if (groupExists(record.guard)) occupied = true
    } finally {
      await file.close()
    }
  }
  return occupied ? 'occupied' : 'absent'
}

export function inspectLocalWork(root: string, id: string) {
  return Effect.promise(async () => ({
    groups: await inspectGroups(resolve(root), id).catch(
      () => 'unknown' as const,
    ),
    coverage: 'group_only' as const,
  }))
}

// A command can leave a read-only tree. Restore access only on directories,
// never on links or files that may have another name outside the sandbox.
async function restoreAccess(dir: string): Promise<void> {
  if (!(await lstat(dir)).isDirectory()) return
  await chmod(dir, 0o700)
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) await restoreAccess(join(dir, entry.name))
  }
}

async function removeFolder(dir: string) {
  try {
    await rm(dir, { recursive: true, force: true })
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'EACCES') throw cause
    await restoreAccess(dir)
    await rm(dir, { recursive: true, force: true })
  }
}

export const localSandboxProvider = Effect.fnUntraced(function* <
  E = never,
>(options: {
  root: string
  sweep?: (folders: readonly string[]) => Effect.Effect<ReadonlySet<string>, E>
  platform?: NodeJS.Platform
  killDelayMs?: number
}): Effect.fn.Return<SandboxProvider, SandboxError | E> {
  const platform = options.platform ?? process.platform
  if (platform !== 'linux' && platform !== 'darwin')
    return yield* new SandboxError({
      reason: 'not_supported',
      message:
        'The local provider supports Linux and macOS only. Windows is not supported.',
      cause: undefined,
    })
  const root = resolve(options.root)
  const held = new Set<string>()
  const notCreated = (cause: unknown) =>
    new SandboxError({
      reason: 'not_created',
      message: `Could not create a sandbox under ${root}: ${cause}`,
      cause,
    })
  const folders = yield* Effect.tryPromise({
    try: async () => {
      await mkdir(root, { recursive: true, mode: 0o700 })
      if (!(await ownedFolder(root)))
        throw new Error(
          'The sandbox root must be a directory owned by the runner and not writable by group or others.',
        )
      return (await readdir(root, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    },
    catch: notCreated,
  }).pipe(Effect.uninterruptible)
  const sweep =
    options.sweep && folders.length ? yield* options.sweep(folders) : undefined
  yield* Effect.tryPromise({
    try: async () => {
      for (const name of folders) {
        if (sweep && !sweep.has(name)) continue
        const dir = join(root, name)
        try {
          if (!(await markedFolder(dir))) continue
          if ((await readdir(dir)).some((name) => name.startsWith(workPrefix)))
            continue
        } catch (cause) {
          // Without a visible mark we cannot even change the folder's mode.
          const code = (cause as NodeJS.ErrnoException).code
          if (code === 'ENOENT' || code === 'EACCES' || code === 'EPERM')
            continue
          throw cause
        }
        await removeFolder(dir)
      }
    },
    catch: notCreated,
  }).pipe(Effect.uninterruptible)
  const create: SandboxProvider['create'] = Effect.fnUntraced(function* ({
    id,
  }) {
    if (!sandboxId.test(id)) return yield* notCreated('Invalid sandbox id')
    const dir = join(root, id)
    const ended = yield* Deferred.make<{
      reason: 'destroyed' | 'killed'
      detail?: string
    }>()
    const running = new Set<Effect.Effect<void>>()
    const lock = yield* Semaphore.make(1)
    let closed = false
    // Finish a file operation or register a process before removing the folder.
    function active<A, E, R>(operation: Effect.Effect<A, E, R>) {
      return lock.withPermit(
        Effect.gen(function* () {
          if (closed)
            return yield* new SandboxError({
              reason: 'ended',
              message: `Sandbox ${id} has ended.`,
              cause: undefined,
            })
          return yield* Effect.uninterruptible(operation)
        }),
      )
    }
    const paths = {
      workspace: join(dir, 'workspace'),
      home: join(dir, 'home'),
      config: join(dir, 'config'),
      temp: join(dir, 'temp'),
    }
    yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: async () => {
          if (held.has(id)) throw new Error(`Sandbox ${id} is already in use.`)
          held.add(id)
          try {
            await mkdir(dir, { mode: 0o700 })
            try {
              await writeMark(join(dir, mark), '', { flag: 'wx' })
              for (const path of Object.values(paths)) await mkdir(path)
            } catch (cause) {
              await removeFolder(dir)
              throw cause
            }
          } catch (cause) {
            held.delete(id)
            throw cause
          }
        },
        catch: notCreated,
      }),
      () =>
        Effect.gen(function* () {
          closed = true
          yield* lock.withPermit(Effect.void)
          yield* Effect.all([...running], {
            concurrency: 'unbounded',
            discard: true,
          })
          yield* Effect.promise(() => removeFolder(dir))
        }).pipe(
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              held.delete(id)
              yield* Deferred.succeed(
                ended,
                exit._tag === 'Success'
                  ? { reason: 'destroyed' }
                  : {
                      reason: 'killed',
                      detail: `Sandbox cleanup failed: ${exit.cause}`,
                    },
              )
            }),
          ),
        ),
    )
    const {
      exists,
      readFile,
      writeFile,
      directory,
      readTaskFile,
      prepareTaskFiles,
      writeTaskFile,
    } = localFiles(paths, active)
    const spawn: Sandbox['spawn'] = (command, { env, cwd }) =>
      active(
        Effect.gen(function* () {
          const folder = yield* directory(cwd ?? paths.workspace)
          const { handle, stop } = yield* Effect.promise(() =>
            guardedProcess(
              dir,
              () => closed,
              command,
              env,
              folder,
              options.killDelayMs ?? defaults.local.killDelayMs,
            ),
          )
          const finish = yield* Effect.cached(stop)
          running.add(finish)
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              yield* finish
              running.delete(finish)
            }),
          )
          return handle
        }),
      )
    const sandbox: Sandbox = {
      ...paths,
      spawn,
      readTaskFile,
      prepareTaskFiles,
      writeTaskFile,
      exists: (path) => active(exists(path)),
      readFile: (path, max) => active(readFile(path, max)),
      writeFile: (path, data) => active(writeFile(path, data)),
      ended: Deferred.await(ended),
    }
    return sandbox
  })
  return {
    name: 'local',
    recoveryCoverage: 'group_only',
    capabilities: {
      suspend: false,
      snapshot: false,
      sharedSnapshots: false,
      fork: false,
      persistent: false,
      boundary: false,
      egressHosts: false,
      egressProxy: false,
    },
    warmPeriod: Duration.millis(defaults.local.warmMs),
    create,
  }
})
