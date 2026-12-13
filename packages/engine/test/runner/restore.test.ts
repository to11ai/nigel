import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Stream } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import { engine } from '../../src/engine/enter.ts'
import { cancelTask } from '../../src/engine/move.ts'
import { inProcess } from '../../src/runner/api.ts'
import { SandboxError } from '../../src/sandbox/types.ts'
import { Database } from '../../src/store/database.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import { withTask } from '../../src/store/with-task.ts'
import { memoryBlobs } from '../helpers/blobs.ts'
import {
  applyProcess,
  eventsOf,
  newTask,
  queuedRun,
} from '../helpers/engine.ts'
import { runWithFakes, untilTask } from '../helpers/execution.ts'
import { claimed, passing, report } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'

const path = 'clips/audio.bin'
const bytes = Uint8Array.of(0, 255, 128, 13, 10)
const recording = `process:
  start: record
  stages:
    record:
      run: record
      environment: docker-node
      artifacts: [{ file: ${path} }, { file: copy }]
    check:
      needs: record
      run: check
      timeout: 10s
      environment: docker-node
    review:
      needs: check
      agent: planner
      prompt: Review the recording.
`
const retained = Effect.gen(function* () {
  const { project } = yield* applyProcess(recording)
  const { id } = yield* createTask(newTask(project))
  const blobs = memoryBlobs()
  const digest = yield* blobs.put(id, Stream.succeed(bytes))
  const file = { path, digest, size: bytes.length }
  yield* report(yield* claimed, {
    state: 'succeeded',
    result: { ok: true, exit_code: 0 },
    files: [file, { ...file, path: 'copy' }],
  })
  return { id, blobs }
})

for (const [first, second] of [
  ['report', 'report/out/log.txt'],
  ['report/out/log.txt', 'report'],
] as const) {
  it.effect(
    `a handoff of ${first} then ${second} needs a decision before copying`,
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { id, blobs } = yield* retained
          const digest = yield* blobs.put(id, Stream.succeed(bytes))
          for (const path of [first, 'report.txt', second]) {
            yield* withTask(id, ({ append }) =>
              append({
                type: 'artifact.added',
                actor: engine,
                trust: 'external',
                payload: { path, size: bytes.length, digest, stage: 'record' },
              }),
            )
          }
          let reads = 0
          const { sandboxes } = yield* runWithFakes([], {
            blobs: {
              ...blobs,
              read: (task, digest) => {
                reads++
                return blobs.read(task, digest)
              },
            },
          })
          const task = yield* untilTask(
            id,
            (t) => reads > 0 || t.state === 'needs_decision',
          )
          assert.strictEqual(reads, 0)
          assert.isEmpty(sandboxes)
          assert.strictEqual(task.reason, 'run_failed:setup_failed')
          const notice = (yield* eventsOf(id)).find(
            (e) => e.type === 'harness.notice',
          )
          assert.deepStrictEqual(notice?.payload, {
            text: 'Cannot restore report/out/log.txt: report is also a selected file.',
          })
        }),
      ),
  )
}

for (const [first, second] of [
  [path, path],
  ['clips', path],
  [path, 'clips'],
] as const) {
  it.effect(`provider aliases ${first} and ${second} stop without retry`, () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, blobs } = yield* retained
        const run = yield* queuedRun(id)
        const { sandboxes } = yield* runWithFakes([], {
          blobs,
          provider: (fake) => ({
            ...fake,
            create: (spec) =>
              Effect.map(fake.create(spec), (box) => ({
                ...box,
                prepareTaskFiles: Effect.map(
                  box.prepareTaskFiles,
                  (folder) => ({
                    ...folder,
                    writeTaskFile: (name, source, size) =>
                      folder.writeTaskFile(
                        name === path ? first : second,
                        source,
                        size,
                      ),
                  }),
                ),
              })),
          }),
        })
        const task = yield* untilTask(
          id,
          (t) =>
            t.state === 'needs_decision' ||
            (t.runs[run]?.attempt === 1 && t.runs[run]?.state === 'queued') ||
            (sandboxes[0]?.commands.length ?? 0) > 2,
        )
        assert.strictEqual(task.reason, 'run_failed:setup_failed')
        assert.lengthOf(sandboxes[0]?.commands ?? [], 2)
      }),
    ),
  )
}

it.effect('start, the action and the next agent see the retained binary', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { project } = yield* applyProcess(recording)
      const { id } = yield* createTask(newTask(project))
      const inputs: Uint8Array[] = []
      const { sandboxes, sessions } = yield* runWithFakes(
        [{ type: 'call', name: 'submit_result', args: { result: {} } }],
        {
          provider: (fake) => ({
            ...fake,
            create: (spec) =>
              Effect.map(fake.create(spec), (box) => ({
                ...box,
                spawn: (command, options) =>
                  Effect.gen(function* () {
                    const folder = options.env.NIGEL_FILES
                    if (command[2] === 'record') {
                      yield* box.writeFile(path, bytes)
                      yield* box.writeFile('copy', bytes)
                    } else if (folder && options.env.NIGEL_STAGE !== 'record') {
                      const name = `${folder}/${path}`
                      inputs.push(yield* box.readFile(name, 10))
                      if (command[2] === 'check')
                        yield* box.writeFile(name, Uint8Array.of(1))
                    }
                    return yield* box.spawn(command, options)
                  }),
              })),
          }),
        },
      )
      yield* untilTask(id, (task) => task.state === 'finished')
      assert.deepStrictEqual(inputs, [bytes, bytes, bytes, bytes, bytes])
      assert.isTrue(sandboxes[0]?.ended)
      assert.isTrue(sandboxes[1]?.ended)
      const folder = sessions[0]?.env.NIGEL_FILES
      assert.deepStrictEqual(
        sandboxes[2]?.files.get(`${folder}/${path}`),
        bytes,
      )
    }),
  ),
)

it.effect(
  'a new attempt restores the original but not a removed replacement',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, blobs } = yield* retained
        const first = yield* runWithFakes([], {
          blobs,
          answer: (command) =>
            command === 'git fetch origin' ? { takes: 30000 } : {},
        })
        yield* untilTask(id, () => first.sandboxes[0]?.commands.length === 3)
        yield* first.stop
        assert.isTrue(first.sandboxes[0]?.ended)
        const digest = yield* blobs.put(id, Stream.succeed(Uint8Array.of(9)))
        const previous = (yield* readThread(yield* Database, id)).findLast(
          (e) => e.type === 'artifact.added',
        )
        assert.isDefined(previous)
        const added = yield* withTask(id, ({ append }) =>
          append({
            type: 'artifact.added',
            actor: engine,
            trust: 'external',
            payload: {
              path: 'copy',
              size: 1,
              digest,
              stage: 'record',
              replaces: previous.cursor,
            },
          }),
        )
        yield* removePayload(id, added.cursor, 'Removed.', alice)
        const next = yield* runWithFakes([{ type: 'hang' }], { blobs })
        yield* untilTask(id, () => next.sessions.length > 0)
        const box = next.sandboxes[0]
        const env = box?.commands.at(-1)?.env
        assert.strictEqual(env?.NIGEL_ATTEMPT, '2')
        assert.deepStrictEqual(
          box?.files.get(`${env?.NIGEL_FILES}/${path}`),
          bytes,
        )
        assert.isFalse(box?.files.has(`${env?.NIGEL_FILES}/copy`))
      }),
    ),
)

for (const [fault, detail] of [
  ['space', /10 bytes.*9/],
  ['missing', /audio.bin.*missing/],
  ['short', /received 1 of 5/],
  ['corrupt', /digest/],
  ['write', /ENOSPC/],
] as const) {
  it.effect(`no start with incomplete inputs: ${fault}`, () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, blobs } = yield* retained
        if (fault === 'write')
          yield* report(yield* claimed, {
            state: 'succeeded',
            result: { ok: true, exit_code: 0 },
          })
        const run = yield* queuedRun(id)
        let reads = 0
        const { sandboxes, sessions } = yield* runWithFakes([], {
          answer: () => ({ stdout: 'Preparing.' }),
          blobs: {
            ...blobs,
            read: (task, digest) => {
              reads++
              if (fault === 'missing') return Effect.undefined
              if (fault === 'short')
                return Effect.succeed(Stream.succeed(bytes.slice(0, 1)))
              if (fault === 'corrupt')
                return Effect.succeed(Stream.succeed(bytes.slice().reverse()))
              return blobs.read(task, digest)
            },
          },
          provider: (fake) => ({
            ...fake,
            create: (spec) =>
              Effect.map(fake.create(spec), (box) => ({
                ...box,
                prepareTaskFiles: Effect.map(
                  box.prepareTaskFiles,
                  (folder) => ({
                    ...folder,
                    availableBytes: fault === 'space' ? 9 : 10,
                    writeTaskFile: (name, source, size) =>
                      fault === 'write' && name === 'copy'
                        ? Effect.fail(
                            new SandboxError({
                              reason: 'not_supported',
                              message: 'ENOSPC',
                              cause: undefined,
                            }),
                          )
                        : folder.writeTaskFile(name, source, size),
                  }),
                ),
              })),
          }),
        })
        yield* untilTask(
          id,
          (task) =>
            task.runs[run]?.attempt === 1 && task.runs[run]?.state === 'queued',
        )
        assert.isTrue(sandboxes[0]?.ended)
        if (fault === 'space') assert.strictEqual(reads, 0)
        assert.lengthOf(sandboxes[0]?.commands ?? [], 2)
        assert.isEmpty(sessions)
        const output = (yield* eventsOf(id)).filter(
          (e) => e.type === 'setup.output' || e.type === 'harness.notice',
        )
        assert.strictEqual(output.at(-1)?.type, 'harness.notice')
        assert.match(JSON.stringify(output.at(-1)?.payload), detail)
      }),
    ),
  )
}

for (const end of ['cancel', 'lease', 'deadline'] as const) {
  it.effect(`a held restore closes on ${end}`, () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, blobs } = yield* retained
        if (end !== 'deadline')
          yield* report(yield* claimed, {
            state: 'succeeded',
            result: { ok: true, exit_code: 0 },
          })
        const run = yield* queuedRun(id)
        const api = yield* inProcess
        const online = yield* Deferred.make<void>()
        let reading = false
        let closed = false
        const { sandboxes, sessions, beats } = yield* runWithFakes([], {
          places: 2,
          blobs: {
            ...blobs,
            read: () =>
              Effect.acquireRelease(
                Effect.sync(() => {
                  reading = true
                  return Stream.never
                }),
                () =>
                  Effect.sync(() => {
                    closed = true
                  }),
              ),
          },
          overrides:
            end === 'lease'
              ? {
                  heartbeat: (input) =>
                    Effect.andThen(
                      Deferred.await(online),
                      api.heartbeat(input),
                    ),
                  claim: (input) =>
                    reading ? Effect.undefined : api.claim(input),
                }
              : {},
        })
        yield* untilTask(id, () => reading)
        if (end === 'cancel') {
          const { project } = yield* applyProcess(`process:
  start: other
  stages:
    other:
      run: other
      environment: docker-node
`)
          const other = yield* createTask(newTask(project))
          yield* untilTask(other.id, (task) => task.state === 'finished')
          yield* untilTask(id, () =>
            beats.some((b) =>
              b.attempts.some((a) => a.run === run && a.activeMs > 0),
            ),
          )
          yield* cancelTask({ task: id, writer: 'person', actor: alice })
        } else if (end === 'lease') {
          yield* passing('65 seconds')
          assert.strictEqual(
            (yield* eventsOf(id)).at(-1)?.type,
            'run.lease_expired',
          )
          yield* Deferred.succeed(online, undefined)
        } else {
          yield* untilTask(id, (task) => task.reason === 'run_failed:timeout')
        }
        yield* untilTask(id, () => sandboxes[0]?.ended === true)
        assert.isTrue(closed)
        assert.lengthOf(sandboxes[0]?.commands ?? [], 2)
        assert.isEmpty(sessions)
      }),
    ),
  )
}
