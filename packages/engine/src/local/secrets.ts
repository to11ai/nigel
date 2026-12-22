import { randomUUID } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import {
  constants,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  unlink,
} from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { Effect, TxReentrantLock } from 'effect'
import { ContentCheck } from '../api/content.ts'
import { everyStage } from '../definition/checks/stages.ts'
import {
  type DefinitionFiles,
  parseDefinition,
  type ReadDefinition,
} from '../definition/parse.ts'
import { Secrets } from '../runner/secrets.ts'
import type { Statements } from '../store/database.ts'
import { defaults } from '../store/defaults.ts'
import { maskingDefinitions } from '../store/snapshots.ts'
import { initializedMarker, withFolder } from './folder.ts'

type Environment = Readonly<Record<string, string | undefined>>
export const secretNamePattern = /^[A-Za-z_][A-Za-z0-9_]*$/

async function inspect(path: string) {
  const stat = await lstat(path, { bigint: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    },
  )
  if (
    stat &&
    (stat.uid !== BigInt(userInfo().uid) || (stat.mode & 0o077n) !== 0n)
  )
    throw new Error('Expected a private credential path')
  return stat
}

async function directory(dir: string) {
  const stat = await inspect(dir)
  if (stat && !stat.isDirectory()) throw new Error('Expected a directory')
  return stat
}

function unchanged(stat: BigIntStats, current: BigIntStats | undefined) {
  if (
    stat.dev !== current?.dev ||
    stat.ino !== current.ino ||
    stat.ctimeNs !== current.ctimeNs
  )
    throw new Error('Credential changed')
}

async function credentialFile(path: string) {
  const stat = await inspect(path)
  if (!stat?.isFile() || stat.nlink !== 1n)
    throw new Error('Expected a regular credential file')
  return stat
}

async function storedValue(path: string) {
  const stat = await credentialFile(path)
  await using handle = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  unchanged(stat, await handle.stat({ bigint: true }))
  const value = new TextDecoder('utf-8', {
    fatal: true,
    ignoreBOM: true,
  }).decode(await handle.readFile())
  if (value.includes('\0')) throw new Error('Invalid credential')
  unchanged(stat, await handle.stat({ bigint: true }))
  return { value, stat }
}

async function syncDirectory(path: string) {
  await using dir = await open(
    path,
    constants.O_DIRECTORY | constants.O_NOFOLLOW,
  )
  await dir.sync()
}

async function withSecrets<A>(
  data: string,
  mode: 'check' | 'prepare',
  use: (dir: string, fresh: boolean) => Promise<A>,
) {
  const dir = join(data, 'secrets')
  return withFolder(data, (folder) => use(dir, folder.state === 'new'), {
    mode,
    async whileRunning() {
      if (!(await directory(data))) throw new Error('Missing data folder')
      const marker = await initializedMarker(data)
      if (!(await directory(marker)) || (await readdir(marker)).length)
        throw new Error('Invalid initialization marker')
      return use(dir, false)
    },
  })
}

function meetsMaskingThreshold(value: string) {
  let count = 0
  for (const _ of value) if (++count >= defaults.runner.maskedChars) return true
  return false
}

export async function listSecrets(path: string) {
  if (!path) throw new Error('Expected a data folder')
  const data = resolve(path)
  if (!(await directory(data))) return []
  return withSecrets(data, 'check', async (dir) => {
    const stored = await storedSecrets(dir)
    return Array.from(stored, ([name, value]) => ({
      name,
      masked: meetsMaskingThreshold(value),
    })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  })
}

export async function removeSecret(
  path: string,
  name: string,
  signal?: AbortSignal,
) {
  if (!path || !secretNamePattern.test(name))
    throw new Error('Invalid credential')
  const data = resolve(path)
  if (!(await directory(data))) return false
  return withSecrets(data, 'check', async (dir) => {
    const before = await directory(dir)
    if (!before || !(await readdir(dir)).includes(name)) return false
    const file = join(dir, name)
    await credentialFile(file)
    unchanged(before, await directory(dir))
    signal?.throwIfAborted()
    await unlink(file)
    await syncDirectory(dir)
    return true
  })
}

export async function storeSecret(
  path: string,
  name: string,
  value: string,
  signal?: AbortSignal,
) {
  if (!path || !secretNamePattern.test(name) || !value || value.includes('\0'))
    throw new Error('Invalid credential')
  const data = resolve(path)
  return withSecrets(data, 'prepare', async (dir, fresh) => {
    if (fresh) {
      await mkdir(join(data, '.nigel-prepared'), { mode: 0o700 })
      await syncDirectory(data)
    }
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const folder = await directory(dir)
    if (!folder || (folder.mode & 0o777n) !== 0o700n)
      throw new Error('Expected private directory')
    // Why even on replacement: another writer may have just created the directory.
    await syncDirectory(data)
    const path = join(dir, name)
    const existing = await inspect(path)
    if (
      existing &&
      (!existing.isFile() ||
        existing.nlink !== 1n ||
        !(await readdir(dir)).includes(name))
    )
      throw new Error('Unsafe credential path')
    // A temporary name cannot be mistaken for a credential by a concurrent reader.
    const draft = join(dir, `.${randomUUID()}`)
    await using file = await open(draft, 'wx', 0o600)
    try {
      await file.writeFile(value, { signal })
      await file.chmod(0o600)
      await file.sync()
      signal?.throwIfAborted()
      await rename(draft, path)
    } catch (error) {
      await unlink(draft)
      throw error
    }
    await syncDirectory(dir)
    return {
      replaced: existing !== undefined,
      masked: meetsMaskingThreshold(value),
    }
  })
}

export function localSecrets(data: string, environment: Environment) {
  const dir = join(data, 'secrets')
  return Secrets.of({
    get: (name) =>
      !secretNamePattern.test(name)
        ? Effect.fail('invalid' as const)
        : Effect.tryPromise({
            try: async () => {
              const before = await directory(dir)
              if (before) {
                // A path lookup alone can match a differently cased name.
                const exact = (await readdir(dir)).includes(name)
                const file = exact
                  ? await storedValue(join(dir, name))
                  : undefined
                unchanged(before, await directory(dir))
                if (file) return file.value
              }
              return Object.hasOwn(environment, name)
                ? environment[name]
                : undefined
            },
            catch: () => 'unreadable' as const,
          }),
  })
}

async function storedSecrets(dir: string) {
  const stored = new Map<string, string>()
  const before = await directory(dir)
  if (!before) return stored
  const files = new Map<string, BigIntStats>()
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile()) throw new Error('Expected a regular credential file')
    const name = entry.name
    if (!secretNamePattern.test(name)) continue
    const path = join(dir, name)
    const file = await storedValue(path)
    stored.set(name, file.value)
    files.set(path, file.stat)
  }
  // Reject an overlapping rewrite or rename rather than mask a mixture.
  for (const [path, stat] of files) unchanged(stat, await inspect(path))
  unchanged(before, await directory(dir))
  return stored
}

function declaredNames(definitions: ReadDefinition[]) {
  const names = new Set<string>()
  function add(name: string | undefined) {
    if (name !== undefined && secretNamePattern.test(name)) names.add(name)
  }
  for (const { agents, environments, project } of definitions) {
    for (const agent of Object.values(agents)) {
      add(agent.harness?.auth)
      agent.secrets?.forEach(add)
    }
    for (const environment of Object.values(environments))
      environment.secrets?.forEach(add)
    for (const { stage } of everyStage(project))
      if (stage.kind === 'run') stage.secrets?.forEach(add)
  }
  return [...names]
}

export const localContent = Effect.fnUntraced(function* (
  data: string,
  environment: Environment,
  token: string,
  app: Statements,
) {
  const declarations = yield* TxReentrantLock.make()
  const read = Effect.fnUntraced(function* (
    files: DefinitionFiles | undefined,
  ) {
    // Keep the declarations stable until the request commits or rolls back.
    // Only apply can introduce a new fallback. Other writes can run together.
    if (files) yield* TxReentrantLock.writeLock(declarations)
    else yield* TxReentrantLock.readLock(declarations)
    const definitions = yield* maskingDefinitions(app)
    if (files) definitions.push(parseDefinition(files).read)
    const stored = yield* Effect.tryPromise({
      try: () => storedSecrets(join(data, 'secrets')),
      catch: () => 'unreadable' as const,
    })
    return { token, stored, declared: declaredNames(definitions), environment }
  })
  return ContentCheck.of({
    check: (input, keep) =>
      ContentCheck.local(read(input.files)).check(input, keep),
  })
})
