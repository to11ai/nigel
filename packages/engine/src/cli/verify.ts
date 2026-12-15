import { Effect, Exit } from 'effect'
import type { Verify } from '../api/contract.ts'
import { configuredClient, readFault, reportReadFailure } from './client.ts'
import { jsonLine, type renderer, summary } from './render.ts'
import type { CliIo } from './run.ts'

export async function verifyTask(
  id: string,
  head: (typeof Verify.Type)['head'],
  io: CliIo,
  json: boolean,
  out: ReturnType<typeof renderer>,
  err: ReturnType<typeof renderer>,
) {
  const result = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const client = yield* configuredClient(io.env ?? {})
      return yield* client.verify(id, head).pipe(Effect.mapError(readFault))
    }),
    { signal: io.signal },
  )
  if (Exit.isFailure(result))
    return reportReadFailure(
      result.cause,
      io,
      json,
      err,
      'Verification interrupted.',
    )
  const verdict = result.value
  if (json) {
    const headMatches =
      head && (verdict.fits || verdict.field === 'head')
        ? verdict.fits
        : undefined
    io.stdout(jsonLine({ id, ...verdict, headMatches }))
  } else if (verdict.fits) {
    const lines = [
      `${out.success} ${summary(id)}: retained thread is consistent`,
      `  Checked ${verdict.events.toLocaleString('en-US')} ${verdict.events === 1 ? 'event' : 'events'}`,
    ]
    if (head) lines.push('  Saved head matches')
    if (verdict.retention?.length) {
      lines.push('  Output deleted by retention:')
      for (const { run, attempt, streamEvents } of verdict.retention)
        lines.push(
          `  ${summary(run)}, attempt ${attempt}: ${streamEvents.toLocaleString('en-US')} stream ${streamEvents === 1 ? 'event' : 'events'}`,
        )
    }
    io.stdout(lines.join('\n'))
  } else {
    const reason =
      verdict.field === 'head'
        ? 'Saved head missing or mismatched'
        : 'First thread mismatch'
    const lines = [
      `${out.error} ${summary(id)}: ${reason}`,
      `  Cursor: ${out.dim(summary(verdict.cursor))}`,
      `  Field: ${summary(verdict.field)}`,
    ]
    if ('type' in verdict)
      lines.push(`  Event: ${out.dim(summary(verdict.type))}`)
    io.stdout(lines.join('\n'))
  }
  return verdict.fits ? 0 : 1
}
