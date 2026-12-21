import { existsSync, rmSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Cause, DateTime, Effect, Exit, Layer, Logger } from 'effect'
import { TestClock } from 'effect/testing'
import type { DefinitionCase } from '../definition/cases.ts'
import type { Definition, DefinitionFiles } from '../definition/parse.ts'
import { fileActions } from '../engine/background.ts'
import { cancelTask } from '../engine/move.ts'
import { AskablePeople } from '../engine/people.ts'
import { fakeHarnessAdapter } from '../harness/fake.ts'
import { startPostgres } from '../local/postgres.ts'
import { RunnerApi } from '../runner/api.ts'
import { Blobs, localBlobs } from '../runner/blobs.ts'
import { HarnessAdapters, SandboxProviders } from '../runner/plugins.ts'
import { FileActions } from '../runner/publication.ts'
import { startRunner } from '../runner/runner.ts'
import { Secrets } from '../runner/secrets.ts'
import { ToolServer } from '../runner/tools.ts'
import { memoryTranscripts, Transcripts } from '../runner/transcripts.ts'
import { Admission } from '../runs/admission.ts'
import { fakeSandboxProvider } from '../sandbox/fake.ts'
import type { SandboxProvider } from '../sandbox/types.ts'
import { Database } from '../store/database.ts'
import { defaults } from '../store/defaults.ts'
import { migrate, readMigrations } from '../store/migrate.ts'
import { activeDefinition, applyDefinition } from '../store/snapshots.ts'
import { TransactionClock } from '../store/transaction-clock.ts'
import { actionSandbox } from './actions.ts'
import { startCase } from './agent.ts'

const person = { kind: 'user', id: 'test', name: 'test' } as const

type CaseRun = Effect.Success<ReturnType<typeof startCase>>
export type CaseResult = NonNullable<
  Effect.Success<ReturnType<CaseRun['observe']>>
> & { name: string }

const runCase = Effect.fnUntraced(function* (
  project: string,
  definition: Definition,
  example: DefinitionCase,
  results: CaseResult[],
  actions?: SandboxProvider,
) {
  const run = yield* startCase(project, example, actions !== undefined)
  const types = new Set(
    Object.values(definition.agents).map((agent) => agent.harness.type),
  )
  const providers = new Set(
    Object.values(definition.environments).map((env) => env.sandbox),
  )
  const adapters = yield* Effect.forEach(types, (name) =>
    fakeHarnessAdapter({ name, script: run.script }),
  )
  const sandboxes = actions
    ? [actions]
    : yield* Effect.forEach(providers, (name) =>
        fakeSandboxProvider({ name, answer: run.answer }),
      )
  const runner = yield* startRunner(
    'test',
    { PATH: '/bin', LANG: 'C', TERM: 'dumb' },
    1,
  ).pipe(
    Effect.provideService(Secrets, {
      get: (name) => Effect.succeed(`fake-${name}`),
    }),
    Effect.provideService(FileActions, yield* fileActions),
    Effect.provideService(Transcripts, memoryTranscripts()),
    Effect.provideService(RunnerApi, RunnerApi.make(run.form)),
    Effect.provideService(
      HarnessAdapters,
      yield* HarnessAdapters.fromList(adapters),
    ),
    Effect.provideService(
      SandboxProviders,
      yield* SandboxProviders.fromList(sandboxes),
    ),
    Effect.provideService(ToolServer, ToolServer.inProcess),
  )
  // PostgreSQL runs in real time. The final report can commit before its
  // answer arrives, so shutdown can still need the runner's retry clock.
  const wait = (ms: number) =>
    actions ? Effect.sleep(ms) : TestClock.withLive(Effect.sleep(ms))
  const tick = actions
    ? wait(5)
    : Effect.andThen(wait(5), TestClock.adjust(100))
  let result = yield* run.observe()
  while (!result) {
    yield* Effect.raceFirst(tick, run.inactivity)
    result = yield* run.observe()
  }
  results.push({ name: example.name, ...result })
  const cleanup = Effect.gen(function* () {
    yield* Effect.raceFirst(runner.stop, Effect.forever(tick))
    // The final report can finish a stalled task while the runner stops.
    const [task] = yield* (yield* Database).query(
      'select state from tasks where id = $1',
      [run.id],
    )
    if (task?.state !== 'finished' && task?.state !== 'cancelled')
      yield* cancelTask({ task: run.id, actor: person, writer: 'person' })
  })
  yield* Effect.raceFirst(
    cleanup,
    wait(defaults.cases.inactivityMs).pipe(
      Effect.andThen(
        Effect.die(new Error(`Case ${example.name} cleanup timed out`)),
      ),
    ),
  )
}, Effect.scoped)

interface Suite {
  files: DefinitionFiles
  cases: readonly DefinitionCase[]
  realActions?: boolean
}

const execute = Effect.fnUntraced(function* (
  { files, cases }: Suite,
  results: CaseResult[],
  actions?: SandboxProvider,
) {
  const applied = yield* applyDefinition(files, person)
  if (!applied.applied)
    return yield* Effect.die(
      new Error('The checked definition could not be applied', {
        cause: applied.problems,
      }),
    )
  const { project } = applied
  const snapshot = yield* activeDefinition(yield* Database, project)
  if (!snapshot)
    return yield* Effect.die(new Error('The applied definition is missing'))
  for (const example of cases.toSorted((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )) {
    yield* runCase(project, snapshot.definition, example, results, actions)
  }
})

async function temporaryFolder() {
  const dir = await mkdtemp(join(tmpdir(), 'nigel-suite-'))
  // On SIGINT and SIGTERM embedded-postgres stops the server and exits Node
  // without waiting for the suite's scope. Never remove a live cluster.
  const onExit = () => {
    if (!existsSync(join(dir, 'pg', 'postmaster.pid')))
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
  process.once('exit', onExit)
  const remove = async () => {
    try {
      await rm(dir, { recursive: true, force: true })
    } finally {
      process.off('exit', onExit)
    }
  }
  return { dir, remove }
}

const isolated = Effect.fnUntraced(function* (
  suite: Suite,
  results: CaseResult[],
) {
  const { dir } = yield* Effect.acquireRelease(
    Effect.promise(temporaryFolder),
    ({ remove }) => Effect.promise(remove),
  )
  const pg = yield* Effect.acquireRelease(
    Effect.promise(() => startPostgres(dir)),
    (pg) => Effect.promise(pg.stop),
  )
  const actions = suite.realActions
    ? yield* actionSandbox(join(dir, 'work'))
    : undefined
  yield* readMigrations.pipe(
    Effect.flatMap(migrate),
    Effect.provide(Database.layer(pg.ownerUrl)),
  )
  const blobs = join(dir, 'blobs')
  yield* Effect.promise(() => mkdir(blobs, { mode: 0o700 }))
  yield* execute(suite, results, actions).pipe(
    Effect.provideService(Blobs, localBlobs(blobs)),
    Effect.provideService(TransactionClock, { time: () => DateTime.now }),
    Effect.provide([
      Database.layer(pg.appUrl),
      // The disposable suite cannot restart. The guard accounts for groups only.
      actions ? Admission.trustedLocal : Admission.layer,
      AskablePeople.layer([person.name]),
      actions ? Layer.empty : TestClock.layer(),
    ]),
    Effect.provideService(Logger.LogToStderr, true),
  )
}, Effect.scoped)

/** Run a checked suite. A case mismatch does not compromise isolation. */
export const runSuite = Effect.fn('runSuite')(function* (
  suite: Suite,
  interrupted: Effect.Effect<'interrupted'> = Effect.never,
) {
  const results: CaseResult[] = []
  const exit = yield* Effect.exit(
    Effect.raceFirst(isolated(suite, results), interrupted),
  )
  if (Exit.isFailure(exit)) {
    if (Cause.hasInterrupts(exit.cause)) return yield* Effect.interrupt
    return {
      complete: false,
      cases: results,
      error: Cause.pretty(exit.cause),
    } as const
  }
  if (exit.value === 'interrupted')
    return {
      complete: false,
      cases: results,
      error: exit.value,
      interrupted: true,
    } as const
  return { complete: true, cases: results } as const
})
