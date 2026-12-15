import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Cause, Effect, Option } from 'effect'
import {
  type ApiError,
  apiClient,
  type ConnectionError,
  type ProtocolError,
} from '../api/client.ts'
import { jsonLine, type renderer } from './render.ts'
import type { CliIo } from './run.ts'

export function reportReadFailure(
  cause: Cause.Cause<{ code: string; message: string }>,
  io: CliIo,
  json: boolean,
  err: ReturnType<typeof renderer>,
  interrupted: string,
) {
  const stopped = Cause.hasInterruptsOnly(cause)
  const error = stopped
    ? { code: 'interrupted', message: interrupted }
    : Option.getOrElse(Cause.findErrorOption(cause), () => ({
        code: 'failed',
        message: 'Read failed. Check the server.',
      }))
  if (json) io.stdout(jsonLine({ error }))
  else io.stderr(`${err.error} ${error.message} [${error.code}]`)
  return stopped ? (io.signal?.reason === 'SIGTERM' ? 143 : 130) : 1
}

const invalid = {
  code: 'invalid_config',
  message:
    'Invalid configuration. Check NIGEL_URL, NIGEL_TOKEN and the token file in NIGEL_DATA.',
}

// Why fixed diagnostics: an untrusted response can repeat the Authorization header.
export function readFault(error: ApiError | ConnectionError | ProtocolError) {
  switch (error._tag) {
    case 'ConnectionError':
      return {
        code: 'unavailable',
        message:
          'Cannot reach nigel. Check that the server is running and NIGEL_URL names its port.',
      }
    case 'ProtocolError':
      return {
        code: 'incompatible_reply',
        message: 'Incompatible reply. Check the server address and version.',
      }
    case 'ApiError':
      if (
        error.status === 400 &&
        error.error.code === 'invalid_cursor' &&
        error.error.field === 'head'
      )
        return {
          code: 'invalid_cursor',
          field: 'head',
          message:
            'Invalid cursor. Check that the saved head belongs to this task.',
        }
      if (error.status === 404 && error.error.code === 'result_not_found')
        return {
          code: 'result_not_found',
          message: 'No result for this stage.',
        }
      if (error.status === 409 && error.error.code === 'result_removed')
        return { code: 'result_removed', message: 'Result removed.' }
      if (
        error.status === 422 &&
        error.error.code === 'invalid_input' &&
        error.error.field === 'stage'
      )
        return {
          code: 'invalid_input',
          field: 'stage',
          message: 'Invalid request field.',
        }
      if (error.status === 401)
        return {
          code: 'unauthorized',
          message:
            'Authentication refused. Check NIGEL_TOKEN or the token file in NIGEL_DATA.',
        }
      if (error.status === 404)
        return {
          code: 'not_found',
          message:
            'Task not found. Check the task id or project name and number.',
        }
      if (error.status === 500)
        return {
          code: 'internal',
          message: 'Internal API error. Check the server.',
        }
      if (error.status === 503)
        return {
          code: 'unavailable',
          message: 'The server is busy. Try again later.',
        }
      return {
        code: 'refused',
        message:
          'The server refused the read. Check the request and server configuration.',
      }
  }
}

export const configuredClient = Effect.fnUntraced(function* (
  env: NodeJS.ProcessEnv,
) {
  const url = env.NIGEL_URL ?? 'http://127.0.0.1:4646'
  const match = /^http:\/\/127\.0\.0\.1(?::([0-9]{1,5}))?\/?$/u.exec(url)
  const port = Number(match?.[1] ?? 80)
  if (!match || !port || port > 65535) return yield* Effect.fail(invalid)
  let token = env.NIGEL_TOKEN
  if (token === undefined) {
    if (env.NIGEL_DATA === '') return yield* Effect.fail(invalid)
    token = yield* Effect.tryPromise({
      try: async (signal) =>
        (
          await readFile(
            join(env.NIGEL_DATA ?? join(homedir(), '.nigel'), 'token'),
            { encoding: 'utf8', signal },
          )
        ).replace(/\r?\n$/u, ''),
      catch: () => invalid,
    })
  }
  if (!/^[!-~]+$/u.test(token)) return yield* Effect.fail(invalid)
  return {
    ...apiClient(port, token),
    redact: (text: string) => text.replaceAll(token, '[redacted]'),
  }
})
