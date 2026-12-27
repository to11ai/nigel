import { hash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Queue } from 'effect'
import { TestClock } from 'effect/testing'
import { createTask } from '../../src/engine/create.ts'
import type { SessionSpec } from '../../src/harness/types.ts'
import { localBlobs } from '../../src/runner/blobs.ts'
import { ToolServer } from '../../src/runner/tools.ts'
import {
  applyProcess,
  eventsOf,
  newTask,
  queuedRun,
} from '../helpers/engine.ts'
import { advanceToSuccessor, runWithFakes } from '../helpers/execution.ts'
import { marks, toolCaller } from '../helpers/mcp.ts'
import { firstPrompt } from '../helpers/receipts.ts'
import { withStore } from '../helpers/store.ts'

const url = 'https://media.example.org/clip.mp4'
const shape =
  'add_artifact takes url, which holds a link, or path, which names a file that you made in the workspace, and an optional title'

for (const transport of ['call', 'http'] as const) {
  describe(transport, () => {
    const start = Effect.gen(function* () {
      const { project } = yield* applyProcess(`process:
  start: record
  stages:
    record:
      agent: planner
      prompt: Keep the recordings.
    review:
      needs: record
      agent: planner
      prompt: Review the recordings.
`)
      const { id } = yield* createTask(newTask(project))
      const root = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), 'nigel-artifacts-'))),
        (dir) =>
          Effect.promise(() => rm(dir, { recursive: true, force: true })),
      )
      const started = yield* Queue.unbounded<{
        spec: SessionSpec
        accepted: Effect.Effect<void>
      }>()
      const { sessions, sandboxes } = yield* runWithFakes(
        [{ type: 'wait', duration: 500 }],
        {
          places: 1,
          blobs: localBlobs(root),
          server:
            transport === 'http'
              ? yield* ToolServer.http
              : ToolServer.inProcess,
          adapter: (fake) => ({
            ...fake,
            engineTools: transport,
            start: (spec) => {
              const prompt = firstPrompt(String(spec.env.NIGEL_RUN_ID), 1)
              return Effect.tap(prompt.adapter(fake).start(spec), () =>
                Queue.offer(started, { spec, accepted: prompt.accepted }),
              )
            },
          }),
        },
      )
      const turn = Effect.gen(function* () {
        const { spec, accepted } = yield* Queue.take(started)
        assert.strictEqual(spec.env.NIGEL_RUN_ID, yield* queuedRun(id))
        const call = yield* toolCaller(transport, spec.tools)
        yield* accepted
        return { spec, call }
      })
      return { id, sessions, sandboxes, turn }
    })

    it.effect(
      'keeps links as links and restores only file bytes in a fresh workspace',
      () =>
        withStore(() =>
          Effect.gen(function* () {
            const { id, turn, sessions, sandboxes } = yield* start
            const { spec, call } = yield* turn
            const links = [
              { url },
              { url: 'https://example.org/notes', title: 'Notes' },
            ]
            const video = Buffer.alloc(8 * 1024 ** 2 + 1, 'video-sample')
            video[video.length - 1] = 255
            const audio = Buffer.from('audio-sample\x00\xff\x80', 'latin1')
            const files = [
              { args: { path: 'clip.mp4', title: 'Clip' }, bytes: video },
              { args: { path: 'voice.wav' }, bytes: audio },
            ]
            for (const { args, bytes } of files)
              yield* spec.sandbox.writeFile(args.path, bytes)
            for (const args of [...links, ...files.map((file) => file.args)]) {
              assert.deepStrictEqual(yield* call('add_artifact', args), {
                ok: true,
                message: 'The artifact is attached.',
              })
            }
            // Expire the source copies before the producing workspace closes.
            for (const { args } of files)
              yield* spec.sandbox.writeFile(args.path, new Uint8Array())
            const result = yield* call('submit_result', { result: {} })
            assert.isTrue(result.ok)
            yield* TestClock.adjust(500)
            yield* advanceToSuccessor(id, String(spec.env.NIGEL_RUN_ID))
            const review = yield* turn
            assert.lengthOf(sessions, 2)
            assert.isTrue(sandboxes[0]?.ended)
            const task = yield* review.call('get_task', {})
            if (!('task' in task)) return assert.fail('expected the task')
            const first = task.task.thread.files[0]
            if (!first || !('path' in first))
              return assert.fail('expected files')
            const mark = marks(first.path)
            assert.deepStrictEqual(
              task.task.thread.files,
              files.map(({ args, bytes }) => ({
                path: mark(args.path),
                available: true,
                size: bytes.length,
                stage: 'record',
                trust: 'agent',
              })),
            )
            for (const { args, bytes } of files) {
              const restored = yield* review.spec.sandbox.readFile(
                `${review.spec.env.NIGEL_FILES}/${args.path}`,
                bytes.length,
              )
              assert.isTrue(bytes.equals(restored), args.path)
            }
            const events = yield* eventsOf(id)
            assert.deepStrictEqual(
              events
                .filter((e) => e.type === 'artifact.added')
                .map((e) => e.payload),
              [
                ...links,
                ...files.map(({ args, bytes }) => ({
                  ...args,
                  digest: hash('sha256', bytes),
                  size: bytes.length,
                  stage: 'record',
                })),
              ],
            )
            const text = JSON.stringify([
              events,
              task,
              result,
              review.spec.instructions,
              sessions.map((s) => s.messages),
            ])
            for (const marker of ['video-sample', 'audio-sample']) {
              assert.notInclude(text, marker)
              assert.notInclude(text, Buffer.from(marker).toString('base64'))
            }
          }),
        ),
    )

    it.effect(
      'refuses invalid attachments with the original fault and leaves no artifact',
      () =>
        withStore(() =>
          Effect.gen(function* () {
            const { id, turn } = yield* start
            const { spec, call } = yield* turn
            yield* spec.sandbox.writeFile(
              'large',
              new Uint8Array(100 * 1024 ** 2 + 1),
            )
            for (const [args, message] of [
              [{}, shape],
              [{ url, path: 'missing' }, shape],
              [{ path: 'missing', digest: '0'.repeat(64) }, shape],
              [{ path: 'large', size: 1 }, shape],
              [{ path: '../clip' }, 'The path holds no part `..`.'],
              [
                { path: 'missing' },
                'Could not attach the workspace file: missing.',
              ],
            ] as const) {
              assert.deepStrictEqual(yield* call('add_artifact', args), {
                ok: false,
                fault: 'arguments',
                message,
              })
            }
            assert.deepStrictEqual(
              yield* call('add_artifact', { path: 'large' }),
              {
                ok: false,
                fault: 'limit',
                message: 'One file holds at most 100 MB.',
              },
            )
            assert.isEmpty(
              (yield* eventsOf(id)).filter(
                (event) => event.type === 'artifact.added',
              ),
            )
          }),
        ),
    )
  })
}
