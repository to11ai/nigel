import { hash } from 'node:crypto'
import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { createTask } from '../../src/engine/create.ts'
import { foldTask } from '../../src/engine/fold.ts'
import { cancelTask } from '../../src/engine/move.ts'
import { redirectTask } from '../../src/engine/redirect.ts'
import { inProcess, losing } from '../../src/runner/api.ts'
import { BlobError } from '../../src/runner/blobs.ts'
import type { AttemptEnd } from '../../src/runs/end.ts'
import type { ToolCall } from '../../src/runs/tool-call.ts'
import {
  SandboxError,
  SandboxFileError,
  type SandboxProvider,
} from '../../src/sandbox/types.ts'
import { Database } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import { memoryBlobs } from '../helpers/blobs.ts'
import {
  applyProcess,
  eventsOf,
  newTask,
  queuedRun,
} from '../helpers/engine.ts'
import {
  awaitAttemptState,
  awaitTask,
  runWithFakes,
} from '../helpers/execution.ts'
import { awaiting } from '../helpers/receipts.ts'
import { runRedirect } from '../helpers/redirect.ts'
import { passing } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'

const plan = `process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Record a plan.
`
const submit = {
  type: 'call',
  name: 'submit_result',
  args: { result: {} },
} as const
const attach = (path: string) =>
  ({ type: 'call', name: 'add_artifact', args: { path } }) as const
const audio = Buffer.from('RIFF\0auth-valuf')
const provider = (fake: SandboxProvider): SandboxProvider => ({
  ...fake,
  create: (spec) =>
    Effect.tap(fake.create(spec), (sandbox) =>
      Effect.orDie(sandbox.writeFile('voice.wav', audio)),
    ),
})

it.effect(
  'a lost tool answer keeps one exact binary attachment, and a link stays a link',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        const blobs = memoryBlobs()
        const run = yield* queuedRun(id)
        const lost = yield* Deferred.make<void>()
        const calls: ToolCall[] = []
        const api = yield* losing(yield* inProcess, [
          { call: 'callTool', when: 'after' },
        ])
        yield* runWithFakes(
          [
            attach('voice.wav'),
            {
              type: 'call',
              name: 'add_artifact',
              args: { url: 'https://example.org/a' },
            },
            submit,
          ],
          {
            provider,
            blobs,
            overrides: {
              callTool: (input) =>
                Effect.gen(function* () {
                  calls.push(structuredClone(input))
                  return yield* Effect.tapError(api.callTool(input), (error) =>
                    error._tag === 'NoAnswerError'
                      ? Deferred.succeed(lost, undefined)
                      : Effect.void,
                  )
                }),
            },
          },
        )
        yield* awaiting(`lost attachment reply ${run}:1`, Deferred.await(lost))
        yield* TestClock.adjust(defaults.noAnswer.firstPauseMs - 1)
        const digest = hash('sha256', audio)
        assert.deepStrictEqual(calls, [
          {
            run,
            attempt: 1,
            id: `${run}:1:call:1`,
            tool: 'add_artifact',
            arguments: { path: 'voice.wav' },
            file: { digest, size: 15 },
          },
        ])
        yield* TestClock.adjust(1)
        yield* awaitAttemptState(id, run, 1, 'finished')
        assert.deepStrictEqual(calls[1], calls[0])
        assert.deepStrictEqual(
          calls.map((call) => call.id),
          [1, 1, 2, 3].map((n) => `${run}:1:call:${n}`),
        )
        const files = (yield* eventsOf(id))
          .filter((e) => e.type === 'artifact.added')
          .map((e) => e.payload)
        assert.lengthOf(files, 2)
        assert.deepStrictEqual(files[1], { url: 'https://example.org/a' })
        const file = files[0]
        assert.include(file, {
          path: 'voice.wav',
          size: 15,
          stage: 'plan',
          digest,
        })
        const bytes = yield* blobs.read(id, digest)
        assert.isDefined(bytes)
        assert.deepStrictEqual(
          Buffer.concat(yield* Stream.runCollect(bytes)),
          audio,
        )
      }),
    ),
)

it.effect(
  'unsafe, incomplete and secret replacements leave the first version alone',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(plan)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const blobs = memoryBlobs()
        const reads: string[] = []
        const voice = attach('voice.wav')
        yield* runWithFakes(
          [voice, attach('../voice.wav'), voice, voice, submit],
          {
            blobs,
            provider: (fake) => ({
              ...fake,
              create: (spec) =>
                Effect.map(provider(fake).create(spec), (sandbox) => ({
                  ...sandbox,
                  readTaskFile: (path, max, before) => {
                    reads.push(path)
                    if (reads.length === 1)
                      return sandbox.readTaskFile(path, max, before)
                    if (reads.length === 2)
                      return Stream.concat(
                        Stream.succeed(Buffer.from('short')),
                        Stream.fail(
                          new SandboxFileError({
                            reason: 'short_read',
                            message: 'short',
                            cause: undefined,
                          }),
                        ),
                      )
                    return Stream.make(
                      Buffer.from('auth-'),
                      Buffer.from('value'),
                    )
                  },
                })),
            }),
          },
        )
        yield* awaitAttemptState(id, run, 1, 'finished')
        assert.deepStrictEqual(reads, ['voice.wav', 'voice.wav', 'voice.wav'])
        assert.lengthOf(
          (yield* eventsOf(id)).filter((e) => e.type === 'artifact.added'),
          1,
        )
        assert.isDefined(yield* blobs.read(id, hash('sha256', audio)))
      }),
    ),
)

it.effect(
  'a failed redirect publishes declared files only from the next attempt',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(
          `${plan}      artifacts: [{file: voice.wav}]\n`,
        )
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const reads: string[] = []
        let starts = 0
        const { beat, reclaim } = yield* runRedirect(
          run,
          () => (++starts === 1 ? [submit, { type: 'hang' }] : [submit]),
          {
            harness: { interrupt: false },
            provider: (fake) => ({
              ...fake,
              create: (spec) =>
                Effect.map(provider(fake).create(spec), (sandbox) => ({
                  ...sandbox,
                  readTaskFile: (path, max, before) => {
                    reads.push(spec.id)
                    return sandbox.readTaskFile(path, max, before)
                  },
                })),
            }),
          },
        )
        yield* awaitTask(
          id,
          (t) => t.runs[run]?.attempt === 1 && !!t.runs[run]?.result,
        )
        yield* redirectTask({
          run,
          task: id,
          actor: alice,
          writer: 'person',
          text: 'Record it again.',
        })
        yield* beat
        yield* reclaim(id)
        const done = yield* awaitTask(
          id,
          (t) =>
            t.runs[run]?.attempt === 2 &&
            (t.state === 'finished' || t.state === 'needs_decision'),
        )
        assert.deepStrictEqual(reads, [`${run}-2`])
        assert.strictEqual(done.state, 'finished')
        assert.strictEqual(done.runs[run]?.giveBacks, 1)
        const events = yield* eventsOf(id)
        assert.lengthOf(
          events.filter((e) => e.type === 'artifact.added'),
          1,
        )
        assert.isTrue(
          events.some(
            (e) =>
              e.type === 'harness.notice' &&
              JSON.stringify(e.payload).includes('cannot be interrupted'),
          ),
        )
      }),
    ),
)

it.effect('publication after a forced close still spends active time', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { project } = yield* applyProcess(
        `${plan}      artifacts: [{file: voice.wav}]\n`,
      )
      const { id } = yield* createTask(newTask(project))
      const api = yield* inProcess
      const submitted = yield* Deferred.make<void>()
      const publishing = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const reported = yield* Deferred.make<number>()
      const forcedClose = 600_000 + 15_000
      const transfer = 3000
      const blobs = memoryBlobs()
      const { sessions, beats } = yield* runWithFakes(
        [submit, { type: 'stuck' }],
        {
          provider,
          overrides: {
            callTool: (input) =>
              Effect.tap(api.callTool(input), () =>
                Deferred.succeed(submitted, undefined),
              ),
            end: (report) =>
              Effect.tap(api.end(report), () =>
                Deferred.succeed(reported, report.activeMs),
              ),
          },
          blobs: {
            ...blobs,
            put: (task, source, promoted) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(publishing, undefined)
                yield* Deferred.await(release)
                return yield* blobs.put(task, source, promoted)
              }),
          },
        },
      )
      yield* Deferred.await(submitted)
      yield* TestClock.adjust(forcedClose - 1)
      assert.isFalse(yield* Deferred.isDone(publishing))
      yield* TestClock.adjust(1)
      yield* Deferred.await(publishing)
      assert.deepInclude(sessions[0], { ended: true, interrupts: 1 })
      yield* beats.at(-1)?.settled ?? Effect.void
      const before = beats.length
      yield* TestClock.adjust(transfer)
      yield* Deferred.succeed(release, undefined)
      assert.strictEqual(
        yield* Deferred.await(reported),
        forcedClose + transfer,
      )
      assert.isTrue(
        beats
          .slice(before)
          .some((b) => b.attempts.some((a) => a.activeMs > forcedClose)),
      )
      const task = yield* foldTask(yield* Database, id)
      assert.strictEqual(task.state, 'finished')
      assert.strictEqual(task.activeMs, 618_000)
      assert.isDefined(yield* blobs.read(id, hash('sha256', audio)))
    }),
  ),
)

it.effect(
  'declared files replace the tool attachment together once after a lost end answer',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(
          `${plan}      artifacts: [{file: voice.wav}, {file: copy.wav}]\n`,
        )
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const lost = yield* Deferred.make<void>()
        const reports: AttemptEnd[] = []
        const api = yield* losing(yield* inProcess, [
          { call: 'end', when: 'after' },
        ])
        const blobs = memoryBlobs()
        let promotions = 0
        const { stop } = yield* runWithFakes([attach('voice.wav'), submit], {
          overrides: {
            end: (input) =>
              Effect.gen(function* () {
                reports.push(structuredClone(input))
                return yield* Effect.tapError(api.end(input), (error) =>
                  error._tag === 'NoAnswerError'
                    ? Deferred.succeed(lost, undefined)
                    : Effect.void,
                )
              }),
          },
          blobs: {
            ...blobs,
            put: (task, source, promoted) =>
              blobs.put(task, source, (digest) => {
                promotions++
                promoted?.(digest)
              }),
          },
          provider: (fake) => ({
            ...fake,
            create: (spec) =>
              Effect.tap(provider(fake).create(spec), (sandbox) =>
                Effect.orDie(sandbox.writeFile('copy.wav', audio)),
              ),
          }),
        })
        yield* awaiting(`lost end reply ${run}:1`, Deferred.await(lost))
        yield* TestClock.adjust(defaults.noAnswer.firstPauseMs - 1)
        assert.lengthOf(reports, 1)
        const digest = hash('sha256', audio)
        const first = reports[0]
        assert.deepInclude(first, { run, attempt: 1 })
        assert(first?.outcome.state === 'succeeded')
        assert.sameDeepMembers(first.outcome.files?.slice() ?? [], [
          { path: 'voice.wav', digest, size: 15 },
          { path: 'copy.wav', digest, size: 15 },
        ])
        yield* TestClock.adjust(1)
        yield* stop
        assert.lengthOf(reports, 2)
        assert.deepStrictEqual(reports[1], first)
        assert.strictEqual(
          (yield* foldTask(yield* Database, id)).state,
          'finished',
        )
        const files = (yield* eventsOf(id)).filter(
          (e) => e.type === 'artifact.added',
        )
        assert.lengthOf(files, 3)
        assert.property(files[1]?.payload, 'replaces')
        assert.include(files[2]?.payload, {
          path: 'copy.wav',
          digest,
        })
        assert.strictEqual(promotions, 1)
      }),
    ),
)

it.effect(
  'a split secret and missing file refuse the entire declaration and discard the clean sibling',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(
          `${plan}      artifacts: [{file: voice.wav}, {file: bad}, {file: gone}]\n`,
        )
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const blobs = memoryBlobs()
        const bad = Buffer.concat([
          Buffer.alloc(defaults.fileChunkBytes - 4, 255),
          Buffer.from('auth-value'),
        ])
        const { stop } = yield* runWithFakes([submit], {
          blobs,
          provider: (fake) => ({
            ...fake,
            create: (spec) =>
              Effect.tap(provider(fake).create(spec), (sandbox) =>
                Effect.orDie(sandbox.writeFile('bad', bad)),
              ),
          }),
        })
        yield* awaitAttemptState(id, run, 1, 'needs_decision')
        yield* stop
        const events = yield* eventsOf(id)
        assert.notInclude(JSON.stringify(events), 'auth-value')
        assert.isFalse(events.some((e) => e.type === 'artifact.added'))
        assert.deepInclude(
          events.find((e) => e.type === 'task.needs_decision')?.payload,
          {
            files: [
              { fault: 'secret', paths: ['bad'] },
              { fault: 'missing', paths: ['gone'] },
            ],
          },
        )
        for (const data of [audio, bad])
          assert.isUndefined(yield* blobs.read(id, hash('sha256', data)))
      }),
    ),
)

const action = `process:
  start: record
  stages:
    record:
      run: record
      environment: docker-node
      timeout: 10s
      artifacts: [{file: voice.wav}]
`

for (const code of [0, 1])
  it.effect(
    `broken result JSON gives one notice before declared files after exit ${code}`,
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(action)
          const { id } = yield* createTask(newTask(project))
          const run = yield* queuedRun(id)
          yield* runWithFakes([], {
            provider,
            answer: (command) =>
              command === 'record'
                ? { end: { kind: 'exited', code }, file: Buffer.from('{') }
                : {},
          })
          const task = yield* awaitTask(
            id,
            (t) => t.runs[run]?.attempt === 1 && t.runs[run]?.over === true,
          )
          const events = yield* eventsOf(id)
          assert.deepStrictEqual(
            events
              .filter((e) => e.type === 'harness.notice')
              .map((e) => e.payload),
            [{ text: 'The result file is not JSON.' }],
          )
          if (code === 0)
            assert.strictEqual(task.runs[run]?.reason, 'result_invalid')
          else
            assert.deepStrictEqual(task.runs[run]?.result, {
              ok: false,
              exit_code: 1,
            })
          assert.lengthOf(
            events.filter((e) => e.type === 'artifact.added'),
            code === 0 ? 0 : 1,
          )
        }),
      ),
  )

for (const code of [0, 1])
  it.effect(
    `shutdown during publication keeps exit ${code} instead of queuing the command again`,
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(action)
          const { id } = yield* createTask(newTask(project))
          const started = yield* Deferred.make<void>()
          const run = yield* queuedRun(id)
          const { stop } = yield* runWithFakes([], {
            provider,
            answer: (command) =>
              command === 'record' && code === 1
                ? { end: { kind: 'exited', code }, file: Buffer.from('{') }
                : {},
            blobs: {
              ...memoryBlobs(),
              checkSpace: () =>
                Effect.andThen(
                  Deferred.succeed(started, undefined),
                  Effect.never,
                ),
            },
          })
          yield* awaiting(`space check ${run}:1`, Deferred.await(started))
          yield* stop
          const task = yield* foldTask(yield* Database, id)
          assert.deepInclude(task.runs[run], { attempt: 1, over: true })
          assert.deepStrictEqual(task.runs[run]?.result, {
            ok: code === 0,
            exit_code: code,
          })
          const events = yield* eventsOf(id)
          assert.deepStrictEqual(
            events
              .filter((e) => e.type === 'harness.notice')
              .map((e) => e.payload),
            code === 1 ? [{ text: 'The result file is not JSON.' }] : [],
          )
          assert.isFalse(
            events.some(
              (e) => e.type === 'run.released' || e.type === 'artifact.added',
            ),
          )
          assert.deepStrictEqual(events.at(-1), {
            type: 'task.needs_decision',
            payload: {
              stage: 'record',
              reason: 'file_fault',
              files: [{ fault: 'unreported', paths: ['voice.wav'] }],
            },
          })
        }),
      ),
  )

function heldPublication() {
  const started = Deferred.makeUnsafe<void>()
  const interrupted = Deferred.makeUnsafe<void>()
  return {
    started,
    interrupted,
    hold: Effect.onInterrupt(
      Effect.andThen(Deferred.succeed(started, undefined), Effect.never),
      () => Deferred.succeed(interrupted, undefined),
    ),
  }
}

for (const end of ['cancel', 'deadline'] as const)
  it.effect(
    `heartbeats and a second task pass a held publication until ${end}`,
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(action)
          const { id } = yield* createTask(newTask(project))
          const run = yield* queuedRun(id)
          const blobs = memoryBlobs()
          const { started, interrupted, hold } = heldPublication()
          const { beats, stop, sandboxes } = yield* runWithFakes([], {
            provider,
            places: 2,
            blobs: {
              ...blobs,
              put: (task, bytes, promoted) =>
                blobs.put(
                  task,
                  task === id ? Stream.tap(bytes, () => hold) : bytes,
                  promoted,
                ),
            },
          })
          yield* awaiting(`upload ${run}:1`, Deferred.await(started))
          const { id: other } = yield* createTask(newTask(project))
          const otherRun = yield* queuedRun(other)
          yield* TestClock.adjust(defaults.runner.claimMs)
          yield* awaitAttemptState(other, otherRun, 1, 'finished')
          yield* beats.at(-1)?.settled ?? Effect.void
          assert.isTrue(
            beats.some((b) =>
              b.attempts.some(
                (a) => a.run === run && a.attempt === 1 && a.activeMs >= 1000,
              ),
            ),
          )
          assert.isFalse(yield* Deferred.isDone(interrupted))
          if (end === 'cancel') {
            yield* cancelTask({ task: id, writer: 'person', actor: alice })
            yield* TestClock.adjust(defaults.runner.heartbeatMs)
          } else {
            yield* TestClock.adjust(9999 - defaults.runner.claimMs)
            assert.isFalse(yield* Deferred.isDone(interrupted))
            yield* TestClock.adjust(1)
          }
          yield* awaiting(
            `upload interrupted ${run}:1`,
            Deferred.await(interrupted),
          )
          const task = yield* awaitTask(
            id,
            (t) => t.runs[run]?.attempt === 1 && t.runs[run]?.over === true,
          )
          if (end === 'deadline')
            assert.strictEqual(task.runs[run]?.reason, 'timeout')
          yield* stop
          assert.deepInclude(sandboxes[0], { id: `${run}-1`, ended: true })
          assert.isFalse(
            (yield* eventsOf(id)).some((e) => e.type === 'artifact.added'),
          )
          assert.isDefined(yield* blobs.read(other, hash('sha256', audio)))
        }),
      ),
  )

it.effect(
  'a late heartbeat interrupts publication after the lease expires',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(action.replace('10s', '5m'))
        const { id } = yield* createTask(newTask(project))
        const api = yield* inProcess
        const online = yield* Deferred.make<void>()
        const run = yield* queuedRun(id)
        const { started, interrupted, hold } = heldPublication()
        const { stop } = yield* runWithFakes([], {
          provider,
          places: 1,
          overrides: {
            claim: (input) =>
              Deferred.isDoneUnsafe(started)
                ? Effect.undefined
                : api.claim(input),
            heartbeat: (input) =>
              Effect.andThen(Deferred.await(online), api.heartbeat(input)),
          },
          blobs: {
            ...memoryBlobs(),
            checkSpace: () => hold,
          },
        })
        yield* awaiting(`space check ${run}:1`, Deferred.await(started))
        yield* passing('65 seconds')
        const expired = yield* eventsOf(id)
        assert.isTrue(
          expired.some((event) => event.type === 'run.lease_expired'),
        )
        assert.strictEqual(expired.at(-1)?.type, 'task.needs_decision')
        assert.isFalse(yield* Deferred.isDone(interrupted))
        yield* Deferred.succeed(online, undefined)
        yield* awaiting(
          `space check interrupted ${run}:1`,
          Deferred.await(interrupted),
        )
        yield* stop
        assert.deepStrictEqual(yield* eventsOf(id), expired)
      }),
    ),
)

it.effect(
  'the attempt fence refuses a complete file after cancellation before the report',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(action)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const blobs = memoryBlobs()
        const api = yield* inProcess
        const cancel = cancelTask({ task: id, writer: 'person', actor: alice })
        const context = yield* Effect.context<Effect.Services<typeof cancel>>()
        let staged = false
        const { stop } = yield* runWithFakes([], {
          provider,
          blobs,
          overrides: {
            end: (input) =>
              Effect.gen(function* () {
                staged =
                  input.outcome.state === 'succeeded' &&
                  input.outcome.files?.length === 1
                yield* Effect.orDie(cancel)
                return yield* api.end(input)
              }).pipe(Effect.provideContext(context)),
          },
        })
        yield* awaitAttemptState(id, run, 1, 'cancelled')
        yield* stop
        assert.isTrue(staged)
        assert.isFalse(
          (yield* eventsOf(id)).some((e) => e.type === 'artifact.added'),
        )
        assert.isUndefined(yield* blobs.read(id, hash('sha256', audio)))
      }),
    ),
)

it.effect(
  'a sandbox failure leaves a declared file unreported rather than missing',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(action)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        yield* runWithFakes([], {
          provider: (fake) => ({
            ...fake,
            create: (spec) =>
              Effect.map(provider(fake).create(spec), (sandbox) => ({
                ...sandbox,
                readTaskFile: () =>
                  Stream.fail(
                    new SandboxError({
                      reason: 'ended',
                      message: 'private detail',
                      cause: undefined,
                    }),
                  ),
              })),
          }),
        })
        yield* awaitAttemptState(id, run, 1, 'needs_decision')
        const events = yield* eventsOf(id)
        assert.deepInclude(events.at(-1)?.payload, {
          files: [{ fault: 'unreported', paths: ['voice.wav'] }],
        })
        assert.include(
          JSON.stringify(events),
          'Sandbox failed while publishing declared files.',
        )
        assert.notInclude(JSON.stringify(events), 'private detail')
      }),
    ),
)

it.effect(
  'a failed space check refuses publication without revealing storage details',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(action)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const sizes: number[] = []
        const blobs = memoryBlobs()
        yield* runWithFakes([], {
          provider,
          blobs: {
            ...blobs,
            checkSpace: (size) => {
              sizes.push(size)
              return Effect.fail(
                new BlobError({
                  message: 'private directory',
                  cause: undefined,
                  code: 'ENOSPC',
                }),
              )
            },
          },
        })
        yield* awaitAttemptState(id, run, 1, 'needs_decision')
        assert.deepStrictEqual(sizes, [15])
        const events = yield* eventsOf(id)
        assert.notInclude(JSON.stringify(events), 'private directory')
        assert.isFalse(events.some((e) => e.type === 'artifact.added'))
        assert.isUndefined(yield* blobs.read(id, hash('sha256', audio)))
      }),
    ),
)
