import { randomBytes } from 'node:crypto'
import { mkdir, open, readdir, rename } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { Cause, Context, Deferred, Effect, Exit, Logger } from 'effect'
import { ApiListenerError, listenForApi } from '../api/server.ts'
import type { parseUp } from '../cli/commands.ts'
import type { CliIo } from '../cli/run.ts'
import { fileActions } from '../engine/background.ts'
import { AskablePeople } from '../engine/people.ts'
import { startAcpSession } from '../harness/acp.ts'
import { claudeCodeAdapter } from '../harness/claude-code.ts'
import { inProcess, RunnerApi } from '../runner/api.ts'
import { Blobs, localBlobs } from '../runner/blobs.ts'
import { HarnessAdapters, SandboxProviders } from '../runner/plugins.ts'
import { FileActions } from '../runner/publication.ts'
import { startRunner } from '../runner/runner.ts'
import { Secrets } from '../runner/secrets.ts'
import { ToolServer } from '../runner/tools.ts'
import { localTranscripts, Transcripts } from '../runner/transcripts.ts'
import { Admission } from '../runs/admission.ts'
import { outstandingExecutions } from '../runs/executions.ts'
import { localSandboxProvider } from '../sandbox/local.ts'
import { Database } from '../store/database.ts'
import { TransactionClock } from '../store/transaction-clock.ts'
import { withLocalStart } from './consent.ts'
import { startControl } from './control.ts'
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
  throw new Error('Malformed local API token.')
}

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
  parsed: ReturnType<typeof parseUp>,
  io: CliIo,
  use: (start: LocalStart) => Promise<A>,
) {
  return withLocalStart(parsed, io, async (options, folder) => {
    const { data, port, capacity } = options
    const { username } = userInfo()
    const environment = io.env ?? {}
    const token = await localToken(folder)
    const run = Effect.gen(function* () {
      const db = yield* Effect.acquireRelease(
        Effect.promise(() => startDatabase(folder)),
        (db) => Effect.promise(db.stop),
      )
      let ready = false
      let ownershipLost = false
      const serve = Effect.gen(function* () {
        if (folder.state === 'interrupted')
          yield* Effect.uninterruptible(Effect.promise(() => folder.finish()))
        const app = yield* Database.connect(db.appUrl)
        const executions = yield* Effect.provideService(
          outstandingExecutions,
          Database,
          app,
        )
        const clock = yield* TransactionClock
        const admission = yield* Admission
        const start: LocalStart = executions.some((e) => e.terminationPending)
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
          ready: () => ready,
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
          const provider = yield* localSandboxProvider({
            root: join(data, 'workspaces'),
            preserve: new Set(executions.map((e) => `${e.run}-${e.attempt}`)),
          })
          const runner = yield* startRunner(
            'local',
            {
              PATH: environment.PATH ?? '/usr/bin:/bin',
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
              RunnerApi.make(yield* Effect.provide(inProcess, start.services)),
            ),
            Effect.provideService(
              HarnessAdapters,
              yield* HarnessAdapters.fromList([adapter]),
            ),
            Effect.provideService(
              SandboxProviders,
              yield* SandboxProviders.fromList([provider]),
            ),
            Effect.provideService(ToolServer, tools),
          )
          full = runner.full
          // The serving race has ended. Keep watching ownership while reports drain.
          yield* Effect.addFinalizer(() =>
            ownershipLost
              ? Effect.void
              : Effect.raceFirst(
                  Effect.interruptible(runner.stop),
                  Effect.interruptible(Effect.orDie(lost)),
                ),
          )
        }
        folder.running()
        ready = true
        yield* Deferred.succeed(initialized, undefined)
        return yield* Effect.promise(() => use(start))
      }).pipe(
        Effect.provide([
          AskablePeople.layer([username]),
          TransactionClock.layer,
          Admission.trustedLocal,
        ]),
        Effect.provideService(Logger.LogToStderr, true),
      )
      const lost = Effect.promise(() => db.ownership).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            ownershipLost = true
          }),
        ),
        Effect.andThen(
          Effect.fail(
            new ApiListenerError({
              message: 'Lost PostgreSQL ownership. Restart nigel.',
              cause: 'lost',
            }),
          ),
        ),
      )
      return yield* Effect.raceFirst(serve, lost).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            ready = false
          }),
        ),
      )
    })
    const result = await Effect.runPromiseExit(Effect.scoped(run), {
      signal: io.signal,
    })
    if (Exit.isSuccess(result)) return result.value
    const primary = Cause.squash(result.cause)
    const error =
      primary instanceof ApiListenerError && primary.code === 'EADDRINUSE'
        ? new Error(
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
  })
}
