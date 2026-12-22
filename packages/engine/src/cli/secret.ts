import { homedir } from 'node:os'
import { join } from 'node:path'
import { listSecrets, removeSecret, storeSecret } from '../local/secrets.ts'
import { defaults } from '../store/defaults.ts'
import { readBody } from './body.ts'
import type { parse } from './commands.ts'
import { jsonLine, type renderer } from './render.ts'
import type { CliIo } from './run.ts'

const rotationWarning =
  'The old value may no longer be masked in new input or new attempts. Existing attempts may keep the old value and its mask. Revoke leaked credentials at their source.'

export async function manageSecret(
  action: NonNullable<ReturnType<typeof parse>['secret']>,
  io: CliIo,
  json: boolean,
  out: ReturnType<typeof renderer>,
  err: ReturnType<typeof renderer>,
  usage: (message: string) => number,
) {
  function fail(code: string, message: string) {
    const error = io.signal?.aborted
      ? {
          code: 'interrupted',
          message:
            code === 'write_failed'
              ? `Secret storage interrupted. ${message}`
              : 'Secret storage interrupted.',
        }
      : { code, message }
    if (json) io.stdout(jsonLine({ error }))
    else io.stderr(`${err.error} ${error.message} [${error.code}]`)
    return io.signal?.aborted ? (io.signal.reason === 'SIGTERM' ? 143 : 130) : 1
  }
  const data = () =>
    io.env?.NIGEL_DATA ?? io.dataDir?.() ?? join(homedir(), '.nigel')
  if (action.kind === 'list') {
    let secrets: Awaited<ReturnType<typeof listSecrets>>
    try {
      io.signal?.throwIfAborted()
      secrets = await listSecrets(data())
      io.signal?.throwIfAborted()
    } catch {
      return fail(
        'read_failed',
        'Cannot list secrets. Check the data folder and permissions.',
      )
    }
    if (json) io.stdout(jsonLine({ secrets }))
    else
      for (const { name, masked } of secrets)
        io.stdout(`${name}: ${masked ? 'masked' : 'not masked'}`)
    return 0
  }
  const { name } = action
  if (action.kind === 'remove') {
    const warning = `${rotationWarning} The server may use ${name} from its startup environment.`
    let removed: boolean
    try {
      io.signal?.throwIfAborted()
      removed = await removeSecret(data(), name, io.signal)
    } catch {
      return fail(
        'write_failed',
        `Cannot confirm removal. Check the data folder and permissions. If removed: ${warning}`,
      )
    }
    if (!removed) return fail('not_stored', `No stored secret named ${name}.`)
    if (json) io.stdout(jsonLine({ removed: name, warning }))
    else {
      io.stdout(`removed ${name}`)
      io.stderr(`${err.attention} ${warning}`)
    }
    return 0
  }
  const input = io.stdin ?? process.stdin
  if ('isTTY' in input && input.isTTY)
    return usage('Pipe or redirect standard input to avoid terminal echo.')
  let value: string
  try {
    io.signal?.throwIfAborted()
    value = await readBody('-', io)
    if (!value || value.includes('\0')) throw new Error('Invalid input')
  } catch {
    return fail(
      'read_failed',
      'Provide nonempty UTF-8 text without zero bytes on standard input.',
    )
  }
  let stored: Awaited<ReturnType<typeof storeSecret>>
  try {
    stored = await storeSecret(data(), name, value, io.signal)
  } catch {
    return fail(
      'write_failed',
      `Cannot confirm storage. Check the data folder and permissions. If replaced: ${rotationWarning}`,
    )
  }
  const minimum = defaults.runner.maskedChars
  const { masked, replaced } = stored
  const warnings = []
  if (!masked)
    warnings.push(`Values shorter than ${minimum} characters are not masked.`)
  if (replaced) warnings.push(rotationWarning)
  const warning = warnings.join(' ') || undefined
  if (json) io.stdout(jsonLine({ name, masked, warning }))
  else {
    io.stdout(
      `${out.success} Stored ${name} locally. Masking: ${masked ? 'enabled' : 'disabled'}.`,
    )
    if (warning) io.stderr(`${err.attention} ${warning}`)
  }
  return 0
}
