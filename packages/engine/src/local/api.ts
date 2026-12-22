import { randomBytes } from 'node:crypto'
import { mkdir, open, readdir, rename } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { Cause, Context, Deferred, Effect, Exit, Layer, Logger } from 'effect'
import { ApiListenerError, listenForApi } from '../api/server.ts'
import type { parse } from '../cli/commands.ts'
import type { CliIo } from '../cli/run.ts'
import { fileActions } from '../engine/background.ts'
import { AskablePeople } from '../engine/people.ts'
import { startAcpSession } from '../harness/acp.ts'
import { claudeCodeAdapter } from '../harness/claude-code.ts'
import { fakeHarnessAdapter } from '../harness/fake.ts'
import { inProcess, RunnerApi } from '../runner/api.ts'
import { Blobs, localBlobs } from '../runner/blobs.ts'
import { HarnessAdapters, SandboxProviders } from '../runner/plugins.ts'
import { FileActions } from '../runner/publication.ts'
import { reinspectExecution } from '../runner/recovery.ts'
import { startRunner } from '../runner/runner.ts'
import { Secrets } from '../runner/secrets.ts'
import { ToolServer } from '../runner/tools.ts'
import { localTranscripts, Transcripts } from '../runner/transcripts.ts'
import { Admission } from '../runs/admission.ts'
import { outstandingExecutions } from '../runs/executions.ts'
import { runnerGone } from '../runs/leases.ts'
import { inspectLocalWork, localSandboxProvider } from '../sandbox/local.ts'
import { Database, DatabaseError } from '../store/database.ts'
import { defaults } from '../store/defaults.ts'
import { TransactionClock } from '../store/transaction-clock.ts'
import { withLocalStart } from './consent.ts'
import { startControl } from './control.ts'
import { defaultPath } from './environment.ts'
import { LocalError } from './error.ts'
import type { Folder } from './folder.ts'
import { startDatabase } from './postgres.ts'
import { localContent, localSecrets } from './secrets.ts'

async function localToken(folder: Folder) {
  const file = join(folder.path, 'token')
  if (
    folder.state === 'interrupted' &&
    !(await readdir(folder.path)).includes('token')
  ) {
    const pending = join(folder.path, '.token-new')
    await using directory = await open(folder.path, 'r')
    await using handle = await open(pending, 'w', 0o600)
    await handle.writeFile(randomBytes(32).toString('hex'))
    await handle.sync()
    await rename(pending, file)
    await directory.sync()
  }
  await using handle = await open(file, 'r')
  if ((await handle.stat()).size === 64) {
    const token = await handle.readFile('utf8')
    if (/^[0-9a-f]{64}$/.test(token)) return token
  }
  throw new LocalError('Malformed local API token.')
}

// Why: folder ownership excludes the old controller, not its commands. End each
// claim with its hold before inspecting any of the resulting obligations.
const rebuild = Effect.fnUntraced(function* (workspaces: string) {
  const holders = yield* (yield* Database).query(
    'select distinct holder from runs where holder is not null',
  )
  for (const { holder } of holders) yield* runnerGone(String(holder))
  const executions = yield* outstandingExecutions
  const pending = executions.filter((e) => e.terminationPending)
  if (!pending.length) return executions
  yield* Effect.forEach(
    pending,
    ({ run, attempt, provider }) =>
      reinspectExecution(
        { run, attempt },
        provider === 'local'
          ? inspectLocalWork(workspaces, `${run}-${attempt}`)
          : Effect.succeed({ groups: 'unknown', coverage: 'group_only' }),
      ),
    { concurrency: 'unbounded', discard: true },
  )
  return yield* outstandingExecutions
})

type LocalStart = {
  readonly executions: Effect.Success<typeof outstandingExecutions>
} & (
  | { readonly status: 'recovery_required' }
  | {
      readonly status: 'ready'
      readonly services: Context.Context<
        Database | AskablePeople | TransactionClock | Admission
      >
    }
)

export function withLocalApi<A>(
  parsed: ReturnType<typeof parse>,
  io: CliIo,
  use: (
    start: LocalStart,
    facts: {
      data: string
      url: string
      capacity: number
      database: Awaited<ReturnType<typeof startDatabase>>['database']
      notes: string[]
      empty: boolean
    },
  ) => Promise<A>,
) {
  let pending = 'startup cleanup'
  let timer: NodeJS.Timeout | undefined
  const stopping = () => {
    if (timer) return
    const since = performance.now()
    timer = setInterval(() => {
      const seconds = Math.round((performance.now() - since) / 1000)
      io.stderr(`Stopping (${seconds} s): waiting for ${pending}.`)
      if (!io.errorTty) clearInterval(timer)
    }, defaults.stopNoticeMs)
  }
  io.signal?.addEventListener('abort', stopping, { once: true })
  return withLocalStart(parsed, io, async (options, folder) => {
    const { data, port, capacity } = options
    const { username } = userInfo()
    const environment = io.env ?? {}
    const token = await localToken(folder)
    io.signal?.throwIfAborted()
    await io.foreground?.()
    io.signal?.throwIfAborted()
    const ownershipLost = new AbortController()
    const run = Effect.gen(function* () {
      const db = yield* Effect.acquireRelease(
        Effect.promise(() => startDatabase(folder, io.signal, port)),
        (db) =>
          Effect.promise(async () => {
            pending = 'PostgreSQL shutdown'
            await db.stop()
            pending = 'folder release'
          }),
      )
      const notes = [...db.notes]
      let ready = false
      // Why watch until release: the lock can disappear after the runner stops.
      const ownership = db.ownership.then((state) => {
        if (state === 'lost') ownershipLost.abort()
      })
      const lost = Effect.promise(() => ownership)
      const serve = Effect.gen(function* () {
        if (folder.state === 'interrupted')
          yield* Effect.uninterruptible(Effect.promise(() => folder.finish()))
        const pool = yield* Database.connect(db.appUrl)
        // Why one transaction per standalone read: interruption must cancel
        // lock waits before pool shutdown, without holding locks over file I/O.
        const app = Database.of({
          ...pool,
          query: (text, parameters) =>
            pool.transaction((tx) => tx.query(text, parameters)),
        })
        const workspaces = join(data, 'workspaces')
        const executions = yield* Effect.provideService(
          rebuild(workspaces),
          Database,
          app,
        )
        const held = executions.some((e) => e.terminationPending)
        const empty =
          !held &&
          (yield* app.query('select 1 from projects limit 1')).length === 0
        const clock = yield* TransactionClock
        const admission = yield* Admission
        const start: LocalStart = held
          ? { status: 'recovery_required', executions }
          : {
              status: 'ready',
              executions,
              services: Context.make(Database, app).pipe(
                Context.add(AskablePeople, yield* AskablePeople),
                Context.add(TransactionClock, clock),
                Context.add(Admission, admission),
              ),
            }
        const content = yield* localContent(data, environment, token, app)
        const root = join(data, 'blobs')
        const blobs = localBlobs(root, new Set(executions.map((e) => e.task)))
        const actions = yield* Effect.provideService(fileActions, Database, app)
        const initialized = yield* Deferred.make<void>()
        let full: (() => boolean) | undefined
        yield* listenForApi(token, app, {
          port,
          closeOn: ownershipLost.signal,
          ready: () => ready && !io.signal?.aborted,
          full: start.status === 'ready' ? () => full?.() ?? false : undefined,
          blobs,
          ...(start.status === 'ready' && { actions }),
          writes: {
            user: { id: username, name: username },
            content,
            clock,
            admission,
          },
        })
        if (start.status === 'ready') {
          const transcripts = localTranscripts(join(data, 'transcripts'))
          yield* startControl(initialized, io.stderr).pipe(
            Effect.provideService(Transcripts, transcripts),
            Effect.provide(start.services),
          )
          yield* Effect.promise(() =>
            mkdir(root, { recursive: true, mode: 0o700 }),
          )
          const tools = yield* ToolServer.httpWithLimit()
          const adapter = yield* claudeCodeAdapter(startAcpSession)
          const fake = yield* fakeHarnessAdapter({
            // Why: a long-lived runner must not keep session prompts or secrets.
            recordSessions: false,
            script: (turn) =>
              turn === 1
                ? [
                    { type: 'say', text: 'The fake harness does no work.' },
                    {
                      type: 'call',
                      name: 'submit_result',
                      args: {
                        result: { summary: 'The fake harness did no work.' },
                      },
                    },
                  ]
                : [],
          })
          const provider = yield* localSandboxProvider({
            root: workspaces,
            sweep: Effect.fnUntraced(function* (folders: readonly string[]) {
              // Why: a mark alone cannot tie a folder to this deployment. The claim
              // keeps one transcript row per attempt even after object deletion.
              const known = yield* app.query(
                `select folder from unnest($1::text[]) as names(folder)
                   join runs r on r.id = split_part(folder, '-', 1)
                   join transcripts t on t.run = r.id
                  where r.provider = 'local' and folder = t.run || '-' || t.attempt`,
                [folders],
              )
              const sweep = new Set(known.map((row) => String(row.folder)))
              for (const e of executions) sweep.delete(`${e.run}-${e.attempt}`)
              return sweep
            }),
          })
          // Why only standalone claim reads: admission and candidate selection
          // own no lease. A task transaction may already have committed one.
          const cancelled = new DatabaseError({
            message: 'Claim read cancelled during shutdown',
            cause: undefined,
          })
          const stopReads = yield* Deferred.make<never, DatabaseError>()
          const claims = yield* Effect.provide(
            inProcess,
            Context.add(start.services, Database, {
              ...app,
              query: (text, parameters) =>
                Effect.raceFirst(
                  app.query(text, parameters),
                  Deferred.await(stopReads),
                ),
            }),
          )
          const form = yield* Effect.provide(inProcess, start.services)
          const runner = yield* startRunner(
            'local',
            {
              PATH: environment.PATH ?? defaultPath,
              LANG: environment.LANG ?? 'C',
              TERM: environment.TERM ?? 'dumb',
            },
            capacity,
            Deferred.await(initialized),
          ).pipe(
            Effect.provideService(Secrets, localSecrets(data, environment)),
            Effect.provideService(Blobs, blobs),
            Effect.provideService(FileActions, actions),
            Effect.provideService(Transcripts, transcripts),
            Effect.provideService(
              RunnerApi,
              RunnerApi.make({
                ...form,
                // Why return no claim: interrupting the claims fiber would
                // interrupt its active attempts before their reports arrive.
                claim: (input) =>
                  claims.claim(input).pipe(
                    Effect.catchIf(
                      (error) => error === cancelled,
                      () => Effect.undefined,
                    ),
                  ),
              }),
            ),
            Effect.provideService(
              HarnessAdapters,
              yield* HarnessAdapters.fromList([adapter, fake]),
            ),
            Effect.provideService(
              SandboxProviders,
              yield* SandboxProviders.fromList([provider]),
            ),
            Effect.provideService(ToolServer, tools),
          )
          full = runner.full
          // Why keep watching ownership: the serving race ends before reports drain.
          yield* Effect.addFinalizer(() => {
            Deferred.doneUnsafe(stopReads, Effect.fail(cancelled))
            if (ownershipLost.signal.aborted) return Effect.void
            pending = 'runner claims and reports'
            return Effect.raceFirst(
              Effect.interruptible(runner.stop),
              Effect.interruptible(lost),
            ).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  pending = 'local services to close'
                }),
              ),
            )
          })
        }
        io.signal?.throwIfAborted()
        folder.running()
        ready = true
        yield* Deferred.succeed(initialized, undefined)
        return yield* Effect.promise(() =>
          use(start, {
            data,
            url: `http://127.0.0.1:${port}`,
            capacity,
            database: db.database,
            notes,
            empty,
          }),
        )
      }).pipe(
        Effect.provide([
          AskablePeople.layer([username]),
          TransactionClock.layer,
          Admission.trustedLocal.pipe(
            Layer.provide(
              Logger.layer([
                Logger.make(({ message }) => notes.push(String(message))),
              ]),
            ),
          ),
        ]),
        Effect.provideService(Logger.LogToStderr, true),
      )
      return yield* Effect.raceFirst(
        serve,
        Effect.andThen(lost, Effect.interrupt),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            ready = false
            pending = 'local services to close'
            stopping()
          }),
        ),
      )
    })
    const result = await Effect.runPromiseExit(Effect.scoped(run), {
      signal: io.signal,
    })
    if (ownershipLost.signal.aborted) {
      throw new LocalError('Lost PostgreSQL ownership. Restart nigel.', {
        cause: Exit.isFailure(result) ? result.cause : undefined,
      })
    }
    if (Exit.isSuccess(result)) return result.value
    if (Cause.hasInterruptsOnly(result.cause)) io.signal?.throwIfAborted()
    const primary = Cause.squash(result.cause)
    const error =
      primary instanceof ApiListenerError && primary.code === 'EADDRINUSE'
        ? new LocalError(
            `Port ${port} is busy. Choose another --port and set NIGEL_URL to http://127.0.0.1:<port>.`,
          )
        : primary
    const cleanup = result.cause.reasons.slice(1).filter(Cause.isDieReason)
    if (cleanup.length) {
      const message =
        error instanceof Error ? error.message : 'Local API failed.'
      throw new AggregateError(
        [error, ...cleanup.map((reason) => reason.defect)],
        `${message} Cleanup also failed.`,
      )
    }
    throw error
  }).finally(() => {
    io.signal?.removeEventListener('abort', stopping)
    clearInterval(timer)
  })
}
