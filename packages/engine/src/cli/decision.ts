import { Cause, Effect, Exit, Option, Schema } from 'effect'
import { Event } from '../store/event.ts'
import { renderReview, review } from './approval.ts'
import { editBody } from './body.ts'
import { configuredClient, readFault } from './client.ts'
import type { parse } from './commands.ts'
import { jsonLine, type renderer, summary } from './render.ts'
import type { CliIo } from './run.ts'
import { snapshot } from './show.ts'
import { tailTask } from './tail.ts'

function unknownOutcome(task: string) {
  return {
    code: 'outcome_unknown',
    task,
    message: `The decision may have committed. Inspect nigel task tail ${task} --verbose before trying again.`,
  }
}

export async function decide(
  id: string,
  gate: string,
  parsed: ReturnType<typeof parse>,
  io: CliIo,
  out: ReturnType<typeof renderer>,
  err: ReturnType<typeof renderer>,
) {
  const { flags } = parsed
  const json = flags.has('--json')
  const decision = parsed.name === 'approve' ? 'approved' : 'rejected'
  let submitting: string | undefined
  const result = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const client = yield* configuredClient(io.env ?? {})
      const current = yield* snapshot(client, id)
      const task = current.id
      let { digest, note } = parsed
      if (!digest) {
        const opening = yield* review(client, current, gate)
        io.stdout(renderReview(opening, out))
        digest = opening.digest
        const declined = { code: 'declined', message: 'No decision sent.' }
        const prompt = io.readLine
        if (!prompt) return yield* Effect.fail(declined)
        if (decision === 'rejected' && note === undefined) {
          io.stdout(
            `${out.command('?')} Reason (optional, /edit for longer text):`,
          )
          let line = yield* Effect.promise(prompt)
          if (line === undefined) return yield* Effect.fail(declined)
          if (line === '/edit') {
            const draft = yield* Effect.tryPromise({
              try: () => editBody(io, 'note'),
              catch: () => ({
                code: 'editor',
                message: 'Cannot open the editor or its temporary file.',
              }),
            })
            if (typeof draft === 'number')
              return yield* Effect.fail({
                code: 'interrupted',
                message: 'Editor interrupted.',
                status: draft,
              })
            if (typeof draft !== 'string')
              return yield* Effect.fail({ code: 'editor', ...draft })
            line = draft
          }
          if (line.trim()) note = line
        }
        const action = decision === 'approved' ? 'Approve' : 'Reject'
        for (;;) {
          io.stdout(
            `${out.command('?')} ${action} ${gate} for ${summary(opening.reference)}? (Y/n)`,
          )
          const line = (yield* Effect.promise(prompt))?.toLowerCase()
          if (line === '' || line === 'y' || line === 'yes') break
          if (line === undefined || line === 'n' || line === 'no')
            return yield* Effect.fail(declined)
        }
      }
      const reply = yield* client
        .decideGate(
          task,
          gate,
          {
            decision,
            digest,
            board: 'cli',
            shown: parsed.digest ? 'none' : 'client',
            ...(note && { note }),
          },
          () => {
            submitting = task
          },
        )
        .pipe(
          Effect.mapError((error) => {
            if (error._tag === 'OutcomeUnknownError')
              return unknownOutcome(task)
            if (error._tag === 'ApiError') {
              const { code } = error.error
              if (code === 'subject_removed')
                return { code, message: 'The approval subject was removed.' }
              if (code === 'digest_mismatch' || code === 'not_open')
                return {
                  code,
                  message: `Approval changed. Inspect with nigel task approval show ${task} ${gate}.`,
                }
              if (
                ['invalid_input', 'possible_secret', 'body_too_large'].includes(
                  code,
                )
              )
                return {
                  code,
                  message: 'Check the note length and remove possible secrets.',
                }
            }
            const fault = readFault(error)
            return fault.code === 'refused'
              ? {
                  code: fault.code,
                  message: 'Decision refused. Check your role and the gate.',
                }
              : fault
          }),
        )
      const validCursor = Schema.is(Event.fields.cursor)
      if (
        reply.head.task !== task ||
        !validCursor(reply.head.cursor) ||
        !validCursor(reply.cursor)
      )
        return yield* Effect.fail(unknownOutcome(task))
      return { id, gate, decision, digest, ...reply }
    }),
    { signal: io.signal },
  )
  if (Exit.isFailure(result)) {
    const stopped = Cause.hasInterruptsOnly(result.cause)
    const error = Option.getOrElse(Cause.findErrorOption(result.cause), () =>
      submitting
        ? unknownOutcome(submitting)
        : {
            code: stopped ? 'interrupted' : 'failed',
            message: 'No decision sent.',
          },
    )
    if (json) io.stdout(jsonLine({ error }))
    else io.stderr(`${err.error} ${error.message} [${error.code}]`)
    if ('status' in error && typeof error.status === 'number')
      return error.status
    return stopped ? (io.signal?.reason === 'SIGTERM' ? 143 : 130) : 1
  }
  const { head, cursor, masking } = result.value
  if (json) io.stdout(jsonLine(result.value))
  else {
    io.stdout(
      `${out.success} ${decision === 'approved' ? 'Approved' : 'Rejected'} ${gate} for ${head.task}`,
    )
    if (masking)
      io.stdout(
        `  Masked values: ${masking.replacements.toLocaleString('en-US')}`,
      )
    io.stdout(`  Receipt: ${head.cursor}:${head.hash}`)
    io.stdout(
      `  ${out.command(`nigel task verify ${head.task} --head ${head.cursor}:${head.hash}`)}`,
    )
    if (flags.has('--follow'))
      return tailTask(head.task, { ...parsed, after: cursor }, io, out, err)
  }
  return 0
}
