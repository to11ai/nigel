import { readFile } from 'node:fs/promises'
import { addAbortSignal } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { Cause, Effect, Exit, Option, Schema } from 'effect'
import type {
  ApiError,
  ConnectionError,
  OutcomeUnknownError,
  ProtocolError,
} from '../api/client.ts'
import { Closure, LateComment } from '../api/contract.ts'
import { Actor } from '../store/event.ts'
import { configuredClient, readFault } from './client.ts'
import type { parse } from './commands.ts'
import { jsonLine, type renderer, summary } from './render.ts'
import type { CliIo } from './run.ts'

const uncertain = {
  code: 'outcome_unknown',
  message:
    'The change may have been saved. Inspect the task before submitting again.',
}

function questionFault(
  fault: ApiError | ConnectionError | ProtocolError | OutcomeUnknownError,
) {
  if (fault._tag === 'OutcomeUnknownError') return uncertain
  if (fault._tag !== 'ApiError') return readFault(fault)
  const { code, field, details, committed } = fault.error
  switch (code) {
    case 'not_open':
      return {
        code,
        message: 'Question is no longer open.',
        details: Schema.decodeUnknownSync(Closure)(details),
        committed:
          committed && Schema.decodeUnknownSync(LateComment)(committed),
      }
    case 'task_ended':
      return { code, message: 'Task has ended.' }
    case 'body_too_large':
      return {
        code,
        message: 'Answer exceeds the request limit. Shorten the text.',
      }
    case 'masking_unavailable':
      return {
        code,
        field,
        message: 'Masking is unavailable. Check the server configuration.',
      }
    case 'secret_in_input':
    case 'possible_secret':
      return {
        code,
        field,
        message: 'Remove possible secrets from the answer.',
      }
    case 'internal':
      return { code, message: 'Server error. Check the server.' }
    case 'invalid_input':
      return {
        code,
        field,
        message: 'Submission refused. Check the question number and input.',
      }
    default: {
      const error = readFault(fault)
      return error.code === 'refused'
        ? {
            code: 'refused',
            message: 'Submission refused. Check the task and input.',
          }
        : error
    }
  }
}

export async function readBody(
  path: string,
  { signal, stdin = process.stdin }: CliIo,
) {
  const bytes =
    path === '-'
      ? await buffer(signal ? addAbortSignal(signal, stdin) : stdin)
      : await readFile(path, { signal })
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
    bytes,
  )
}

export async function submitQuestion(
  {
    id,
    question,
    text,
    bodyFile,
  }: NonNullable<ReturnType<typeof parse>['submission']>,
  io: CliIo,
  json: boolean,
  out: ReturnType<typeof renderer>,
  err: ReturnType<typeof renderer>,
  usage: (message: string) => number,
) {
  const { signal } = io
  const action = text === undefined && !bodyFile ? 'skip' : 'answer'
  const target = `question ${question} on ${summary(id)}`
  const failure = (error: ReturnType<typeof questionFault>, status = 1) => {
    if (json) io.stdout(jsonLine({ id, question, error }))
    else {
      const lines = [
        `${err.error} ${action === 'skip' ? 'Skip' : 'Answer'} for ${target}: ${error.message}`,
      ]
      if ('field' in error && error.field)
        lines.push('  Field:', err.quote(error.field))
      if ('details' in error && error.details) {
        const { state, by } = error.details
        lines.push(`  Already ${state}${by ? ' by:' : '.'}`)
        if (by) {
          const label = by.name ? `${by.name} (${by.id})` : by.id
          lines.push(
            err.quote(
              Schema.is(Actor.fields.kind)(by.kind) ? label : 'unknown',
            ),
          )
        }
      }
      if ('committed' in error && error.committed) {
        const { cursor, destination, masking } = error.committed
        lines.push(
          `  Answer saved as a comment at ${err.dim(summary(cursor))} (${destination === 'run' ? 'queued for the live run' : 'on the thread'}).`,
        )
        if (masking) lines.push(err.masked(masking.replacements))
      }
      lines.push(`  [${error.code}]`)
      io.stderr(lines.join('\n'))
    }
    return { status, code: error.code }
  }
  const interrupted = (submitting: boolean) =>
    failure(
      submitting
        ? uncertain
        : {
            code: 'interrupted',
            message: 'Interrupted before sending the change.',
          },
      signal?.reason === 'SIGTERM' ? 143 : 130,
    )
  if (signal?.aborted) return interrupted(false)
  if (bodyFile) {
    try {
      text = await readBody(bodyFile, io)
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError')
        return interrupted(false)
      return failure({
        code: 'failed',
        message: 'Cannot read answer. Check the path and UTF-8 encoding.',
      })
    }
    if (!text.trim())
      return { status: usage('Expected a nonblank answer.'), code: 'usage' }
  }
  let dispatched = false
  const onDispatch = () => {
    dispatched = true
  }
  const result = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const client = yield* configuredClient(io.env ?? {})
      const write =
        text === undefined
          ? client.skip(id, question, onDispatch)
          : client.answer(id, question, { text }, onDispatch)
      return yield* write.pipe(Effect.mapError(questionFault))
    }),
    { signal: io.signal },
  )
  if (Exit.isFailure(result)) {
    if (Cause.hasInterruptsOnly(result.cause)) return interrupted(dispatched)
    return failure(
      Option.getOrElse(Cause.findErrorOption(result.cause), () =>
        dispatched
          ? uncertain
          : { code: 'failed', message: 'Cannot prepare submission.' },
      ),
    )
  }
  const reply = result.value
  if (json) io.stdout(jsonLine({ id, question, ...reply }))
  else {
    const verb = action === 'skip' ? 'Skipped' : 'Answered'
    const lines = [`${out.success} ${verb} ${target}`]
    if (reply.masking) lines.push(out.masked(reply.masking.replacements))
    io.stdout(lines.join('\n'))
  }
  return { status: 0, code: 'ok' }
}
