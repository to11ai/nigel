import { assert, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { apiClient } from '../../src/api/client.ts'
import { ContentCheck } from '../../src/api/content.ts'
import { apiRoutes, listenForApi } from '../../src/api/server.ts'
import type { Step } from '../../src/harness/fake.ts'
import { Admission } from '../../src/runs/admission.ts'
import { TransactionClock } from '../../src/store/transaction-clock.ts'
import { memoryBlobs } from '../helpers/blobs.ts'
import { runnerTicks } from '../helpers/clock.ts'
import { awaitTask, runWithFakes } from '../helpers/execution.ts'
import { fixtureFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

const token = 'local-control'
const gate = 'plan_approval'
const path = 'example.txt'
const text = 'GET /health → 200\n'
const pr = 'https://example.org/acme/api/pull/7'

it.effect('requires a control credential on every registered route', () =>
  withStore(({ app }) =>
    Effect.gen(function* () {
      const blobs = memoryBlobs()
      const port = yield* listenForApi(token, app, { blobs })
      const { routes } = apiRoutes(port, token, app, { blobs })
      const checked = new Set<string>()
      for (const { method, path } of routes) {
        const route = `${method} ${path}`
        if (method === 'ALL' || checked.has(route)) continue
        const url = `http://127.0.0.1:${port}${path.replace(/:\w+/gu, '1')}`
        const status = yield* Effect.promise(async (signal) => {
          const response = await fetch(url, { method, signal })
          await response.body?.cancel()
          return response.status
        })
        assert.equal(status, 401, route)
        checked.add(route)
      }
      assert.include(checked, 'GET /tasks/:id/files/:cursor')
    }),
  ),
)

const submit = (result: Record<string, string>): Step => ({
  type: 'call',
  name: 'submit_result',
  args: { result },
})

it.effect(
  'takes an issue through recovery and approval to a verified human merge',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const blobs = memoryBlobs()
        const port = yield* listenForApi(token, app, {
          blobs,
          writes: {
            user: alice,
            admission: yield* Admission,
            clock: yield* TransactionClock,
            content: ContentCheck.local(
              Effect.succeed({
                token,
                stored: new Map(),
                declared: [],
                environment: {},
              }),
            ),
          },
        })
        const api = apiClient(port, token)
        const { project } = yield* api.apply({ files: yield* fixtureFiles })
        const { id } = yield* api.createTask({
          project,
          title: 'Add a health check',
          labels: ['agent'],
        })
        const { streamCursor } = yield* api.task(id)
        const turns: Step[][] = [
          [
            {
              type: 'call',
              name: 'ask',
              args: { questions: [{ text: 'Which path?' }] },
            },
          ],
          [submit({ plan: 'Add /health and /status' })],
          [
            { type: 'write', path, text },
            { type: 'call', name: 'add_artifact', args: { path } },
            submit({ plan: 'Add /health' }),
          ],
          [submit({ pr_url: pr })],
        ]
        const { provide, tick } = yield* runnerTicks
        const { sessions } = yield* runWithFakes(() => turns.shift() ?? [], {
          blobs,
          harness: { failStart: { start: 1, reason: 'protocol' } },
        }).pipe(provide)

        const observe = Effect.fnUntraced(function* (
          state: 'waiting' | 'needs_decision',
        ) {
          yield* awaitTask(id, (task) => task.state === state)
          const view = yield* api.task(id)
          assert.equal(view.state, state)
          return view
        })
        const failed = yield* observe('needs_decision')
        assert.equal(failed.used.unknown, 1)
        assert.isDefined(failed.failure)
        yield* api.retry(id, { failure: failed.failure })
        yield* tick
        const waiting = yield* observe('waiting')
        const [question] = waiting.questions
        assert.isDefined(question)
        assert.equal(question.text, 'Which path?')
        const first = yield* Stream.runCollect(
          api
            .follow(id, streamCursor)
            .pipe(Stream.takeUntil((e) => e.type === 'question.asked')),
        )
        const checkpoint = first.at(-1)
        assert.isDefined(checkpoint)
        const comment = yield* api.comment(id, { text: 'Keep it small.' })
        assert.equal(comment.destination, 'run')
        assert.isFalse(
          (yield* Stream.runCollect(
            api.history(id, { after: comment.cursor }),
          )).some((e) => e.type === 'steering.delivered'),
        )
        yield* api.answer(id, question.number, { text: '/health' })
        yield* tick
        yield* observe('waiting')
        assert.match(
          sessions[0]?.messages[1] ?? '',
          /Keep it small\.[\s\S]+\/health/u,
        )
        const original = yield* api.gate(id, gate)
        assert.deepEqual(original.subject, { plan: 'Add /health and /status' })
        yield* api.decideGate(id, gate, {
          decision: 'rejected',
          digest: original.digest,
          note: 'Only /health.',
        })
        yield* tick
        const revised = yield* observe('waiting')
        const [file] = revised.files
        assert.isDefined(file)
        assert.equal(file.path, path)
        const download = yield* api.download(id, file.cursor)
        assert.deepEqual(
          Buffer.concat(yield* Stream.runCollect(download.bytes)),
          Buffer.from(text),
        )
        const current = yield* api.gate(id, gate)
        assert.deepEqual(current.subject, { plan: 'Add /health' })
        const stale = yield* Effect.flip(
          api.decideGate(id, gate, {
            decision: 'approved',
            digest: original.digest,
          }),
        )
        if (stale._tag !== 'ApiError')
          return assert.fail('expected stale decision')
        assert.equal(stale.error.code, 'digest_mismatch')
        assert.deepInclude(stale.error.committed, { type: 'gate.refused' })
        yield* api.decideGate(id, gate, {
          decision: 'approved',
          digest: current.digest,
        })
        yield* tick
        yield* awaitTask(id, (task) =>
          Object.values(task.runs).some(
            (run) => run.stage === 'check' && run.state === 'queued',
          ),
        )
        yield* tick
        yield* observe('waiting')
        assert.deepEqual((yield* api.result(id, 'implement')).value, {
          pr_url: pr,
        })
        const merge = yield* api.gate(id, 'merged')
        const { head } = yield* api.signalGate(id, 'merged', {
          digest: merge.digest,
          payload: { merged: true, pr_url: pr },
        })
        assert.deepInclude(yield* api.wait(id, 0), { state: 'finished', head })
        const resumed = yield* Stream.runCollect(
          api.follow(id, checkpoint.cursor),
        )
        const history = yield* Stream.runCollect(
          api.history(id, { after: streamCursor }),
        )
        assert.deepEqual(
          [...first, ...resumed].map((e) => e.cursor),
          history.map((e) => e.cursor),
        )
        assert.include(
          resumed.map((e) => e.type),
          'steering.delivered',
        )
        assert.deepInclude(resumed.at(-1), {
          type: 'task.finished',
          cursor: head.cursor,
        })
        assert.isTrue((yield* api.verify(id, head)).fits)
      }),
    ),
)
