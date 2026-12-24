import { Clock, Deferred, Effect, Latch } from 'effect'
import { TestClock } from 'effect/testing'
import { fileActions } from '../../src/engine/background.ts'
import { type FoldedTask, foldTask } from '../../src/engine/fold.ts'
import { fakeHarnessAdapter, type Step } from '../../src/harness/fake.ts'
import type { HarnessAdapter } from '../../src/harness/types.ts'
import { inProcess, RunnerApi, type RunnerForm } from '../../src/runner/api.ts'
import { type BlobStore, Blobs } from '../../src/runner/blobs.ts'
import { HarnessAdapters, SandboxProviders } from '../../src/runner/plugins.ts'
import { FileActions } from '../../src/runner/publication.ts'
import { startRunner } from '../../src/runner/runner.ts'
import { Secrets } from '../../src/runner/secrets.ts'
import { ToolServer } from '../../src/runner/tools.ts'
import { memoryTranscripts, Transcripts } from '../../src/runner/transcripts.ts'
import type { Batch } from '../../src/runs/append.ts'
import type { Heartbeat, SteeringMessage } from '../../src/runs/heartbeat.ts'
import {
  type Command,
  type CommandAnswer,
  fakeSandboxProvider,
} from '../../src/sandbox/fake.ts'
import type { SandboxProvider } from '../../src/sandbox/types.ts'
import { Database } from '../../src/store/database.ts'
import { memoryBlobs } from './blobs.ts'
import { withProcess } from './engine.ts'
import { applyFiles, fixtureFiles } from './snapshots.ts'

export const applyTimedProcess = Effect.fnUntraced(function* (
  budget: string,
  process: string,
) {
  const files = yield* fixtureFiles
  files['agents/planner.md'] = (files['agents/planner.md'] ?? '').replace(
    '45m',
    budget,
  )
  return yield* applyFiles(withProcess(files, process))
})

export const runWithFakes = Effect.fnUntraced(function* (
  steps:
    | ReadonlyArray<Step>
    | Parameters<typeof fakeHarnessAdapter>[0]['script'],
  {
    warmPeriod,
    skillsFolder,
    backgroundList = true,
    injectMidTurn,
    secondSend,
    ackDelay,
    places,
    answer,
    overrides,
    cleanup,
    transcripts = memoryTranscripts(),
    connected,
    secrets = [
      ['GITHUB_TOKEN', 'setup-value'],
      ['ANTHROPIC_API_KEY', 'auth-value'],
    ],
    ...options
  }: {
    warmPeriod?: number | undefined
    skillsFolder?: string
    backgroundList?: boolean
    injectMidTurn?: boolean
    secondSend?: Effect.Effect<'not_delivered'>
    ackDelay?: number
    harness?: Partial<Parameters<typeof fakeHarnessAdapter>[0]>
    adapter?: ((fake: HarnessAdapter) => HarnessAdapter) | null
    provider?: (fake: SandboxProvider) => SandboxProvider
    path?: string | undefined
    sandboxCleanup?: Effect.Effect<void>
    connected?: Effect.Effect<void>
    server?: ToolServer['Service']
    replyAfter?: Effect.Effect<void>
    places?: number
    overrides?: Partial<RunnerForm>
    blobs?: BlobStore
    transcripts?: Transcripts['Service']
    cleanup?: Effect.Effect<void>
    answer?: (command: string, request: Command) => CommandAnswer
    secrets?: ReadonlyArray<readonly [string, string]> | Secrets['Service']
  } = {},
) {
  const { skillsFolder: _folder, ...adapter } = yield* fakeHarnessAdapter({
    name: 'claude-code',
    ...(cleanup && { cleanup }),
    versions: ['1.2.3'],
    injectMidTurn: injectMidTurn ?? false,
    script: typeof steps === 'function' ? steps : () => steps,
    ...options.harness,
  })
  const provider = yield* fakeSandboxProvider({
    name: 'docker',
    ...(warmPeriod !== undefined && { warmPeriod }),
    ...(options.sandboxCleanup && { cleanup: options.sandboxCleanup }),
    answer: (request) => answer?.(request.command[2] ?? '', request) ?? {},
  })
  const { form, claims } = trackClaims({ ...(yield* inProcess), ...overrides })
  const batches: (Batch & { at: number; sent: number })[] = []
  const beats: (Heartbeat & {
    at: number
    steering: SteeringMessage[]
    settled: Effect.Effect<void>
  })[] = []
  const runner = yield* startRunner(
    'runner-1',
    { PATH: options.path ?? '/bin', LANG: 'C', TERM: 'dumb' },
    places,
  ).pipe(
    Effect.provideService(
      Secrets,
      'get' in secrets ? secrets : Secrets.fromList(secrets),
    ),
    Effect.provideService(Blobs, options.blobs ?? memoryBlobs()),
    Effect.provideService(FileActions, yield* fileActions),
    Effect.provideService(Transcripts, transcripts),
    Effect.provideService(
      RunnerApi,
      RunnerApi.make({
        ...form,
        callTool: (input) =>
          Effect.andThen(
            options.replyAfter ?? Effect.void,
            form.callTool(input),
          ),
        append: (batch) =>
          Effect.gen(function* () {
            const at = yield* Clock.currentTimeMillis
            const result = yield* form.append(batch)
            batches.push({ ...batch, at, sent: yield* Clock.currentTimeMillis })
            return result
          }),
        heartbeat: (beat) =>
          Effect.gen(function* () {
            const at = yield* Clock.currentTimeMillis
            const steering: SteeringMessage[] = []
            const done = Deferred.makeUnsafe<void>()
            const settled = Deferred.await(done)
            beats.push({ ...beat, at, steering, settled })
            // Why: a waiter can read steering as soon as the heartbeat settles.
            return yield* form.heartbeat(beat).pipe(
              Effect.map((replies) => {
                for (const reply of replies)
                  if (reply.alive) steering.push(...reply.steering)
                return replies
              }),
              Effect.ensuring(Deferred.succeed(done, undefined)),
            )
          }),
      }),
    ),
    Effect.provideService(
      HarnessAdapters,
      yield* HarnessAdapters.fromList(
        options.adapter === null
          ? []
          : [
              options.adapter?.(adapter) ?? {
                ...adapter,
                capabilities: { ...adapter.capabilities, backgroundList },
                ...(skillsFolder !== undefined && { skillsFolder }),
                start: (spec) =>
                  Effect.map(adapter.start(spec), (session) => {
                    let sends = 0
                    return {
                      ...session,
                      send: (text, key) => {
                        if (++sends !== 2) return session.send(text, key)
                        if (secondSend) return secondSend
                        return Effect.tap(session.send(text, key), () =>
                          ackDelay ? Effect.sleep(ackDelay) : Effect.void,
                        )
                      },
                    }
                  }),
              },
            ],
      ),
    ),
    Effect.provideService(
      SandboxProviders,
      yield* SandboxProviders.fromList([
        options.provider?.(provider) ?? provider,
      ]),
    ),
    Effect.provideService(
      ToolServer,
      connected
        ? {
            open: (call) =>
              Effect.map(ToolServer.inProcess.open(call), (handle) => ({
                ...handle,
                connected,
              })),
          }
        : (options.server ?? ToolServer.inProcess),
    ),
  )
  return {
    ...runner,
    ...claims,
    sessions: adapter.record,
    sandboxes: provider.record,
    batches,
    beats,
  }
})

export const untilTask = Effect.fnUntraced(function* (
  task: string,
  reached: (state: FoldedTask) => boolean,
  clock: 'advance' | 'hold' | Effect.Effect<void> = 'advance',
) {
  const db = yield* Database
  for (let step = 0; step < 200; step++) {
    const state = yield* foldTask(db, task)
    if (reached(state)) return state
    // The database works in real time while the test clock stands still.
    yield* TestClock.withLive(Effect.sleep(5))
    if (clock === 'advance') yield* TestClock.adjust(100)
    else if (clock !== 'hold') yield* clock
  }
  return yield* Effect.die(
    new Error(`Task ${task} did not reach the expected state`),
  )
})

/** Waits for committed state. Include the run and attempt in run predicates. */
export const awaitTask = Effect.fnUntraced(function* (
  task: string,
  reached: (state: FoldedTask) => boolean,
) {
  const db = yield* Database
  if (!db.listen) return yield* Effect.die(new Error('No task listener'))
  const changed = yield* Latch.make()
  const listen = db.listen(
    (id) => {
      if (id === task) changed.openUnsafe()
    },
    () => changed.openUnsafe(),
  )
  return yield* Effect.raceFirst(
    Effect.andThen(listen, Effect.die(new Error(`Lost listener for ${task}`))),
    Effect.gen(function* () {
      while (true) {
        // Why close before reading: a commit during the fold needs another read.
        yield* changed.await
        yield* changed.close
        const state = yield* foldTask(db, task)
        if (reached(state)) return state
      }
    }),
  )
})

function trackClaims(api: RunnerForm) {
  // Why: the runner schedules its next claim only after the previous reply,
  // even when that claim found no work before the run was queued.
  const settled = Latch.makeUnsafe(true)
  const claim: RunnerForm['claim'] = (input) =>
    Effect.andThen(settled.close, api.claim(input)).pipe(
      Effect.ensuring(settled.open),
    )
  const tickClaim = Effect.andThen(settled.await, TestClock.adjust('1 second'))
  const claimStage = Effect.fnUntraced(function* (
    task: string,
    stage: string,
    entry = 1,
  ) {
    const run = (t: FoldedTask) =>
      Object.values(t.runs).find((r) => r.stage === stage && r.entry === entry)
    const ready = yield* awaitTask(task, (t) => {
      const r = run(t)
      return r?.state === 'queued' ? r.attempt === null : r?.attempt === 1
    })
    if (run(ready)?.attempt === null) yield* tickClaim
  })
  const advanceToRetry = Effect.fnUntraced(function* (
    task: string,
    run: string,
  ) {
    const db = yield* Database
    yield* TestClock.adjust(9999)
    const before = (yield* foldTask(db, task)).runs[run]
    const due = new Date((yield* Clock.currentTimeMillis) + 1).toISOString()
    if (
      before?.attempt !== 1 ||
      before.state !== 'queued' ||
      before.nextTry !== due
    )
      return yield* Effect.die(
        new Error(`Expected ${run}:1 to retry at ${due}`),
      )
    yield* TestClock.adjust(1)
    // Why: an empty claim from before the deadline can finish exactly at it.
    // In that case the runner cannot claim attempt 2 until its next tick.
    yield* settled.await
    if ((yield* foldTask(db, task)).runs[run]?.attempt === 1) yield* tickClaim
  })
  return {
    form: { ...api, claim },
    claims: { tickClaim, claimStage, advanceToRetry },
  }
}
