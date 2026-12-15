import { Cause, Effect, Exit, Option } from 'effect'
import { configuredClient, readFault } from './client.ts'
import type { parse } from './commands.ts'
import { jsonLine, type renderer, summary } from './render.ts'
import type { CliIo } from './run.ts'
import { snapshot } from './show.ts'
import { tailTask } from './tail.ts'

const warning =
  'The action may already have taken effect. Check the outside system first to avoid duplicate effects.'

function stale(task: string) {
  return {
    code: 'stale_retry',
    message: `This failure no longer awaits retry. Inspect it again with nigel task show ${task}.`,
  }
}

function uncertain(task: string) {
  return {
    code: 'outcome_unknown',
    task,
    message: `Retry may have committed. Check nigel task tail ${task} before trying again.`,
  }
}

export async function retryTask(
  reference: string,
  parsed: ReturnType<typeof parse>,
  io: CliIo,
  out: ReturnType<typeof renderer>,
  err: ReturnType<typeof renderer>,
  usage: (message: string) => number,
) {
  const { flags, comment } = parsed
  const json = flags.has('--json')
  let submitting: string | undefined
  const result = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const client = yield* configuredClient(io.env ?? {})
      const { id, failure, reason, state } = yield* snapshot(client, reference)
      if (parsed.failure !== undefined && parsed.failure !== failure)
        return yield* Effect.fail(stale(id))
      if (
        !failure ||
        state !== 'needs_decision' ||
        !(reason === 'engine_fault' || reason?.startsWith('run_failed:'))
      )
        return yield* Effect.fail({
          code: 'invalid_state',
          message: `No retryable failure. Check nigel task show ${id}.`,
        })
      const risky = reason === 'run_failed:outcome_unknown'
      if (risky) {
        if (!flags.has('--yes')) {
          if (json || io.ci || !io.tty || !io.readLine)
            return yield* Effect.fail({
              code: 'usage',
              message: `${warning} Retry requires --yes without an interactive prompt.`,
            })
          io.stdout(`${out.attention} ${warning}`)
          for (;;) {
            io.stdout(`${out.command('?')} Retry task ${id}? (y/N)`)
            const answer = (yield* Effect.promise(io.readLine))
              ?.trim()
              .toLowerCase()
            if (answer === 'y' || answer === 'yes') break
            if (!answer || answer === 'n' || answer === 'no')
              return yield* Effect.fail({
                code: 'declined',
                message: 'Retry declined. No change sent.',
              })
          }
        } else if (!json) io.stdout(`${out.attention} ${warning}`)
      }
      const reply = yield* client
        .retry(
          id,
          { failure, ...(comment !== undefined && { comment }) },
          () => {
            submitting = id
          },
        )
        .pipe(
          Effect.mapError((error) => {
            if (error._tag === 'OutcomeUnknownError') return uncertain(id)
            if (error._tag === 'ApiError') {
              const { code, field } = error.error
              if (code === 'stale_retry') return stale(id)
              if (
                code === 'invalid_input' ||
                code === 'body_too_large' ||
                code === 'possible_secret' ||
                code === 'masking_unavailable'
              )
                return {
                  code,
                  field:
                    field === 'comment' || field === 'failure'
                      ? field
                      : undefined,
                  message: `Cannot retry ${id}. Check the comment and server masking settings.`,
                }
            }
            return readFault(error)
          }),
        )
      if (reply.head.task !== id) return yield* Effect.fail(uncertain(id))
      return { id, failure, reason, ...reply }
    }),
    { signal: io.signal },
  )
  if (Exit.isFailure(result)) {
    const stopped = Cause.hasInterruptsOnly(result.cause)
    const error = Option.getOrElse(Cause.findErrorOption(result.cause), () =>
      submitting
        ? uncertain(submitting)
        : stopped
          ? {
              code: 'interrupted',
              message: 'Retry interrupted. No change sent.',
            }
          : { code: 'failed', message: 'Retry failed. No change sent.' },
    )
    if (error.code === 'usage') return usage(error.message)
    if (json) io.stdout(jsonLine({ error }))
    else io.stderr(`${err.error} ${error.message} [${error.code}]`)
    return stopped ? (io.signal?.reason === 'SIGTERM' ? 143 : 130) : 1
  }
  const reply = result.value
  const outcome = reply.run
    ? 'queued'
    : reply.reason === 'engine_fault'
      ? 'rearmed'
      : 'not_queued'
  if (json)
    io.stdout(
      jsonLine({
        ...reply,
        outcome,
        ...(reply.reason === 'run_failed:outcome_unknown' && { warning }),
      }),
    )
  else {
    const detail = reply.run
      ? `Queued run ${summary(reply.run)}.`
      : outcome === 'rearmed'
        ? 'Scheduled the failed background operation again without repeating the stage.'
        : 'No run queued.'
    io.stdout(`${out.success} Retried ${reply.id}. ${detail}`)
    if (reply.masking)
      io.stdout(
        `  Masked values: ${reply.masking.replacements.toLocaleString('en-US')}`,
      )
    if (flags.has('--follow'))
      return tailTask(
        reply.id,
        { ...parsed, after: reply.cursor },
        io,
        out,
        err,
      )
  }
  return 0
}
