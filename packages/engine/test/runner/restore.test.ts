import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { createTask } from '../../src/engine/create.ts'
import { engine } from '../../src/engine/enter.ts'
import { cancelTask, moveTask } from '../../src/engine/move.ts'
import type { HarnessAdapter } from '../../src/harness/types.ts'
import { inProcess } from '../../src/runner/api.ts'
import { type Claim, claimRun } from '../../src/runs/claim.ts'
import { SandboxError } from '../../src/sandbox/types.ts'
import { readContent } from '../../src/store/content.ts'
import { Database } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import { withTask } from '../../src/store/with-task.ts'
import { memoryBlobs } from '../helpers/blobs.ts'
import {
  applyProcess,
  approve,
  eventsOf,
  newTask,
  queuedRun,
  reject,
} from '../helpers/engine.ts'
import {
  advanceToSuccessor,
  awaitAttemptState,
  awaitTask,
  runWithFakes,
} from '../helpers/execution.ts'
import { awaiting } from '../helpers/receipts.ts'
import {
  call,
  claim,
  claimed,
  passing,
  report,
  runner,
} from '../helpers/runner.ts'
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
const retain = (process: string) =>
  Effect.gen(function* () {
    const { project } = yield* applyProcess(process)
    const { id } = yield* createTask(newTask(project))
    const blobs = memoryBlobs()
    const digest = yield* blobs.put(id, Stream.succeed(bytes))
    const file = { path, digest, size: bytes.length }
    yield* report(yield* claimed, {
      state: 'succeeded',
      result: { ok: true, exit_code: 0 },
      files: [file, { ...file, path: 'copy' }],
    })
    return { id, blobs, file }
  })
const retained = retain(recording)

function reviewPrompt() {
  const accepted = Deferred.makeUnsafe<string>()
  return {
    adapter: (fake: HarnessAdapter): HarnessAdapter => ({
      ...fake,
      start: (spec) =>
        Effect.map(fake.start(spec), (session) => ({
          ...session,
          send: (text, key) =>
            Effect.tap(session.send(text, key), (answer) =>
              answer === 'next_turn'
                ? Deferred.succeed(accepted, key)
                : Effect.void,
            ),
        })),
    }),
    check: (run: string, attempt: number) =>
      Effect.map(
        awaiting(`review prompt ${run}:${attempt}`, Deferred.await(accepted)),
        (key) => assert.strictEqual(key, `${run}:${attempt}:message:1`),
      ),
  }
}

const gated = (selectors: string, subject = '**') =>
  retain(
    recording
      .replace(
        '    check:\n      needs: record',
        `    sign:
      needs: record
      approval: { who: owner, files: ['${subject}'] }
    check:
      needs: sign
      artifacts: [{ file: ${path} }]`,
      )
      .replace('agent: planner', `agent: planner\n      files: [${selectors}]`),
  )

const replaceApproved = Effect.fnUntraced(function* (
  selectors: string,
  subject?: string,
) {
  const { id, blobs } = yield* gated(selectors, subject)
  yield* approve(id, 'sign')
  const check = yield* claimed
  const digest = yield* blobs.put(id, Stream.succeed(Uint8Array.of(42)))
  yield* report(check, {
    state: 'succeeded',
    result: { ok: true, exit_code: 0 },
    files: [{ path, digest, size: 1 }],
  })
  return { id, blobs, check }
})

it.effect(
  'approved_by restores each approved version once on a fresh attempt after replacement',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { blobs, check } = yield* replaceApproved(
          '{ approved_by: sign }, copy, { approved_by: sign }',
        )
        const first = yield* claimed
        assert.deepStrictEqual(first.spec.catalogue, check.spec.catalogue)
        assert.deepStrictEqual(first.spec.files, check.spec.files)
        const reply = yield* call(first, 'get_task', {})
        if (!('task' in reply)) return assert.fail('expected the task')
        assert.deepStrictEqual(
          reply.task.thread.files,
          [path, 'copy'].map((path) => ({
            path,
            stage: 'record',
            size: 5,
            trust: 'external',
            available: true,
          })),
        )
        yield* passing('1 minute')
        const prompt = reviewPrompt()
        const { sandboxes, sessions } = yield* runWithFakes(
          [{ type: 'hang' }],
          { blobs, adapter: prompt.adapter },
        )
        yield* prompt.check(first.run, 2)
        const folder = sessions[0]?.env.NIGEL_FILES
        for (const name of [path, 'copy'])
          assert.deepStrictEqual(
            sandboxes[0]?.files.get(`${folder}/${name}`),
            bytes,
          )
      }),
    ),
)

const approvedSelector = '{ approved_by: sign }'
const visible = { reads: ['record', 'check', 'sign'] }
for (const selectors of [
  `${path}, { approved_by: sign }`,
  `{ approved_by: sign }, 'clips/**'`,
]) {
  it.effect(`refuses conflicting versions before claiming ${selectors}`, () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id } = yield* replaceApproved(selectors)
        assert.isUndefined(yield* claimRun(runner, visible))
        assert.deepInclude((yield* eventsOf(id)).at(-1)?.payload, {
          reason: 'file_fault',
          stage: 'review',
        })
      }),
    ),
  )
}

const selectedClaim = Effect.fnUntraced(function* (reads: string[]) {
  const context =
    yield* Effect.context<Effect.Services<ReturnType<typeof claimRun>>>()
  return (input: Claim) =>
    Effect.provideContext(claimRun(input, { reads }), context)
})

it.effect(
  'a visible approval restores only the approved bytes over a newer visible file',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { blobs, check } = yield* replaceApproved(approvedSelector, path)
        const first = yield* claimRun(runner, visible)
        assert.isDefined(first)
        assert.deepStrictEqual(
          first.spec.catalogue,
          check.spec.catalogue.map((file) => ({
            ...file,
            available: file.path === path,
          })),
        )
        assert.deepStrictEqual(
          first.spec.files,
          check.spec.files.filter((file) => file.path === path),
        )
        yield* passing('1 minute')
        const prompt = reviewPrompt()
        const { sandboxes, sessions } = yield* runWithFakes(
          [{ type: 'hang' }],
          {
            blobs,
            adapter: prompt.adapter,
            overrides: { claim: yield* selectedClaim(visible.reads) },
          },
        )
        yield* prompt.check(first.run, 2)
        const folder = sessions[0]?.env.NIGEL_FILES
        assert.deepStrictEqual(
          sandboxes[0]?.files.get(`${folder}/${path}`),
          bytes,
        )
        assert.isFalse(sandboxes[0]?.files.has(`${folder}/copy`))
      }),
    ),
)

it.effect('a path cannot bypass a hidden approved producer', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id } = yield* replaceApproved(
        `${path}, ${approvedSelector}`,
        path,
      )
      assert.isUndefined(yield* claimRun(runner, { reads: ['check', 'sign'] }))
      assert.deepStrictEqual((yield* eventsOf(id)).at(-1)?.payload, {
        reason: 'file_fault',
        stage: 'review',
        files: [{ fault: 'missing', paths: ['approved_by: sign'] }],
      })
    }),
  ),
)

it.effect('a visible replacement cannot stand in for a hidden approval', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, blobs } = yield* replaceApproved(approvedSelector, path)
      const run = yield* queuedRun(id)
      const { sandboxes, sessions } = yield* runWithFakes([{ type: 'hang' }], {
        blobs,
        overrides: { claim: yield* selectedClaim(['check', 'sign']) },
      })
      yield* awaitAttemptState(id, run, null, 'needs_decision')
      assert.lengthOf(sandboxes, 0)
      assert.lengthOf(sessions, 0)
      const events = yield* eventsOf(id)
      assert.lengthOf(
        events.filter((event) => event.type === 'run.spec'),
        2,
      )
      assert.deepStrictEqual(events.at(-1)?.payload, {
        reason: 'file_fault',
        stage: 'review',
        files: [{ fault: 'missing', paths: ['approved_by: sign'] }],
      })
    }),
  ),
)

const move = (task: string, stage: string) =>
  moveTask({
    task,
    stage,
    writer: 'person',
    actor: alice,
    comment: 'Revisit the handoff.',
  })

const approvedAction = recording.replace(
  '    check:\n      needs: record',
  `    sign:
      needs: record
      when: task.visits.record == 1
      approval: { who: owner, files: [copy] }
    check:
      needs: sign
      files: [{ approved_by: sign }]`,
)

it.effect('skipping a gate does not revive its earlier approval', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, file } = yield* retain(approvedAction)
      yield* approve(id, 'sign')
      yield* move(id, 'record')
      yield* report(yield* claimed, {
        state: 'succeeded',
        result: { ok: true, exit_code: 0 },
        files: [file, { ...file, path: 'copy' }],
      })
      assert.isUndefined(yield* claim())
      assert.deepInclude((yield* eventsOf(id)).at(-1)?.payload, {
        reason: 'file_fault',
        stage: 'check',
      })
    }),
  ),
)

for (const decision of ['rejected', 'unanswered', 'approved'] as const) {
  it.effect(`an action uses only the ${decision} second opening`, () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id } = yield* retain(approvedAction)
        yield* approve(id, 'sign')
        yield* move(id, 'sign')
        if (decision === 'approved') {
          yield* approve(id, 'sign')
          assert.deepStrictEqual(
            (yield* claimed).spec.files.map((file) => file.path),
            ['copy'],
          )
        } else {
          if (decision === 'rejected') yield* reject(id, 'sign')
          yield* move(id, 'check')
          assert.isUndefined(yield* claim())
          assert.deepInclude((yield* eventsOf(id)).at(-1)?.payload, {
            reason: 'file_fault',
            stage: 'check',
          })
        }
      }),
    ),
  )
}

it.effect(
  'removing one approved version empties the readers and blocks the whole retry',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, check } = yield* replaceApproved(approvedSelector)
        const first = yield* claimRun(runner, visible)
        assert.isDefined(first)
        const original = check.spec.catalogue.find((file) => file.path === path)
        assert.isDefined(original)
        const db = yield* Database
        const thread = yield* readThread(db, id)
        const spec = thread.find(
          (e) => e.type === 'run.spec' && e.run === first.run,
        )?.payload as { files: { digest: string }; events: string[] }
        assert.include(spec.events, original.cursor)
        assert.notInclude(
          spec.events,
          thread.filter((e) => e.type === 'artifact.added').at(-1)?.cursor,
        )
        assert.include(
          yield* readContent(db, id, spec.files.digest),
          original.cursor,
        )
        yield* removePayload(
          id,
          original.cursor,
          'Remove approved recording.',
          alice,
        )
        assert.isTrue(
          yield* Effect.isFailure(readContent(db, id, spec.files.digest)),
        )
        assert.deepInclude((yield* eventsOf(id)).at(-1)?.payload, {
          runs: [check.run, first.run].sort(),
          emptied: [{ what: 'gate_subject', gate: 'sign', entry: 1 }],
        })
        const reply = yield* call(first, 'get_task', {})
        if (!('task' in reply)) return assert.fail('expected the task')
        assert.deepStrictEqual(reply.task.thread.files, [
          { stage: 'record', size: 5, trust: 'external', removed: true },
          {
            path: 'copy',
            stage: 'record',
            size: 5,
            trust: 'external',
            available: true,
          },
        ])
        yield* passing('1 minute')
        assert.isUndefined(yield* claimRun(runner, visible))
        assert.deepStrictEqual((yield* eventsOf(id)).at(-1)?.payload, {
          reason: 'file_fault',
          stage: 'review',
          files: [{ fault: 'missing', paths: ['approved_by: sign'] }],
        })
      }),
    ),
)

const hidden = 'clips/private.bin'
const review = Effect.fnUntraced(function* (files: string) {
  const { id, blobs } = yield* retain(
    recording
      .replace(
        'run: check',
        `run: check\n      artifacts: [{ file: ${hidden} }]`,
      )
      .replace('agent: planner', `agent: planner\n      ${files}`),
  )
  const digest = yield* blobs.put(id, Stream.succeed(Uint8Array.of(42)))
  yield* report(yield* claimed, {
    state: 'succeeded',
    result: { ok: true, exit_code: 0 },
    files: [{ path: hidden, digest, size: 1 }],
  })
  return { id, blobs, digest }
})

it.effect('a wildcard copies only files from selected producers', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, blobs, digest } = yield* review(
        `files: ['clips/*.bin', '**/*.bin', { path: ${hidden}, optional: true }]`,
      )
      const reads: string[] = []
      const prompt = reviewPrompt()
      const { sandboxes, sessions } = yield* runWithFakes([{ type: 'hang' }], {
        adapter: prompt.adapter,
        overrides: { claim: yield* selectedClaim(['record']) },
        blobs: {
          ...blobs,
          read: (task, key) => {
            reads.push(key)
            return blobs.read(task, key)
          },
        },
      })
      yield* prompt.check(yield* queuedRun(id), 1)
      const box = sandboxes[0]
      const env = sessions[0]?.env
      assert.isDefined(box)
      assert.isDefined(env?.NIGEL_FILE_CATALOGUE)
      assert.deepStrictEqual(
        JSON.parse(
          new TextDecoder().decode(box.files.get(env.NIGEL_FILE_CATALOGUE)),
        ),
        [
          {
            path,
            size: 5,
            stage: 'record',
            trust: 'external',
            available: true,
          },
          {
            path: 'copy',
            size: 5,
            stage: 'record',
            trust: 'external',
            available: false,
          },
        ],
      )
      assert.deepStrictEqual(box.files.get(`${env.NIGEL_FILES}/${path}`), bytes)
      assert.isFalse(box.files.has(`${env.NIGEL_FILES}/copy`))
      assert.isFalse(box.files.has(`${env.NIGEL_FILES}/${hidden}`))
      assert.notInclude(reads, digest)
      assert.lengthOf(reads, 1)
    }),
  ),
)

for (const selector of [hidden, 'clips/priv*', '**/private.bin']) {
  it.effect(`a hidden match for ${selector} is an ordinary required miss`, () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id } = yield* review(`files: ['${path}', '${selector}']`)
        assert.isUndefined(yield* claimRun(runner, { reads: ['record'] }))
        const thread = yield* eventsOf(id)
        assert.lengthOf(
          thread.filter((e) => e.type === 'run.started'),
          2,
        )
        assert.deepStrictEqual(thread.at(-1)?.payload, {
          reason: 'file_fault',
          stage: 'review',
          files: [{ fault: 'missing', paths: [selector] }],
        })
      }),
    ),
  )
}

for (const { files, reads, visible, selected } of [
  { files: '', reads: [], visible: [], selected: [] },
  { files: 'files: []', reads: ['check'], visible: [hidden], selected: [] },
  {
    files: `files: [${hidden}]`,
    reads: ['check'],
    visible: [hidden],
    selected: [hidden],
  },
]) {
  it.effect(`reads [${reads}] with ${files || 'files omitted'}`, () =>
    withStore(() =>
      Effect.gen(function* () {
        yield* review(files)
        const attempt = yield* claimRun(runner, { reads })
        assert.isDefined(attempt)
        assert.deepStrictEqual(
          attempt.spec.catalogue.map((f) => f.path),
          visible,
        )
        assert.deepStrictEqual(
          attempt.spec.files.map((f) => f.path),
          selected,
        )
      }),
    ),
  )
}

it.effect('a replacement attempt takes a fresh snapshot of visible files', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, digest } = yield* review('')
      const options = { reads: ['record'] }
      const first = yield* claimRun(runner, options)
      assert.isDefined(first)
      const audio = first.spec.files[0]
      assert.isDefined(audio)
      const copy = first.spec.catalogue.find((f) => f.path === 'copy')
      assert.isDefined(copy)
      yield* withTask(id, ({ append }) =>
        Effect.gen(function* () {
          yield* append({
            type: 'artifact.added',
            actor: engine,
            trust: 'external',
            payload: { ...audio, stage: 'record', path: 'late' },
          })
          yield* append({
            type: 'artifact.added',
            actor: engine,
            trust: 'external',
            payload: {
              stage: 'check',
              path: 'copy',
              digest,
              size: 1,
              replaces: copy.cursor,
            },
          })
        }),
      )
      yield* passing('1 minute')
      const next = yield* claimRun(runner, options)
      assert.isDefined(next)
      assert.strictEqual(next.run, first.run)
      assert.strictEqual(next.attempt, first.attempt + 1)
      assert.deepStrictEqual(
        first.spec.files.map((f) => f.path),
        [path, 'copy'],
      )
      assert.deepStrictEqual(
        next.spec.files.map((f) => f.path),
        [path, 'late'],
      )
      assert.deepStrictEqual(
        next.spec.catalogue.map((f) => f.path),
        [path, 'late'],
      )
      assert(next.spec.kind === 'agent')
      assert.include(next.spec.prompt, '2 visible, 2 selected')
      assert.notInclude(next.spec.prompt, hidden)
    }),
  ),
)

it.effect(
  'start, action and agent see the catalogue without reading an unselected original',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, blobs } = yield* retain(
          recording
            .replace('run: check', 'run: check\n      files: []')
            .replace('agent: planner', 'agent: planner\n      files: [copy]'),
        )
        const original = yield* withTask(id, ({ append }) =>
          append({
            type: 'artifact.added',
            actor: engine,
            trust: 'agent',
            payload: {
              stage: 'record',
              path: 'original.mov',
              digest: 'b'.repeat(64),
              size: 99,
            },
          }),
        )
        const reads: string[] = []
        const check = yield* queuedRun(id)
        const review = reviewPrompt()
        const { sandboxes, sessions } = yield* runWithFakes(
          [{ type: 'hang' }],
          {
            adapter: review.adapter,
            blobs: {
              ...blobs,
              read: (task, digest) => {
                reads.push(digest)
                return blobs.read(task, digest)
              },
            },
          },
        )
        yield* review.check(yield* advanceToSuccessor(id, check), 1)
        assert.lengthOf(reads, 1)
        assert.notInclude(reads, 'b'.repeat(64))
        assert.lengthOf(sandboxes, 2)
        for (const [index, box] of sandboxes.entries()) {
          const env = index === 0 ? box.commands.at(-1)?.env : sessions[0]?.env
          const name = env?.NIGEL_FILE_CATALOGUE
          assert.isDefined(name)
          assert.notInclude(name, String(env?.NIGEL_FILES))
          assert.strictEqual(box.commands[2]?.env.NIGEL_FILE_CATALOGUE, name)
          assert.deepStrictEqual(
            JSON.parse(new TextDecoder().decode(box.files.get(name))),
            [
              {
                path,
                size: 5,
                stage: 'record',
                trust: 'external',
                available: false,
              },
              {
                path: 'copy',
                size: 5,
                stage: 'record',
                trust: 'external',
                available: index === 1,
              },
              {
                path: 'original.mov',
                size: 99,
                stage: 'record',
                trust: 'agent',
                available: false,
              },
            ],
          )
          assert.strictEqual(
            box.files.has(`${env?.NIGEL_FILES}/copy`),
            index === 1,
          )
        }
        const db = yield* Database
        const readers = (yield* readThread(db, id))
          .filter((e) => e.type === 'run.spec')
          .slice(1)
          .map(
            (e) =>
              e.payload as {
                files: { digest: string }
                prompt?: { digest: string }
                events: string[]
              },
          )
        assert.lengthOf(readers, 2)
        for (const reader of readers) {
          assert.include(reader.events, original.cursor)
          assert.include(
            yield* readContent(db, id, reader.files.digest),
            'original.mov',
          )
        }
        const prompt = String(readers[1]?.prompt?.digest)
        const text = yield* readContent(db, id, prompt)
        assert.include(text, '3 visible, 1 selected')
        assert.match(text, /copy \(5 bytes.*clips\/audio\.bin.*original\.mov/su)
        yield* removePayload(id, original.cursor, 'Removed.', alice)
        for (const digest of [prompt, ...readers.map((r) => r.files.digest)])
          assert.isTrue(yield* Effect.isFailure(readContent(db, id, digest)))
      }),
    ),
)

it.effect('two selected versions at a path stop before sandbox creation', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { id, blobs } = yield* retained
      yield* withTask(id, ({ append }) =>
        append({
          type: 'artifact.added',
          actor: engine,
          trust: 'agent',
          payload: { stage: 'record', path, digest: 'b'.repeat(64), size: 1 },
        }),
      )
      const run = yield* queuedRun(id)
      const { sandboxes } = yield* runWithFakes([], { blobs })
      yield* awaitAttemptState(id, run, 1, 'needs_decision')
      assert.isEmpty(sandboxes)
      assert.include(
        JSON.stringify(
          (yield* eventsOf(id)).find((e) => e.type === 'harness.notice')
            ?.payload,
        ),
        'conflicting versions',
      )
    }),
  ),
)

it.effect(
  'a required selector cannot cross a slash and stops before start',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id } = yield* retain(
          recording.replace(
            'run: check',
            `run: check
      files: [{ path: missing, optional: true }, '*.bin']`,
          ),
        )
        assert.isUndefined(yield* claim())
        const thread = yield* eventsOf(id)
        assert.lengthOf(
          thread.filter((e) => e.type === 'run.started'),
          1,
        )
        assert.deepStrictEqual(thread.at(-1)?.payload, {
          reason: 'file_fault',
          stage: 'check',
          files: [{ fault: 'missing', paths: ['*.bin'] }],
        })
      }),
    ),
)

it.effect(
  'recursive selectors overlap once in thread order, including at the root',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id } = yield* retain(
          recording.replace(
            'run: check',
            `run: check
      repeatable: true
      files: ['**/copy', 'clips/**', '**/a*o.bin', {path: missing, optional: true}]`,
          ),
        )
        const first = yield* claimed
        assert.deepStrictEqual(
          first.spec.files.map((f) => f.path),
          [path, 'copy'],
        )
        yield* withTask(id, ({ append }) =>
          append({
            type: 'artifact.added',
            actor: engine,
            trust: 'external',
            payload: {
              stage: 'record',
              path: 'clips/sub/late',
              size: 1,
              digest: 'a'.repeat(64),
            },
          }),
        )
        yield* passing('1 minute')
        const next = yield* claimed
        assert.deepStrictEqual(
          first.spec.catalogue.map((f) => f.path),
          [path, 'copy'],
        )
        assert.deepStrictEqual(
          next.spec.files.map((f) => f.path),
          [path, 'copy', 'clips/sub/late'],
        )
      }),
    ),
)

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
          const run = yield* queuedRun(id)
          const { sandboxes } = yield* runWithFakes([], {
            blobs: {
              ...blobs,
              read: (task, digest) => {
                reads++
                return blobs.read(task, digest)
              },
            },
          })
          const task = yield* awaitAttemptState(id, run, 1, 'needs_decision')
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
        const task = yield* awaitTask(
          id,
          (t) => t.runs[run]?.attempt === 1 && t.runs[run]?.state !== 'running',
        )
        assert.strictEqual(task.reason, 'run_failed:setup_failed')
        assert.isTrue(sandboxes[0]?.ended)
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
      const record = yield* queuedRun(id)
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
      const check = yield* advanceToSuccessor(id, record)
      const review = yield* advanceToSuccessor(id, check)
      yield* awaitAttemptState(id, review, 1, 'finished')
      assert.deepStrictEqual(inputs, [bytes, bytes, bytes, bytes, bytes])
      assert.deepStrictEqual(
        sandboxes.map((box) => box.ended),
        [true, true, true],
      )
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
        const check = yield* queuedRun(id)
        const fetching = yield* Deferred.make<void>()
        const first = yield* runWithFakes([], {
          blobs,
          answer: (command, { env }) => {
            if (
              command !== 'git fetch origin' ||
              env.NIGEL_RUN_ID !== check ||
              env.NIGEL_ATTEMPT !== '1'
            )
              return {}
            Deferred.doneUnsafe(fetching, Effect.void)
            return { takes: 30000 }
          },
        })
        yield* awaiting(`fetch ${check}:1`, Deferred.await(fetching))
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
        const prompt = reviewPrompt()
        const next = yield* runWithFakes([{ type: 'hang' }], {
          blobs,
          adapter: prompt.adapter,
        })
        yield* prompt.check(yield* advanceToSuccessor(id, check, 2), 1)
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
  ['catalogue', /ENOSPC/],
] as const) {
  it.effect(`no start with incomplete inputs: ${fault}`, () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, blobs } = yield* fault === 'missing'
          ? retain(
              recording.replace(
                'run: check',
                `run: check\n      files: [{path: '${path}', optional: true}]`,
              ),
            )
          : retained
        if (fault === 'write')
          yield* report(yield* claimed, {
            state: 'succeeded',
            result: { ok: true, exit_code: 0 },
          })
        const run = yield* queuedRun(id)
        let reads = 0
        const full = Effect.fail(
          new SandboxError({
            reason: 'not_supported',
            message: 'ENOSPC',
            cause: undefined,
          }),
        )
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
                writeFile: fault === 'catalogue' ? () => full : box.writeFile,
                prepareTaskFiles: Effect.gen(function* () {
                  const folder = yield* box.prepareTaskFiles
                  const written = yield* box.exists(
                    `${box.temp}/file-catalogue.json`,
                  )
                  return {
                    ...folder,
                    availableBytes: fault === 'space' && written ? 9 : 10,
                    writeTaskFile: (name, source, size) =>
                      fault === 'write' && name === 'copy'
                        ? full
                        : folder.writeTaskFile(name, source, size),
                  } satisfies typeof folder
                }),
              })),
          }),
        })
        yield* awaitTask(
          id,
          (task) =>
            task.runs[run]?.attempt === 1 && task.runs[run]?.state === 'queued',
        )
        assert.isTrue(sandboxes[0]?.ended)
        if (fault === 'space' || fault === 'catalogue')
          assert.strictEqual(reads, 0)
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
        const reading = yield* Deferred.make<void>()
        const confirmed = yield* Deferred.make<void>()
        let closed = false
        const { sandboxes, sessions, beats, stop } = yield* runWithFakes([], {
          places: 2,
          blobs: {
            ...blobs,
            read: () =>
              Effect.acquireRelease(
                Effect.as(Deferred.succeed(reading, undefined), Stream.never),
                () =>
                  Effect.sync(() => {
                    closed = true
                  }),
              ),
          },
          overrides: {
            heartbeat: (input) =>
              end === 'lease'
                ? Effect.andThen(Deferred.await(online), api.heartbeat(input))
                : api.heartbeat(input),
            claim: (input) =>
              end === 'lease' && Deferred.isDoneUnsafe(reading)
                ? Effect.undefined
                : api.claim(input),
            confirm: (input) =>
              Effect.tap(api.confirm(input), () =>
                input.run === run && input.attempt === 1
                  ? Deferred.succeed(confirmed, undefined)
                  : Effect.void,
              ),
          },
        })
        yield* awaiting(`restore ${run}:1`, Deferred.await(reading))
        assert.strictEqual(sandboxes[0]?.id, `${run}-1`)
        if (end === 'cancel') {
          const { project } = yield* applyProcess(`process:
  start: other
  stages:
    other:
      run: other
      environment: docker-node
`)
          const other = yield* createTask(newTask(project))
          const otherRun = yield* queuedRun(other.id)
          yield* TestClock.adjust(defaults.runner.claimMs)
          yield* awaitAttemptState(other.id, otherRun, 1, 'finished')
          yield* beats.at(-1)?.settled ?? Effect.void
          assert.isTrue(
            beats.some((b) =>
              b.attempts.some(
                (a) => a.run === run && a.attempt === 1 && a.activeMs > 0,
              ),
            ),
          )
          yield* cancelTask({ task: id, writer: 'person', actor: alice })
          yield* TestClock.adjust(defaults.runner.heartbeatMs)
        } else if (end === 'lease') {
          yield* passing('65 seconds')
          assert.strictEqual(
            (yield* eventsOf(id)).at(-1)?.type,
            'run.lease_expired',
          )
          yield* Deferred.succeed(online, undefined)
        } else {
          yield* TestClock.adjust(9999)
          assert.isFalse(closed)
          yield* TestClock.adjust(1)
          yield* awaitTask(
            id,
            (task) =>
              task.runs[run]?.attempt === 1 &&
              task.reason === 'run_failed:timeout',
          )
        }
        if (end !== 'deadline')
          yield* awaiting(`confirmation ${run}:1`, Deferred.await(confirmed))
        yield* stop
        assert.isTrue(sandboxes[0]?.ended)
        assert.isTrue(closed)
        assert.lengthOf(sandboxes[0]?.commands ?? [], 2)
        assert.isEmpty(sessions)
      }),
    ),
  )
}
