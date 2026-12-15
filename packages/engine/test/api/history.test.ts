import { assert, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { apiClient } from '../../src/api/client.ts'
import { listenForApi } from '../../src/api/server.ts'
import { createTask } from '../../src/engine/create.ts'
import { cancelTask } from '../../src/engine/move.ts'
import { removePayload } from '../../src/store/removal.ts'
import { applyRetention } from '../../src/store/retention.ts'
import { withTask } from '../../src/store/with-task.ts'
import { createProjectAndTask, newTask } from '../helpers/engine.ts'
import { claimed, report, submit } from '../helpers/runner.ts'
import { alice, comment, withStore } from '../helpers/store.ts'

it.effect('pages matching events and keeps the cursor on an empty page', () =>
  withStore(({ app }) =>
    Effect.gen(function* () {
      const { task } = yield* createProjectAndTask
      const client = apiClient(yield* listenForApi('local', app), 'local')
      const page = yield* client.events('issue-to-pr#1')
      assert.deepEqual(
        page.events.map((e) => e.type),
        ['task.created', 'stage.entered', 'run.queued'],
      )
      assert.equal(page.nextCursor, page.events[2]?.cursor)
      assert.isFalse(page.hasMore)
      assert.deepEqual(yield* client.events(task, { class: 'stream' }), {
        events: [],
        nextCursor: null,
        hasMore: false,
      })
      const after = page.events[0]?.cursor
      assert.isDefined(after)
      assert.deepEqual(yield* client.events(task, { after, class: 'stream' }), {
        events: [],
        nextCursor: after,
        hasMore: false,
      })
      assert.deepEqual(
        (yield* client.events(task, { after })).events,
        page.events.slice(1),
      )
    }),
  ),
)

it.effect(
  'keeps exact evidence and referenced text local to the task until removal',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { task, project } = yield* createProjectAndTask
        const other = (yield* createTask(newTask(project))).id
        const text = '\ufeffPlan: café\n'
        const { cursor, document } = yield* withTask(
          task,
          ({ store, append }) =>
            Effect.gen(function* () {
              const document = yield* store(text)
              const { cursor } = yield* append({
                type: 'artifact.added',
                actor: alice,
                payload: { title: 'Plan', document },
              })
              return { cursor, document }
            }),
        )
        const client = apiClient(yield* listenForApi('local', app), 'local')
        assert.deepEqual(
          yield* client.event(task, cursor),
          (yield* client.events(task)).events.at(-1),
        )
        assert.equal(yield* client.content(task, document.digest), text)
        assert.include(
          yield* Effect.flip(client.content(other, document.digest)),
          { status: 404 },
        )
        assert.include(yield* Effect.flip(client.event(other, cursor)), {
          status: 400,
        })
        assert.include(
          yield* Effect.flip(client.events(other, { after: cursor })),
          { status: 400 },
        )
        yield* removePayload(task, cursor, 'Private.', alice)
        const marked = yield* client.event(task, cursor)
        assert.property(marked.payload, 'removed')
        assert.notProperty(marked, 'salt')
        assert.include(
          yield* Effect.flip(client.content(task, document.digest)),
          { status: 404 },
        )
        assert.isTrue((yield* client.verify(task)).fits)
      }),
    ),
)

it.effect(
  'walks past a full page of unknown versions without losing the lookahead',
  () =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const { cursor: after } = yield* comment(task, 'start')
        yield* withTask(task, ({ append }) =>
          Effect.forEach(
            Array.from({ length: 500 }),
            () =>
              append({
                type: 'comment.added',
                actor: alice,
                payload: { text: 'future' },
              }),
            { discard: true },
          ),
        )
        yield* owner.query(
          `update events set v = 2 where task = $1 and payload->>'text' = 'future'`,
          [task],
        )
        const end = yield* comment(task, 'last')
        const client = apiClient(yield* listenForApi('local', app), 'local')
        const page = yield* client.events(task, { after })
        assert.lengthOf(page.events, 500)
        assert.isTrue(page.hasMore)
        const known = yield* Stream.runCollect(client.history(task, { after }))
        assert.deepEqual(
          known.map((e) => e.cursor),
          [end.cursor],
        )
        const recent = yield* client.activity(task, {
          view: 'activity',
          recent: 2,
        })
        assert.deepEqual(
          recent.events.map((e) => e.cursor),
          [after, end.cursor],
        )
        assert.equal(recent.through, end.cursor)
        assert.isFalse(recent.hasMore)
        const all = yield* client.activity(task, { view: 'all', recent: 2 })
        assert.deepEqual(
          all.events.map((e) => e.v),
          [2, 1],
        )
        for (const field of ['through', 'after']) {
          const failure = yield* Effect.flip(
            client.activity(task, { view: 'all', after, [field]: 'invalid' }),
          )
          assert.deepInclude(failure._tag === 'ApiError' && failure.error, {
            field,
            code: 'invalid_cursor',
          })
        }
        const more = yield* Effect.forEach(Array.from({ length: 18 }), () =>
          comment(task, 'more'),
        )
        const twenty = yield* client.activity(task, {
          view: 'activity',
          recent: 20,
        })
        assert.deepEqual(
          twenty.events.map((e) => e.cursor),
          [after, end.cursor, ...more.map((e) => e.cursor)],
        )
        assert.isBelow(Buffer.byteLength(JSON.stringify(twenty)), 20000)
      }),
    ),
)

it.effect('counts UTF-8 event bytes and returns an oversized event alone', () =>
  withStore(({ app, owner }) =>
    Effect.gen(function* () {
      const { task } = yield* createProjectAndTask
      const { cursor: after } = yield* comment(task, 'start')
      const first = yield* comment(task, 'first')
      const second = yield* comment(task, 'second')
      const large = yield* comment(task, 'large')
      const last = yield* comment(task, 'last')
      yield* owner.query(
        `update events set payload = jsonb_build_object('text', repeat('é', case when cursor = $2 then 2097152 else 1048576 end)) where task = $1 and cursor = any($3::text[])`,
        [task, large.cursor, [first.cursor, second.cursor, large.cursor]],
      )
      const client = apiClient(yield* listenForApi('local', app), 'local')
      let previous = after
      for (const event of [first, second, large]) {
        const page = yield* client.events(task, { after: previous })
        previous = event.cursor
        assert.deepEqual(
          page.events.map((e) => e.cursor),
          [event.cursor],
        )
        assert.equal(page.nextCursor, event.cursor)
        assert.isTrue(page.hasMore)
      }
      assert.deepEqual(
        (yield* Stream.runCollect(client.history(task, { after }))).map(
          (e) => e.cursor,
        ),
        [first.cursor, second.cursor, large.cursor, last.cursor],
      )
    }),
  ),
)

it.effect(
  'resumes after deleted output and reports retention even on an empty page',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const attempt = yield* claimed
        const { cursor } = yield* withTask(task, ({ append }) =>
          append({
            type: 'agent.message',
            payload: { text: 'output' },
            actor: { kind: 'agent', id: 'planner' },
            run: attempt.run,
            attempt: attempt.attempt,
          }),
        )
        yield* submit(attempt, { plan: 'plan' })
        yield* report(attempt, { state: 'succeeded' })
        yield* cancelTask({ task, writer: 'person', actor: alice })
        const client = apiClient(yield* listenForApi('local', app), 'local')
        const output = yield* client.events(task, { class: 'stream' })
        assert.equal(output.events[0]?.cursor, cursor)
        yield* TestClock.adjust('91 days')
        assert.equal(yield* applyRetention(), 1)
        assert.include(yield* Effect.flip(client.event(task, cursor)), {
          status: 404,
        })
        const retention = {
          streamEventsDeleted: output.events.length,
          transcriptsDeleted: 1,
        }
        assert.deepEqual(
          yield* client.events(task, { after: cursor, class: 'stream' }),
          { events: [], nextCursor: cursor, hasMore: false, retention },
        )
        const page = yield* client.events(task, {
          after: cursor,
          class: 'process',
        })
        assert.equal(page.events.at(-1)?.type, 'retention.applied')
        assert.deepEqual(page.retention, retention)
        let target = page.nextCursor
        for (const type of ['retention.applied', 'payload.removed']) {
          assert.isNotNull(target)
          assert.equal((yield* client.event(task, target)).type, type)
          yield* removePayload(task, target, 'Private.', alice)
          const remaining = yield* client.events(task, { after: target })
          assert.deepEqual(remaining.retention, retention)
          assert.deepEqual(
            (yield* client.events(task, { after: cursor, class: 'stream' }))
              .retention,
            retention,
          )
          target = remaining.nextCursor
        }
        const verdict = yield* client.verify(task)
        assert.isTrue(verdict.fits)
        if (verdict.fits)
          assert.equal(
            verdict.retention?.[0]?.streamEvents,
            output.events.length,
          )
      }),
    ),
)

it.effect(
  'distinguishes a missing tail from a changed payload and an invalid head cursor',
  () =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const kept = yield* comment(task, 'kept')
        const head = yield* comment(task, 'tail')
        const client = apiClient(yield* listenForApi('local', app), 'local')
        yield* owner.query(
          'delete from events where task = $1 and cursor = $2',
          [task, head.cursor],
        )
        assert.isTrue((yield* client.verify(task)).fits)
        assert.deepEqual(yield* client.verify(task, head), {
          fits: false,
          field: 'head',
          cursor: head.cursor,
        })
        assert.include(
          yield* Effect.flip(
            client.verify(task, { cursor: 'bad', hash: head.hash }),
          ),
          { status: 400 },
        )
        yield* owner.query(
          `update events set payload = '{}' where task = $1 and cursor = $2`,
          [task, kept.cursor],
        )
        assert.deepEqual(yield* client.verify(task), {
          fits: false,
          type: 'comment.added',
          field: 'payload_hash',
          cursor: kept.cursor,
        })
      }),
    ),
)
