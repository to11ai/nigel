import { createRequire } from 'node:module'
import { localData } from '../local/environment.ts'
import { LocalError } from '../local/error.ts'
import {
  missingPostgres,
  platform,
  postgresEntry,
} from '../local/postgres-installation.ts'
import { type parse, release } from './commands.ts'
import { jsonLine, type renderer, summary } from './render.ts'
import type { CliIo } from './run.ts'

export async function up(
  parsed: ReturnType<typeof parse>,
  io: CliIo,
  out: ReturnType<typeof renderer>,
  err: ReturnType<typeof renderer>,
) {
  const json = parsed.flags.has('--json')
  let started = false
  try {
    io.signal?.throwIfAborted()
    const entry = postgresEntry()
    try {
      if (!entry) throw new Error()
      // Why first: the driver imports the platform without awaiting it.
      createRequire(import.meta.url)(entry)
      if (io.loadPostgres) await io.loadPostgres()
      else await import('embedded-postgres')
    } catch {
      const data = localData(io, parsed.local?.data)
      throw new LocalError(
        `${missingPostgres(platform)} Data: ${data ?? 'invalid NIGEL_DATA'}`,
      )
    }
    const { withLocalApi } = await import('../local/api.ts')
    await withLocalApi(
      parsed,
      io,
      async (
        { status, executions },
        { data, url, capacity, database, notes, empty },
      ) => {
        io.signal?.throwIfAborted()
        const held = status === 'recovery_required'
        if (held)
          notes.push(
            'Inspect each affected task with nigel task recovery <id>. After resolving all termination holds, restart nigel up with the same data folder.',
          )
        const references = executions.map(
          ({ task, run, attempt, terminationPending }) => ({
            task,
            run,
            attempt,
            termination_pending: terminationPending,
          }),
        )
        const hint = 'Next: nigel apply'
        if (json)
          io.stdout(
            jsonLine({
              status,
              version: release.version,
              url,
              data,
              database,
              runner: { capacity, recovery_policy: 'trusted_local' },
              notes: empty ? [...notes, hint] : notes,
              executions: references,
            }),
          )
        else
          io.stdout(
            [
              `${out.heading(`nigel ${release.version}`)}  ${held ? `${out.attention} Recovery required. Execution is paused.` : `${out.success} Ready`}`,
              `API: ${url}  PostgreSQL: running`,
              `Data: ${summary(data)}`,
              `Runner: trusted_local (${held ? 'paused' : 'running'}, capacity ${capacity}). All projects run as your OS user.`,
              ...notes.map((note) => `${out.attention} ${note}`),
              ...references.map(
                (e) =>
                  `${out.attention} ${summary(e.task)} ${summary(e.run)} attempt ${e.attempt}: ${e.termination_pending ? 'termination unconfirmed' : 'cleanup pending'}`,
              ),
              ...(empty ? [`Next: ${out.command('nigel apply')}`] : []),
              'Press Ctrl+C to stop. A second signal forces exit.',
            ].join('\n'),
          )
        started = true
        return new Promise<never>(() => {})
      },
    )
  } catch (failure) {
    const interrupted = io.signal?.aborted && failure === io.signal.reason
    if (interrupted && started) return 0
    const cleanup = failure instanceof AggregateError
    const primary = cleanup ? failure.errors[0] : failure
    const message = interrupted
      ? 'Startup interrupted.'
      : primary instanceof LocalError
        ? primary.message
        : 'Local deployment failed. Check the data folder and restart nigel.'
    const error = {
      code: interrupted
        ? 'interrupted'
        : started
          ? 'deployment_failed'
          : 'startup_failed',
      message: cleanup ? `${message} Cleanup also failed.` : message,
    }
    if (json && !started) io.stdout(jsonLine({ error }))
    else io.stderr(`${err.error} ${summary(error.message)} [${error.code}]`)
    return interrupted ? 0 : 1
  }
  return 0
}
