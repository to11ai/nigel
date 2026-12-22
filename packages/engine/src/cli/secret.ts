import { homedir } from 'node:os'
import { join } from 'node:path'
import { storeSecret } from '../local/secrets.ts'
import { defaults } from '../store/defaults.ts'
import { readBody } from './body.ts'
import { jsonLine, type renderer } from './render.ts'
import type { CliIo } from './run.ts'

export async function setSecret(
  name: string,
  io: CliIo,
  json: boolean,
  out: ReturnType<typeof renderer>,
  err: ReturnType<typeof renderer>,
  usage: (message: string) => number,
) {
  const input = io.stdin ?? process.stdin
  if ('isTTY' in input && input.isTTY)
    return usage('Pipe or redirect standard input to avoid terminal echo.')
  let writing = false
  let value: string
  try {
    io.signal?.throwIfAborted()
    value = await readBody('-', io)
    if (!value || value.includes('\0')) throw new Error('Invalid input')
    writing = true
    const data =
      io.env?.NIGEL_DATA ?? io.dataDir?.() ?? join(homedir(), '.nigel')
    await storeSecret(data, name, value, io.signal)
  } catch {
    const error = io.signal?.aborted
      ? { code: 'interrupted', message: 'Secret storage interrupted.' }
      : writing
        ? {
            code: 'write_failed',
            message:
              'Cannot store the secret. Check the data folder and permissions.',
          }
        : {
            code: 'read_failed',
            message:
              'Provide nonempty UTF-8 text without zero bytes on standard input.',
          }
    if (json) io.stdout(jsonLine({ error }))
    else io.stderr(`${err.error} ${error.message} [${error.code}]`)
    return io.signal?.aborted ? (io.signal.reason === 'SIGTERM' ? 143 : 130) : 1
  }
  const minimum = defaults.runner.maskedChars
  const masked = [...value].length >= minimum
  const warning = masked
    ? undefined
    : `Values shorter than ${minimum} characters are not masked.`
  if (json) io.stdout(jsonLine({ name, masked, warning }))
  else {
    io.stdout(
      `${out.success} Stored ${name} locally. Masking: ${masked ? 'enabled' : 'disabled'}.`,
    )
    if (warning) io.stderr(`${err.attention} ${warning}`)
  }
  return 0
}
