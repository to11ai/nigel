import { Cause, Effect, Exit, Option } from 'effect'
import { isId } from '../store/ids.ts'
import { configuredClient, readFault } from './client.ts'
import type { parse } from './commands.ts'
import { jsonLine, type renderer, summary } from './render.ts'
import type { CliIo } from './run.ts'
import { snapshot } from './show.ts'
import { tailTask } from './tail.ts'

type Style = ReturnType<typeof renderer>

export async function redirectRun(
  id: string,
  text: string,
  parsed: ReturnType<typeof parse>,
  io: CliIo,
  out: Style,
  err: Style,
) {
  const { flags, run: requested } = parsed
  const json = flags.has('--json')
  const prompt = !json && !io.ci && io.tty && io.readLine
  const confirm = Effect.fnUntraced(function* (action: string) {
    if (!prompt) return false
    for (;;) {
      io.stdout(`${out.command('?')} ${action}? (Y/n)`)
      const line = (yield* Effect.promise(prompt))?.trim().toLowerCase()
      if (line === '' || line === 'y' || line === 'yes') return true
      if (line === undefined || line === 'n' || line === 'no') return false
    }
  })
  let task: string | undefined
  let run = requested
  let dispatched = false
  const uncertain = () => ({
    code: 'outcome_unknown',
    message: `The redirect may have committed. Check with nigel task tail ${task} before trying again.`,
  })
  const result = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const client = yield* configuredClient(io.env ?? {})
      const current = yield* snapshot(client, id)
      task = current.id
      const live = current.run
      const absent = {
        code: 'no_live_run',
        message: `No live agent run. To save a comment, use nigel task comment ${task}.`,
      }
      const stale = {
        code: 'stale_run',
        message: `The agent run changed. Inspect it with nigel task show ${task}.`,
      }
      if (
        live?.kind !== 'agent' ||
        !['running', 'waiting', 'paused'].includes(live.state)
      )
        return yield* Effect.fail(absent)
      if (!isId('run', live.id))
        return yield* Effect.fail({
          code: 'incompatible_reply',
          message: 'Invalid run id in task snapshot.',
        })
      run ??= live.id
      if (run !== live.id) return yield* Effect.fail(stale)
      if (!json) {
        io.stdout(
          `${out.attention} Redirecting ${run} will interrupt the current work on ${task}.`,
        )
        for (const question of current.questions) {
          if (question.run === run)
            io.stdout(
              `  Skip question ${question.number}:\n${out.quoteLines(question.text || '(removed)')}`,
            )
        }
      }
      if (
        !flags.has('--yes') &&
        !(yield* confirm(`Redirect ${run} on ${summary(id)}`))
      )
        return yield* Effect.fail({
          code: 'declined',
          message: 'Redirect declined. No change sent.',
        })
      const reply = yield* client
        .redirect(task, { run, text }, () => {
          dispatched = true
        })
        .pipe(
          Effect.mapError((fault) => {
            if (fault._tag === 'OutcomeUnknownError') return uncertain()
            if (fault._tag === 'ApiError') {
              const { code, field } = fault.error
              if (fault.status === 409 && code === 'no_live_run') return absent
              if (fault.status === 409 && code === 'stale_run') return stale
              if (
                [
                  'invalid_input',
                  'body_too_large',
                  'possible_secret',
                  'secret_in_input',
                  'masking_unavailable',
                ].includes(code)
              )
                return {
                  code,
                  field:
                    field === 'run' || field === 'text' ? field : undefined,
                  message:
                    'Check the run id, instruction length and possible secrets.',
                }
            }
            return readFault(fault)
          }),
        )
      if (reply.head.task !== task) return yield* Effect.fail(uncertain())
      return reply
    }).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          if (error.code !== 'no_live_run' || !task || !prompt)
            return yield* Effect.fail(error)
          dispatched = false
          io.stdout(
            `${out.attention} Redirect refused: no live agent run. [no_live_run]`,
          )
          if (yield* confirm(`Save the instruction as a comment on ${task}`))
            return { commentOn: task }
          return yield* Effect.fail(error)
        }),
      ),
    ),
    { signal: io.signal },
  )
  if (Exit.isFailure(result)) {
    const stopped = Cause.hasInterruptsOnly(result.cause)
    const error = Option.getOrElse(Cause.findErrorOption(result.cause), () =>
      dispatched
        ? uncertain()
        : {
            code: stopped ? 'interrupted' : 'failed',
            message: 'No redirect sent.',
          },
    )
    if (json) io.stdout(jsonLine({ id, task, run, error }))
    else
      io.stderr(
        `${err.error} Redirect failed. ${error.message} [${error.code}]`,
      )
    return stopped ? (io.signal?.reason === 'SIGTERM' ? 143 : 130) : 1
  }
  const reply = result.value
  if ('commentOn' in reply) return reply
  const { head, cursor, masking } = reply
  if (json) io.stdout(jsonLine({ id, run, ...reply }))
  else {
    io.stdout(
      `${out.success} Redirect requested for ${run} on ${head.task} ${out.dim(summary(cursor))}\n  Receipt: ${summary(head.cursor)}:${head.hash}`,
    )
    if (masking) io.stdout(out.masked(masking.replacements))
  }
  if (flags.has('--follow'))
    return tailTask(head.task, { ...parsed, after: cursor }, io, out, err)
  return 0
}
