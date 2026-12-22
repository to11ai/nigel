import { once } from 'node:events'
import { constants, lstat, open, readFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import type { parse } from '../cli/commands.ts'
import type { CliIo } from '../cli/run.ts'
import { startProcess } from '../sandbox/process-guard.mjs'
import { sha256 } from '../store/hash.ts'
import { localData } from './environment.ts'
import { LocalError } from './error.ts'
import { type Folder, withFolder } from './folder.ts'

function inspect(path: string) {
  return lstat(path, { bigint: true }).catch((error) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
}

async function localContext() {
  const { username, uid } = userInfo()
  let machine: string | undefined
  try {
    if (process.platform === 'linux')
      machine = (await readFile('/etc/machine-id', 'utf8')).trim()
    if (process.platform === 'darwin') {
      const child = startProcess(
        ['/usr/sbin/ioreg', '-rd1', '-c', 'IOPlatformExpertDevice'],
        {},
        { stdio: ['ignore', 'pipe', 'ignore'] },
      )
      let output = ''
      child.stdout?.on('data', (chunk) => {
        output += chunk
      })
      const [code] = await once(child, 'close')
      if (code === 0)
        machine = /"IOPlatformUUID" = "([a-f0-9-]+)"/iu
          .exec(output)?.[1]
          ?.replaceAll('-', '')
    }
  } catch {
    return undefined
  }
  if (!machine || !/^[a-f0-9]{32}$/iu.test(machine) || /^0+$/u.test(machine))
    return undefined
  return { username, uid, machine }
}

async function confirm(io: CliIo, json: boolean, data: string) {
  if (io.ci || json || !io.tty || !io.readLine)
    throw new LocalError(
      `No local consent. Pass --trusted-local only if you trust every project to run as your OS user with access to your files and credentials. Data: ${data}`,
    )
  io.stdout(
    'All projects in this deployment run as your OS user. They can access your files and credentials, request named environment values from startup when stored secrets are missing, and leave detached work running after a crash.',
  )
  io.stdout('? Trust local execution for this deployment? (y/N)')
  const answer = await io.readLine(io.signal ?? new AbortController().signal)
  io.signal?.throwIfAborted()
  if (!/^(y|yes)$/iu.test(answer?.trim() ?? ''))
    throw new LocalError('Local execution declined.')
}

export async function withLocalStart<A>(
  parsed: ReturnType<typeof parse>,
  io: CliIo,
  start: (
    options: { data: string; port: number; capacity: number },
    folder: Folder,
  ) => Promise<A>,
  context = localContext,
) {
  if (!parsed.local)
    throw new LocalError(parsed.error ?? 'Expected a local start.')
  if (process.getuid?.() === 0 || process.geteuid?.() === 0)
    throw new LocalError(
      'PostgreSQL cannot run as root. Start nigel as another user.',
    )
  for (const name of ['NIGEL_DATABASE_URL', 'NIGEL_DATABASE_OWNER_URL'])
    if (io.env?.[name] !== undefined)
      throw new LocalError(`Unset ${name} before starting nigel.`)
  const { port, capacity } = parsed.local
  const data = localData(io, parsed.local.data)
  if (!data) throw new LocalError('Expected a directory in NIGEL_DATA.')
  io.signal?.throwIfAborted()
  const explicit = parsed.flags.has('--trusted-local')
  const json = parsed.flags.has('--json')
  const missing = !(await inspect(data))
  if (missing && !explicit) await confirm(io, json, data)
  return withFolder(data, async (folder) => {
    if (missing && !explicit && folder.state !== 'new')
      throw new LocalError(
        'Deployment changed during confirmation. Start again.',
      )
    const identity = await context()
    const root = await lstat(data, { bigint: true })
    const file = join(data, 'trusted_local')
    const marker = join(data, 'trusted_local.id')
    const saved = await inspect(file)
    const stamp = await inspect(marker)
    function record(info: typeof root, id: typeof root) {
      if (
        !identity ||
        id.size !== 0n ||
        id.ctimeNs <= 0n ||
        !root.ino ||
        !info.ino ||
        !id.ino
      )
        return undefined
      return sha256(
        JSON.stringify([
          'trusted_local',
          identity,
          String(root.dev),
          String(root.ino),
          String(info.ino),
          String(id.ino),
          String(id.ctimeNs),
        ]),
      )
    }
    const remembered =
      stamp &&
      saved &&
      saved.size === 64n &&
      (await readFile(file, 'utf8')) === record(saved, stamp)
    if (!remembered) {
      if (!missing && !explicit) await confirm(io, json, data)
      io.signal?.throwIfAborted()
      if (folder.state === 'new' || folder.state === 'prepared')
        await folder.begin()
      const flags =
        constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_TRUNC |
        constants.O_NOFOLLOW
      await using handle = await open(file, flags, 0o600)
      // Why a separate marker: birth time can track writes to the folder or
      // the record. Nothing touches the empty marker after its sync.
      await using id = await open(marker, flags, 0o600)
      await id.sync()
      const digest = record(
        await handle.stat({ bigint: true }),
        await id.stat({ bigint: true }),
      )
      await handle.writeFile(digest ?? 'unverified')
      await handle.sync()
      await using directory = await open(data, constants.O_DIRECTORY)
      await directory.sync()
    }
    io.signal?.throwIfAborted()
    return start({ data, port, capacity }, folder)
  })
}
