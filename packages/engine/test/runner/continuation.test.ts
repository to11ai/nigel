import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Stream } from 'effect'
import { BlobError } from '../../src/runner/blobs.ts'
import { checkContinuation } from '../../src/runner/continuation.ts'
import { callTool } from '../../src/runs/tool-call.ts'
import { Database } from '../../src/store/database.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import { memoryBlobs } from '../helpers/blobs.ts'
import { createProjectAndTask } from '../helpers/engine.ts'
import { call, claimed } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'

const assignment = Effect.gen(function* () {
  const { task } = yield* createProjectAndTask
  const attempt = yield* claimed
  const blobs = memoryBlobs()
  const attach = Effect.fnUntraced(function* (path: string, text: string) {
    const bytes = Buffer.from(text)
    const digest = yield* blobs.put(task, Stream.succeed(bytes))
    yield* callTool({
      ...attempt,
      id: text,
      tool: 'add_artifact',
      arguments: { path },
      file: { digest, size: bytes.length },
    })
    const file = (yield* readThread(yield* Database, task)).findLast(
      (event) => event.type === 'artifact.added',
    )
    assert.isDefined(file)
    return { cursor: file.cursor, digest }
  })
  return { task, attempt, blobs, attach, producers: new Set(['plan']) }
})

it.effect('a link never counts as a file, even after removal', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { task, attempt, blobs, producers } = yield* assignment
      yield* call(attempt, 'add_artifact', { url: 'https://example.org/draft' })
      const link = (yield* readThread(yield* Database, task)).findLast(
        (event) => event.type === 'artifact.added',
      )
      assert.isDefined(link)
      const check = checkContinuation(
        task,
        {
          mode: 'assisted',
          required: ['draft'],
          submitted: new Map([['draft', link.cursor]]),
        },
        producers,
        blobs,
      )
      const missing = [{ input: 'draft', reason: 'missing' }]
      assert.deepStrictEqual((yield* check).problems, missing)
      yield* removePayload(task, link.cursor, 'Private.', alice)
      assert.deepStrictEqual((yield* check).problems, missing)
    }),
  ),
)

it.effect(
  'a build needs the submitted revision even after another occupies its path',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, blobs, attach, producers } = yield* assignment
        const revision = yield* attach('source', 'revision-a')
        const build = {
          mode: 'automatic',
          required: ['revision'],
          submitted: new Map([['revision', revision.cursor]]),
        } as const
        yield* attach('source', 'revision-b')
        const check = checkContinuation(task, build, producers, blobs)
        assert.deepStrictEqual(yield* check, {
          outcome: 'automatic',
          problems: [],
        })
        yield* blobs.delete(task, revision.digest)
        assert.deepStrictEqual(yield* check, {
          outcome: 'refused',
          problems: [{ input: 'revision', reason: 'missing' }],
        })
      }),
    ),
)

it.effect(
  'a translation needs the readable, unchanged draft and loses it on removal',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, blobs, attach, producers } = yield* assignment
        const draft = yield* attach('draft', 'first')
        const translation = {
          mode: 'automatic',
          required: ['draft'],
          submitted: new Map([['draft', draft.cursor]]),
        } as const
        const check = checkContinuation(task, translation, producers, blobs)
        assert.strictEqual((yield* check).outcome, 'automatic')
        const refusal = (reason: string) => ({
          outcome: 'refused',
          problems: [{ input: 'draft', reason }],
        })
        assert.deepStrictEqual(
          yield* checkContinuation(task, translation, producers, {
            ...blobs,
            read: () =>
              Effect.succeed(
                Stream.make(Buffer.from('ot'), Buffer.from('her')),
              ),
          }),
          refusal('changed'),
        )
        assert.deepStrictEqual(
          yield* checkContinuation(task, translation, producers, {
            ...blobs,
            read: () =>
              Effect.succeed(
                Stream.fail(new BlobError({ message: 'private', cause: null })),
              ),
          }),
          refusal('inaccessible'),
        )
        producers.clear()
        assert.deepStrictEqual(yield* check, refusal('inaccessible'))
        producers.add('plan')
        yield* attach('draft', 'later')
        const opened = yield* Deferred.make<void>()
        const resume = yield* Deferred.make<void>()
        const checking = yield* Effect.forkChild(
          checkContinuation(task, translation, producers, {
            ...blobs,
            read: (id, digest) =>
              blobs.read(id, digest).pipe(
                Effect.tap(() => Deferred.succeed(opened, undefined)),
                Effect.tap(() => Deferred.await(resume)),
              ),
          }),
        )
        yield* Deferred.await(opened)
        yield* removePayload(task, draft.cursor, 'Private.', alice)
        yield* Deferred.succeed(resume, undefined)
        assert.deepStrictEqual(yield* Fiber.join(checking), refusal('removed'))
        assert.deepStrictEqual(yield* check, refusal('removed'))
      }),
    ),
)

it.effect(
  'only an explicit assisted release accepts gaps; observation needs no assignment',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, blobs, attach, producers } = yield* assignment
        const draft = yield* attach('draft', 'published')
        const required = ['draft', 'source', 'reference', 'invalid', 'valid']
        const submitted = new Map([
          ['draft', 'draft'],
          ['reference', 'I saved it'],
          ['invalid', `${draft.cursor}\u0000`],
          ['valid', draft.cursor],
        ])
        const problems = ['draft', 'source', 'reference', 'invalid'].map(
          (input) => ({
            input,
            reason: 'missing',
          }),
        )
        for (const mode of ['automatic', 'assisted'] as const) {
          assert.deepStrictEqual(
            yield* checkContinuation(
              task,
              { mode, required, submitted },
              producers,
              blobs,
            ),
            {
              outcome: mode === 'automatic' ? 'refused' : 'assisted',
              problems,
            },
          )
        }
        assert.deepStrictEqual(
          yield* checkContinuation(
            task,
            { mode: 'observation_only' },
            producers,
            blobs,
          ),
          {
            outcome: 'observation_only',
            problems: [],
          },
        )
      }),
    ),
)
