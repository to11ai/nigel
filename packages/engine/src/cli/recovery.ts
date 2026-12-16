import { Cause, Effect, Exit, Option } from 'effect'
import { detachedRisk } from '../store/event-types.ts'
import { configuredClient, readFault } from './client.ts'
import type { parse } from './commands.ts'
import { jsonLine, type renderer, summary } from './render.ts'
import type { CliIo } from './run.ts'

export async function recoverExecution(
  id: string,
  { flags, cursor, note }: ReturnType<typeof parse>,
  io: CliIo,
  out: ReturnType<typeof renderer>,
  err: ReturnType<typeof renderer>,
) {
  const json = flags.has('--json')
  let submitting = false
  const unknown = {
    code: 'outcome_unknown',
    message: `Risk may have been accepted. Check nigel task recovery ${id} before trying again.`,
  }
  const result = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const client = yield* configuredClient(io.env ?? {})
      if (!cursor || !note)
        return yield* client.recovery(id).pipe(Effect.mapError(readFault))
      const receipt = yield* client
        .acceptRisk(id, { inspection: cursor, note }, () => {
          submitting = true
        })
        .pipe(
          Effect.mapError((error) => {
            if (error._tag === 'OutcomeUnknownError') return unknown
            if (error._tag === 'ApiError') {
              const { code } = error.error
              if (code === 'stale_inspection' || code === 'invalid_cursor')
                return {
                  code,
                  message: `Cannot accept this inspection. Check nigel task recovery ${id}.`,
                }
              if (
                [
                  'invalid_input',
                  'possible_secret',
                  'body_too_large',
                  'masking_unavailable',
                ].includes(code)
              )
                return {
                  code,
                  message:
                    'Cannot save the note. Check its length, secrets and masking configuration.',
                }
            }
            return readFault(error)
          }),
        )
      return { ...receipt, inspection: cursor, accepted: true }
    }),
    { signal: io.signal },
  )
  if (Exit.isFailure(result)) {
    const stopped = Cause.hasInterruptsOnly(result.cause)
    const error = Option.getOrElse(Cause.findErrorOption(result.cause), () =>
      submitting
        ? unknown
        : {
            code: stopped ? 'interrupted' : 'failed',
            message: 'No decision sent.',
          },
    )
    if (json) io.stdout(jsonLine({ error }))
    else io.stderr(`${err.error} ${error.message} [${error.code}]`)
    return stopped ? (io.signal?.reason === 'SIGTERM' ? 143 : 130) : 1
  }
  const reply = result.value
  if (json) io.stdout(jsonLine(reply))
  else if ('accepted' in reply) {
    io.stdout(
      `${out.success} Risk accepted for ${summary(reply.head.task)} at ${summary(reply.inspection)}. Stop not verified.`,
    )
    if (reply.masking) io.stdout(out.masked(reply.masking.replacements))
  } else {
    io.stdout(`Local recovery for ${reply.task}`)
    if (!reply.executions.length)
      io.stdout('  No recovery obligations recorded.')
    for (const {
      run,
      attempt,
      scope,
      policy,
      inspection,
      accepted,
      cleanupPending,
      terminationPending,
    } of reply.executions) {
      io.stdout(`\n${summary(run)} attempt ${attempt}`)
      io.stdout(`  Scope: ${scope}  Policy: ${policy ?? 'not recorded'}`)
      io.stdout(
        `  Termination hold: ${terminationPending ? 'yes' : 'no'}  Cleanup pending: ${cleanupPending ? 'yes' : 'no'}`,
      )
      if (inspection) {
        io.stdout(`  Evidence: ${inspection.evidence} (${inspection.cursor})`)
        if (accepted)
          io.stdout(
            `  Risk accepted by ${summary(accepted.by)} (${accepted.cursor}). Stop not verified.`,
          )
        else if (inspection.outcome === 'verified')
          io.stdout('  Verified stop.')
        else if (inspection.outcome === 'retry')
          io.stdout('  Awaiting reinspection.')
        else if (inspection.evidence === 'occupied')
          io.stdout('  Group occupied. Cannot accept risk.')
        else
          io.stdout(
            `  Owner: nigel task recovery ${reply.task} --accept-risk ${inspection.cursor} --note <reason>`,
          )
      } else io.stdout('  No inspection recorded.')
      if (
        (!inspection && terminationPending) ||
        inspection?.risk === 'may_still_act'
      )
        io.stdout(`  ${out.attention} Execution may still be active.`)
      if (inspection?.risk === 'detached_work' || policy === 'trusted_local')
        io.stdout(`  ${out.attention} ${detachedRisk}`)
    }
  }
  return 0
}
