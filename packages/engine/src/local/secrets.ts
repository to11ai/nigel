import type { BigIntStats } from 'node:fs'
import { constants, lstat, open, readdir } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join } from 'node:path'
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
import { maskingDefinitions } from '../store/snapshots.ts'

type Environment = Readonly<Record<string, string | undefined>>
const valid = /^[A-Za-z_][A-Za-z0-9_]*$/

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

async function storedValue(path: string) {
  const stat = await inspect(path)
  if (!stat?.isFile() || stat.nlink !== 1n)
    throw new Error('Expected a regular credential file')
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

export function localSecrets(data: string, environment: Environment) {
  const dir = join(data, 'secrets')
  return Secrets.of({
    get: (name) =>
      !valid.test(name)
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
    if (!valid.test(name)) continue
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
    if (name !== undefined && valid.test(name)) names.add(name)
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
