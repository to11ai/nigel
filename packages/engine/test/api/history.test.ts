import { assert, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { apiClient } from '../../src/api/client.ts'
import { listenForApi } from '../../src/api/server.ts'
import { runCli } from '../../src/cli/run.ts'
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
        const port = yield* listenForApi('local', app)
        const client = apiClient(port, 'local')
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
        const checked = yield* verifyCommand(port, 0, task)
        assert.include(checked.text, 'Output deleted by retention')
        assert.include(
          checked.text,
          `${attempt.run}, attempt ${attempt.attempt}: ${output.events.length} stream`,
        )
        assert.deepEqual(checked.json, { id: task, ...verdict })
        if (verdict.fits)
          assert.equal(
            verdict.retention?.[0]?.streamEvents,
            output.events.length,
          )
      }),
    ),
)

const verifyCommand = Effect.fnUntraced(function* (
  port: number,
  status: number,
  ...args: string[]
) {
  const lines: string[] = []
  const errors: string[] = []
  for (const flags of [[], ['--json']]) {
    const code = yield* Effect.promise(() =>
      runCli(['task', 'verify', ...args, ...flags], {
        env: { NIGEL_URL: `http://127.0.0.1:${port}`, NIGEL_TOKEN: 'local' },
        stdout: (line) => lines.push(line),
        stderr: (line) => errors.push(line),
      }),
    )
    assert.equal(code, status)
  }
  assert.deepEqual(errors, [])
  assert.lengthOf(lines, 2)
  return { text: lines[0] ?? '', json: JSON.parse(lines[1] ?? '') }
})

it.effect(
  'distinguishes a missing tail from a changed payload and an invalid head cursor',
  () =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const kept = yield* comment(task, 'kept')
        const head = yield* comment(task, 'tail')
        const port = yield* listenForApi('local', app)
        const client = apiClient(port, 'local')
        const saved = `${head.cursor}:${head.hash.toUpperCase()}`
        const errors: string[] = []
        const status = yield* Effect.promise(() =>
          runCli(
            ['task', 'verify', task, '--head', `other:${saved}`, '--json'],
            {
              env: {
                NIGEL_URL: `http://127.0.0.1:${port}`,
                NIGEL_TOKEN: 'local',
              },
              stdout: (line) => errors.push(line),
              stderr: (line) => assert.fail(line),
            },
          ),
        )
        assert.equal(status, 1)
        assert.include(JSON.parse(errors.join('')).error, {
          code: 'invalid_cursor',
          field: 'head',
        })
        const matched = yield* verifyCommand(
          port,
          0,
          'issue-to-pr#1',
          '--head',
          saved,
        )
        assert.include(matched.text, 'Saved head matches')
        assert.include(matched.text, '5 events')
        assert.deepEqual(matched.json, {
          id: 'issue-to-pr#1',
          fits: true,
          events: 5,
          headMatches: true,
        })
        yield* owner.query(
          'delete from events where task = $1 and cursor = $2',
          [task, head.cursor],
        )
        assert.isTrue((yield* client.verify(task)).fits)
        const retained = yield* verifyCommand(port, 0, task)
        assert.include(retained.text, 'consistent')
        assert.notInclude(retained.text, 'Saved head')
        assert.deepEqual(retained.json, { id: task, fits: true, events: 4 })
        const missing = yield* verifyCommand(port, 1, task, '--head', saved)
        assert.include(missing.text, 'Saved head missing or mismatched')
        assert.include(missing.text, head.cursor)
        assert.deepEqual(missing.json, {
          id: task,
          fits: false,
          field: 'head',
          cursor: head.cursor,
          headMatches: false,
        })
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
        const changed = yield* verifyCommand(port, 1, task, '--head', saved)
        for (const detail of ['comment.added', 'payload_hash', kept.cursor])
          assert.include(changed.text, detail)
        assert.deepEqual(changed.json, {
          id: task,
          fits: false,
          type: 'comment.added',
          field: 'payload_hash',
          cursor: kept.cursor,
        })
        assert.deepEqual(yield* client.verify(task), {
          fits: false,
          type: 'comment.added',
          field: 'payload_hash',
          cursor: kept.cursor,
        })
      }),
    ),
)
