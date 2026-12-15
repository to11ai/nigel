import { Cause, Effect, Exit, Option } from 'effect'
import { editBody, readBody } from './body.ts'
import { configuredClient, readFault } from './client.ts'
import type { parse } from './commands.ts'
import { redirectRun } from './redirect.ts'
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

export async function sendMessage(
  kind: 'comment' | 'redirect',
  id: string,
  parsed: ReturnType<typeof parse>,
  io: CliIo,
  json: boolean,
  out: ReturnType<typeof renderer>,
  err: ReturnType<typeof renderer>,
  usage: (message: string) => number,
) {
  const { bodyFile, flags } = parsed
  let text = parsed.comment
  const interactive =
    !json && !io.ci && io.tty && bodyFile !== '-' ? io.readLine : undefined
  if (kind === 'redirect' && !flags.has('--yes') && !interactive)
    return usage('Redirect requires --yes without an interactive prompt.')
  let label = kind === 'comment' ? 'Comment on' : 'Redirect'
  function fail(
    error: { code: string; message: string; field?: string },
    status = 1,
  ) {
    if (json) io.stdout(jsonLine({ id, error }))
    else
      io.stderr(
        `${err.error} ${label} ${summary(id)}: ${error.message}${error.field ? `\n  Field: ${error.field}` : ''}\n  [${error.code}]`,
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
      if (!interactive)
        return usage(
          'Provide text or --body-file <path> without an interactive terminal.',
        )
      io.stdout(`${out.command('?')} ${label} ${summary(id)} (or /edit):`)
      text = await interactive(io.signal ?? new AbortController().signal)
      if (io.signal?.aborted) return interrupted()
      if (text === undefined)
        return fail({
          code: 'failed',
          message: `End of input. No ${kind} sent.`,
        })
      if (text === '/edit') {
        const draft = await editBody(io, kind)
        if (io.signal?.aborted) return interrupted()
        if (typeof draft === 'number') return interrupted(draft)
        if (typeof draft === 'object')
          return fail({
            code: 'failed',
            message: `${draft.message} No ${kind} sent.`,
          })
        text = draft
      }
    }
  } catch {
    if (io.signal?.aborted) return interrupted()
    return fail({
      code: 'failed',
      message: `Cannot read ${kind}. Check the input, editor and UTF-8 encoding.`,
    })
  }
  if (!text?.trim()) return usage(`Expected a nonblank ${kind}.`)
  if (kind === 'redirect') {
    const result = await redirectRun(
      id,
      text,
      parsed,
      io,
      out,
      err,
      interactive,
    )
    if (typeof result === 'number') return result
    id = result.commentOn
    label = 'Comment on'
  }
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
