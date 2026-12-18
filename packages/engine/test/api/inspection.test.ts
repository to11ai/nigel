import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'
import { apiClient } from '../../src/api/client.ts'
import { apiRoutes, listenForApi } from '../../src/api/server.ts'
import { commentTask } from '../../src/engine/comment.ts'
import { createTask } from '../../src/engine/create.ts'
import { moveTask } from '../../src/engine/move.ts'
import { handInResult } from '../../src/engine/retry.ts'
import { readSteering } from '../../src/engine/steering.ts'
import { appendEvents } from '../../src/runs/append.ts'
import { heartbeat } from '../../src/runs/heartbeat.ts'
import { Database } from '../../src/store/database.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread, threadHead } from '../../src/store/thread.ts'
import { invoke } from '../cli/task.ts'
import {
  applyProcess,
  approve,
  chain,
  createProjectAndTask,
  newTask,
  queuedRun,
  readOpenGate,
  succeed,
} from '../helpers/engine.ts'
import { call, claimed, passing, report, submit } from '../helpers/runner.ts'
import { applyFiles, fixtureFiles, named } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

const client = (full?: () => boolean) =>
  Effect.gen(function* () {
    const port = yield* listenForApi('local', yield* Database, { full })
    return apiClient(port, 'local')
  })

it('requires authentication before rejecting unknown fields on inspection reads', async () => {
  const app = apiRoutes(4321, 'local', {
    query: () => Effect.die('Unexpected query'),
    transaction: () => Effect.die('Unexpected transaction'),
  })
  for (const path of [
    '/tasks',
    '/tasks/example',
    '/tasks/example/results/plan',
  ]) {
    const host = '127.0.0.1:4321'
    const url = `${path}?actor=alice`
    assert.equal((await app.request(url, { headers: { host } })).status, 401)
    const response = await app.request(url, {
      headers: { host, authorization: 'Bearer local' },
    })
    assert.equal(response.status, 422)
    assert.include((await response.json()).error, {
      code: 'invalid_input',
      field: 'actor',
    })
  }
})

it.effect('filters before taking the newest twenty tasks', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { task } = yield* createProjectAndTask
      yield* TestClock.adjust(1000)
      const { project } = yield* applyFiles(
        named(yield* fixtureFiles, 'second'),
      )
      const { id } = yield* createTask(newTask(project))
      yield* TestClock.adjust(1000)
      for (let i = 0; i < 20; i++)
        yield* createTask(newTask(project, { needs: [id] }))
      const api = yield* client()
      assert.lengthOf((yield* api.listTasks()).tasks, 20)
      assert.deepEqual(
        (yield* api.listTasks({ state: 'open' })).tasks.map((t) => t.id),
        [id, task],
      )
      assert.deepEqual(
        (yield* api.listTasks({ project: 'issue-to-pr' })).tasks.map(
          (t) => t.id,
        ),
        [task],
      )
      assert.deepEqual(
        (yield* api.listTasks({ project: 'second', state: 'open' })).tasks.map(
          (t) => t.id,
        ),
        [id],
      )
      assert.deepEqual(
        (yield* api.listTasks({
          project: 'issue-to-pr',
          state: 'open',
        })).tasks.map((t) => t.id),
        [task],
      )
      assert.isEmpty((yield* api.listTasks({ project: 'other' })).tasks)
    }),
  ),
)

it.effect(
  'resolves short names and observes dependencies and runner places without writing',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project, task } = yield* createProjectAndTask
        const { id } = yield* createTask(newTask(project, { needs: [task] }))
        const api = yield* client()
        const blocked = yield* api.task('issue-to-pr#2')
        assert.equal(blocked.id, id)
        assert.deepInclude(yield* api.verify(id, blocked.head), { fits: true })
        assert.equal(blocked.state, 'blocked')
        assert.equal(blocked.projectName, 'issue-to-pr')
        assert.deepEqual(blocked.needs, [
          { id: task, state: 'open', reference: 'issue-to-pr#1' },
        ])
        assert.equal(
          (yield* api.event(id, blocked.createdCursor)).type,
          'task.created',
        )
        assert.isNull(blocked.queuedRun)
        const run = yield* queuedRun(task)
        const head = yield* threadHead(yield* Database, task)
        assert.deepEqual((yield* api.task(task)).queuedRun, {
          id: run,
          waitsForPlace: null,
        })
        let full = true
        const connected = yield* client(() => full)
        for (full of [true, false]) {
          const view = yield* connected.task(task)
          assert.equal(view.run?.agent, 'planner')
          assert.deepEqual(view.queuedRun, { id: run, waitsForPlace: full })
          assert.deepEqual(view.head, head)
          assert.equal(view.streamCursor, head?.cursor)
          assert.deepEqual(view.visits, { plan: 1 })
          assert.equal(view.title, 'Add a health check')
          assert.deepEqual(view.labels, ['agent'])
        }
      }),
    ),
)

it.effect(
  'keeps the producing visit across a move and never falls back after removal',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const api = yield* client()
        const missing = yield* Effect.flip(api.result(task, 'plan'))
        assert.include(missing, { status: 404 })
        assert.equal(
          missing._tag === 'ApiError' && missing.error.code,
          'result_not_found',
        )
        const invalid = yield* Effect.flip(api.result(task, 'missing'))
        assert.include(invalid, { status: 422 })
        assert.equal(
          invalid._tag === 'ApiError' && invalid.error.field,
          'stage',
        )
        const unknown = yield* Effect.flip(api.result('missing', 'missing'))
        assert.equal(
          unknown._tag === 'ApiError' && unknown.error.code,
          'not_found',
        )
        const value = { plan: 'Same plan' }
        for (const visit of [1, 2]) {
          const run = yield* queuedRun(task)
          yield* succeed(task, value)
          const ended = (yield* readThread(yield* Database, task)).find(
            (e) => e.run === run && e.type === 'run.ended',
          )
          yield* moveTask({
            task,
            stage: 'plan',
            writer: 'person',
            actor: alice,
          })
          assert.isDefined(ended)
          const source = {
            stage: 'plan',
            visit,
            run,
            type: 'run.ended',
            cursor: ended.cursor,
            byHand: false,
          } as const
          const detail = yield* api.task(task)
          assert.equal(detail.visits.plan, visit + 1)
          assert.deepEqual(detail.results, [source])
          assert.deepEqual(yield* api.result('issue-to-pr#1', 'plan'), {
            ...source,
            value,
          })
        }
        const { cursor } = yield* api.result(task, 'plan')
        yield* removePayload(task, cursor, 'Private', alice)
        const detail = yield* api.task(task)
        assert.deepEqual(detail.results, [])
        assert.deepEqual(detail.removedResults, ['plan'])
        const removed = yield* Effect.flip(api.result(task, 'plan'))
        assert.include(removed, { status: 409 })
        assert.equal(
          removed._tag === 'ApiError' && removed.error.code,
          'result_removed',
        )
      }),
    ),
)

it.effect(
  'a concurrent approval changes the gate, result and head together',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyFiles(yield* fixtureFiles)
        const { id } = yield* createTask(newTask(project))
        const api = yield* client()
        const gate = 'plan_approval'
        yield* succeed(id, { plan: 'Do it' })
        const before = yield* api.task(id)
        assert.equal(before.state, 'waiting')
        assert.deepInclude(before.gates[0], {
          role: 'approver',
          subject: { stage: 'plan' },
          fileCount: 0,
        })
        assert.equal(
          before.gates[0]?.digest,
          (yield* readOpenGate(id, gate)).digest,
        )
        // Hold the read after it sees the waiting task, until the decision
        // commits on another connection. The rest must still see the gate.
        const db = yield* Database
        const seen = yield* Deferred.make<void>()
        const resume = yield* Deferred.make<void>()
        const paused = yield* client().pipe(
          Effect.provideService(Database, {
            ...db,
            transaction: (body) =>
              db.transaction((tx) =>
                body({
                  query: (sql, args) =>
                    tx
                      .query(sql, args)
                      .pipe(
                        Effect.tap((rows) =>
                          rows[0]?.state === 'waiting'
                            ? Effect.andThen(
                                Deferred.succeed(seen, undefined),
                                Deferred.await(resume),
                              )
                            : Effect.void,
                        ),
                      ),
                }),
              ),
          }),
        )
        const reading = yield* Effect.forkChild(paused.task(id))
        yield* Deferred.await(seen)
        yield* approve(id, gate)
        yield* Deferred.succeed(resume, undefined)
        const during = yield* Fiber.join(reading)
        const after = yield* api.task(id)
        assert.deepEqual(during, before)
        assert.notEqual(after.head.cursor, before.head.cursor)
        assert.deepEqual(after.gates, [])
        const answered = (yield* readThread(yield* Database, id)).find(
          (e) => e.type === 'gate.answered',
        )
        assert.isDefined(answered)
        assert.deepEqual(yield* api.result(id, gate), {
          stage: gate,
          visit: 1,
          type: 'gate.answered',
          gate,
          cursor: answered.cursor,
          value: { approved: true, rejected: false },
        })
      }),
    ),
)

it.effect(
  'separates live measurements from lost, unknown and complete agent attempts',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const api = yield* client()
        const { run, attempt } = yield* claimed
        const before = yield* api.task(task)
        const tokens = [
          { model: 'opus', kind: 'input', count: 7 },
          { model: 'opus', kind: 'output', count: 0 },
        ]
        const cost = { usd: 0, source: 'harness' } as const
        yield* appendEvents({
          run,
          attempt,
          key: 'one',
          events: [{ type: 'usage', payload: { tokens, cost } }],
        })
        const live = yield* api.task(task)
        assert.deepEqual(live.head, before.head)
        assert.equal(
          live.streamCursor,
          (yield* readThread(yield* Database, task)).at(-1)?.cursor,
        )
        assert.notEqual(live.streamCursor, live.head.cursor)
        assert.deepEqual(live.used, {
          activeMs: 0,
          tokens: [],
          costUsd: null,
          complete: 0,
          partial: 0,
          unknown: 0,
        })
        assert.deepEqual(live.provisional, {
          run,
          attempt,
          activeMs: 0,
          usage: { tokens, cost },
        })
        yield* passing('75 seconds')
        const lost = yield* api.task(task)
        assert.isNull(lost.provisional)
        assert.deepEqual(lost.used, {
          activeMs: 0,
          tokens,
          costUsd: 0,
          complete: 0,
          partial: 1,
          unknown: 0,
        })
        yield* succeed(task, { plan: 'Try again' })
        const next = yield* claimed
        yield* appendEvents({
          run: next.run,
          attempt: next.attempt,
          key: 'two',
          events: [
            {
              type: 'usage',
              payload: {
                tokens: [
                  {
                    model: 'opus',
                    kind: 'input',
                    count: Number.MAX_SAFE_INTEGER,
                  },
                ],
              },
            },
          ],
        })
        yield* report(next, { state: 'failed', reason: 'setup_failed' })
        const value = { pr_url: 'https://example.org' }
        // The walk orders runs of the same visit by their time-based ids.
        yield* TestClock.adjust(1)
        yield* handInResult({
          task,
          stage: 'implement',
          actor: alice,
          comment: 'Checked manually',
          result: value,
        })
        assert.deepInclude(yield* api.result(task, 'implement'), {
          byHand: true,
          value,
        })
        yield* succeed(task, { ok: true, exit_code: 0 })
        assert.deepInclude(
          (yield* api.task(task)).results.find((r) => r.stage === 'check'),
          { verdict: { ok: true, exitCode: 0 } },
        )
        assert.deepInclude(yield* api.result(task, 'check'), {
          type: 'run.ended',
          byHand: false,
        })
        assert.deepEqual((yield* api.task(task)).used, {
          activeMs: 3000,
          tokens: [
            { model: 'opus', kind: 'input', count: '9007199254740998' },
            { model: 'opus', kind: 'output', count: 0 },
          ],
          costUsd: 0,
          complete: 1,
          partial: 1,
          unknown: 1,
        })
      }),
    ),
)

it.effect(
  'shows the same steering evidence through HTTP and task show across a lost lease',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const port = yield* listenForApi('local', yield* Database)
        const api = apiClient(port, 'local')
        const env = {
          NIGEL_URL: `http://127.0.0.1:${port}`,
          NIGEL_TOKEN: 'local',
        }
        const { run, attempt } = yield* claimed
        const beat = { run, attempt, activeMs: 10 }
        const comment = (text: string) =>
          commentTask({ task, actor: alice, writer: 'person', text })
        const check = Effect.fnUntraced(function* (
          outstanding: number,
          unconfirmedAtAttemptEnd: number,
          states: string[],
        ) {
          const messages = yield* readSteering({ task })
          const expected = { outstanding, unconfirmedAtAttemptEnd, messages }
          assert.deepEqual((yield* api.task(task)).steering, expected)
          const show = (flag: string) =>
            Effect.promise(() => invoke(['show', task, flag], { env }))
          const json = yield* show('--json')
          assert.equal(json.code, 0)
          assert.deepEqual(
            JSON.parse(json.stdout.join('\n')).steering,
            expected,
          )
          const human = yield* show('-v')
          assert.equal(human.code, 0)
          const lines = human.stdout.join('\n').split('\n')
          assert.deepEqual(
            lines.filter((line) => line.includes(`${run} #`)),
            states.map(
              (state, i) =>
                `  ${run} #${i + 1} comment: ${state}  ${messages[i]?.events[0]}`,
            ),
          )
          assert.notInclude(lines.join('\n'), 'Private comment')
        })
        yield* check(0, 0, [])
        yield* comment('First')
        yield* comment('Second')
        yield* comment('Third')
        // Discard the reply. Offering all three confirms none of them.
        yield* heartbeat({ attempts: [beat] })
        yield* check(3, 0, ['pending', 'pending', 'pending'])
        yield* heartbeat({
          attempts: [
            {
              ...beat,
              confirmed: [
                { id: 2, way: 'next_turn' },
                { id: 1, way: 'during_turn' },
              ],
            },
          ],
        })
        const delivered = [
          'delivered during the turn',
          'delivered in the next turn',
        ]
        yield* comment('Private comment')
        yield* check(2, 0, [...delivered, 'pending', 'queued'])
        yield* passing('75 seconds')
        assert.deepInclude(yield* claimed, { run, attempt: 2 })
        const ended = 'unconfirmed at attempt end'
        yield* check(0, 2, [...delivered, ended, ended])
        const last = (yield* readThread(yield* Database, task)).findLast(
          (e) => e.type === 'comment.added',
        )
        yield* removePayload(task, last?.cursor ?? '', 'Private', alice)
        yield* check(0, 1, [...delivered, ended, 'removed'])
      }),
    ),
)

it.effect('shows only file metadata and the questions still open', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { project } = yield* applyProcess(
        chain.replace(
          '      agent: planner',
          '      agent: planner\n      artifacts: [{ file: notes }]',
        ),
      )
      const { id } = yield* createTask(newTask(project))
      const api = yield* client()
      const plan = yield* claimed
      const file = { path: 'notes', size: 123, digest: 'a'.repeat(64) }
      yield* submit(plan, { plan: 'Read notes' })
      yield* report(plan, { state: 'succeeded', files: [file] })
      const next = yield* claimed
      yield* call(next, 'ask', { questions: [{ text: 'Proceed?' }] })
      const view = yield* api.task(id)
      const event = (yield* readThread(yield* Database, id)).find(
        (e) => e.type === 'artifact.added',
      )
      assert.isDefined(event)
      assert.deepEqual(view.files, [
        { ...file, stage: 'plan', cursor: event.cursor, trust: event.trust },
      ])
      assert.deepEqual(view.questions, [
        { number: 1, run: next.run, text: 'Proceed?', asked: null },
      ])
    }),
  ),
)
