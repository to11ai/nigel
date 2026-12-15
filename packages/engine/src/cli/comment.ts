import { Cause, Effect, Exit, Option } from 'effect'
import { editBody, readBody } from './body.ts'
import { configuredClient, readFault } from './client.ts'
import { jsonLine, type renderer, summary } from './render.ts'
import type { CliIo } from './run.ts'

const uncertain = {
  code: 'outcome_unknown',
  message:
    'The comment may have been saved. Check task tail before posting again.',
}

const refusals = new Map([
  ['task_ended', 'Task has ended.'],
  ['body_too_large', 'Shorten the comment.'],
  ['invalid_input', 'Check the comment text and length.'],
  ['secret_in_input', 'Remove secrets from the comment.'],
  ['possible_secret', 'Remove possible secrets from the comment.'],
  [
    'masking_unavailable',
    'Masking is unavailable. Check the server configuration.',
  ],
])

export async function postComment(
  id: string,
  text: string | undefined,
  bodyFile: string | undefined,
  io: CliIo,
  json: boolean,
  out: ReturnType<typeof renderer>,
  err: ReturnType<typeof renderer>,
  usage: (message: string) => number,
) {
  function fail(
    error: { code: string; message: string; field?: string },
    status = 1,
  ) {
    if (json) io.stdout(jsonLine({ id, error }))
    else
      io.stderr(
        `${err.error} Comment on ${summary(id)}: ${error.message}${error.field ? `\n  Field: ${error.field}` : ''}\n  [${error.code}]`,
      )
    return status
  }
  let dispatched = false
  const interrupted = (status = io.signal?.reason === 'SIGTERM' ? 143 : 130) =>
    fail(
      dispatched
        ? uncertain
        : { code: 'interrupted', message: 'Interrupted before posting.' },
      status,
    )
  if (io.signal?.aborted) return interrupted()
  try {
    if (bodyFile) text = await readBody(bodyFile, io)
    else if (text === undefined) {
      if (json || io.ci || !io.tty || !io.readLine)
        return usage(
          'Provide text or --body-file <path> without an interactive terminal.',
        )
      io.stdout(`${out.command('?')} Comment on ${summary(id)} (or /edit):`)
      text = await io.readLine(io.signal ?? new AbortController().signal)
      if (io.signal?.aborted) return interrupted()
      if (text === undefined)
        return fail({
          code: 'failed',
          message: 'End of input. No comment sent.',
        })
      if (text === '/edit') {
        const draft = await editBody(io)
        if (io.signal?.aborted) return interrupted()
        if (typeof draft === 'number') return interrupted(draft)
        if (draft === undefined)
          return fail({
            code: 'failed',
            message:
              'Cannot edit comment. Set VISUAL or EDITOR to an executable.',
          })
        text = draft
      }
    }
  } catch {
    if (io.signal?.aborted) return interrupted()
    return fail({
      code: 'failed',
      message:
        'Cannot read comment. Check the input, editor and UTF-8 encoding.',
    })
  }
  if (!text?.trim()) return usage('Expected a nonblank comment.')
  const input = { text }
  const result = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const client = yield* configuredClient(io.env ?? {})
      return yield* client
        .comment(id, input, () => {
          dispatched = true
        })
        .pipe(
          Effect.mapError((fault) => {
            if (fault._tag === 'OutcomeUnknownError') return uncertain
            if (fault._tag === 'ApiError') {
              const { code, field } = fault.error
              const message = refusals.get(code)
              if (message)
                return {
                  code,
                  message,
                  field: field === 'text' ? field : undefined,
                }
            }
            const error = readFault(fault)
            return error.code === 'refused'
              ? {
                  code: 'refused',
                  message: 'Comment refused. Check the task and input.',
                }
              : error
          }),
        )
    }),
    { signal: io.signal },
  )
  if (Exit.isFailure(result)) {
    if (Cause.hasInterruptsOnly(result.cause)) return interrupted()
    return fail(
      Option.getOrElse(Cause.findErrorOption(result.cause), () =>
        dispatched
          ? uncertain
          : { code: 'failed', message: 'Cannot prepare comment.' },
      ),
    )
  }
  const reply = result.value
  if (json) io.stdout(jsonLine({ id, ...reply }))
  else {
    const destination =
      reply.destination === 'run'
        ? 'queued for the live run'
        : 'kept on the thread for the next agent run'
    io.stdout(
      `${out.success} Comment on ${summary(id)} ${destination} ${out.dim(summary(reply.cursor))}`,
    )
    if (reply.masking) io.stdout(out.masked(reply.masking.replacements))
  }
  return 0
}
