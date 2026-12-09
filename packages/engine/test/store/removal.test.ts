import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { CursorError, cursorOf } from '../../src/store/cursor.ts'
import {
  Database,
  DatabaseError,
  type Statements,
} from '../../src/store/database.ts'
import type { Actor } from '../../src/store/event.ts'
import type { EventType, PayloadOf } from '../../src/store/event-types.ts'
import { payloadHash, sha256 } from '../../src/store/hash.ts'
import { removePayload } from '../../src/store/removal.ts'
import { withStructure } from '../../src/store/structure.ts'
import { readThread, verifyThread } from '../../src/store/thread.ts'
import { type NewEvent, withTask } from '../../src/store/with-task.ts'
import { testTransactionClock } from '../helpers/clock.ts'
import { testDatabase } from '../helpers/database.ts'
import { applyFixture, insertStartedTask } from '../helpers/snapshots.ts'
import { alice, comment, ids, insertRun, withStore } from '../helpers/store.ts'

const bob: Actor = { kind: 'user', id: 'bob', name: 'bob' }

// Appends a payload.removed event of bob that names a cursor, as removal
// does before it calls the function of the database.
const allowRemoval = (cursor: string, type = 'comment.added') =>
  withTask(ids.task, ({ append }) =>
    append({
      type: 'payload.removed',
      payload: {
        cursor,
        type,
        reason: 'A secret leaked.',
        kept: {},
        emptied: [],
        deleted: { contents: 0, transcripts: [] },
      },
      actor: bob,
      trust: 'person',
    }),
  )

// Calls the function of the database on the event of a cursor. Why the
// subquery: no test reads a position.
const removePayloadOf = (on: Statements, cursor: string) =>
  on.query(
    `select remove_payload($1,
       (select position from events where task = $1 and cursor = $2))`,
    [ids.task, cursor],
  )

// The stored row of the event of a cursor, read as the owner.
const stored = (owner: Statements, cursor: string) =>
  Effect.map(
    owner.query(
      `select payload, salt, payload_hash, prev_hash, hash, removed
         from events where task = $1 and cursor = $2`,
      [ids.task, cursor],
    ),
    ([row]) => row,
  )

describe('the function remove_payload', () => {
  it.effect(
    'replaces the payload by the mark of the removal event and takes the salt away',
    () =>
      withStore(({ app, owner }) =>
        Effect.gen(function* () {
          const target = yield* comment('the token is 1234')
          yield* TestClock.adjust('1 minute')
          const allowing = yield* allowRemoval(target.cursor)
          const before = yield* stored(owner, target.cursor)
          yield* removePayloadOf(app, target.cursor)
          // Why no reason: the reason is content of the removal event, and
          // the mark would keep a copy that a removal of that event misses.
          assert.deepStrictEqual(yield* stored(owner, target.cursor), {
            ...before,
            payload: {
              removed: {
                at: '1970-01-01T00:01:00.000Z',
                by: bob,
                cursor: allowing.cursor,
              },
            },
            salt: null,
            removed: true,
          })
        }),
      ),
  )

  it.effect(
    'takes the references of the event away, and of no other event',
    () =>
      withStore(({ app, owner }) =>
        Effect.gen(function* () {
          const target = yield* documentOf('a plan that two events hold')
          const other = yield* documentOf('a plan that two events hold')
          yield* allowRemoval(target.cursor, 'artifact.added')
          yield* removePayloadOf(app, target.cursor)
          assert.deepStrictEqual(
            yield* owner.query(
              `select e.cursor from event_contents r
                 join events e on e.task = r.task and e.position = r.position`,
            ),
            [{ cursor: other.cursor }],
          )
        }),
      ),
  )

  it.effect('refuses a second call, and the role still cannot update', () =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        const target = yield* comment('the token is 1234')
        yield* allowRemoval(target.cursor)
        yield* removePayloadOf(app, target.cursor)
        const after = yield* stored(owner, target.cursor)
        const second = yield* Effect.flip(removePayloadOf(app, target.cursor))
        assert.instanceOf(second, DatabaseError)
        const update = yield* Effect.flip(
          app.query(`update events set payload = '{}'`),
        )
        // 42501 is insufficient_privilege.
        assert.strictEqual(update.code, '42501')
        assert.deepStrictEqual(yield* stored(owner, target.cursor), after)
      }),
    ),
  )

  it.effect.each([
    ['without a removal event', () => Effect.void],
    [
      'with a removal event of another cursor',
      () =>
        Effect.flatMap(comment('other'), (other) => allowRemoval(other.cursor)),
    ],
  ] as const)('refuses %s', ([, allow]) =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        const target = yield* comment('the token is 1234')
        yield* allow()
        const before = yield* stored(owner, target.cursor)
        const error = yield* Effect.flip(removePayloadOf(app, target.cursor))
        assert.instanceOf(error, DatabaseError)
        assert.deepStrictEqual(yield* stored(owner, target.cursor), before)
      }),
    ),
  )

  it.effect('refuses a removal event that was removed itself', () =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        const target = yield* comment('the token is 1234')
        const allowing = yield* allowRemoval(target.cursor)
        yield* allowRemoval(allowing.cursor, 'payload.removed')
        yield* removePayloadOf(app, allowing.cursor)
        const before = yield* stored(owner, target.cursor)
        const error = yield* Effect.flip(removePayloadOf(app, target.cursor))
        assert.instanceOf(error, DatabaseError)
        assert.deepStrictEqual(yield* stored(owner, target.cursor), before)
      }),
    ),
  )

  it.effect('belongs to the owner, and the control plane may call it', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        const [row] = yield* owner.query(
          `select has_function_privilege('public', 'remove_payload(text, bigint)', 'execute') as anyone,
                  has_function_privilege('nigel_app', 'remove_payload(text, bigint)', 'execute') as app`,
        )
        assert.deepStrictEqual(row, { anyone: false, app: true })
      }),
    ),
  )
})

// The thread of the task of the helpers, as a client reads it.
const thread = Effect.flatMap(Database, (database) =>
  readThread(database, ids.task),
)

// The payload of the newest event of the thread.
const newestPayload = Effect.map(
  thread,
  (events) =>
    (events.at(-1)?.payload ?? {}) as Readonly<Record<string, unknown>>,
)

// The event of a cursor, as a client reads it.
const eventAt = (cursor: string) =>
  Effect.map(thread, (events) => events.find((e) => e.cursor === cursor))

// Removes the payload of the event of a cursor as bob.
const remove = (cursor: string, reason = 'A secret leaked.') =>
  removePayload(ids.task, cursor, reason, bob)

const verify = Effect.flatMap(Database, (database) =>
  verifyThread(database, ids.task),
)

describe('removePayload', () => {
  it.effect(
    'leaves the mark of the removal event, keeps the three hashes and takes the salt away',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const target = yield* comment('the token is 1234')
          yield* comment('after')
          yield* TestClock.adjust('1 minute')
          const reply = yield* remove(target.cursor)
          assert.deepStrictEqual(reply, {
            removed: true,
            emptied: [],
            deleted: { contents: 0, transcripts: [] },
            same: [],
          })
          const { salt: _, ...rest } = target
          assert.deepStrictEqual(yield* eventAt(target.cursor), {
            ...rest,
            payload: {
              removed: {
                at: '1970-01-01T00:01:00.000Z',
                by: bob,
                cursor: (yield* thread).at(-1)?.cursor,
              },
            },
          })
          assert.deepStrictEqual(yield* verify, { fits: true, events: 3 })
        }),
      ),
  )

  it.effect(
    'appends payload.removed with the actor of the caller, the trust level person and the structure',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const target = yield* comment('the token is 1234')
          yield* remove(target.cursor)
          const events = yield* thread
          const removal = events.at(-1)
          assert.deepStrictEqual(
            {
              type: removal?.type,
              actor: removal?.actor,
              trust: removal?.trust,
              payload: removal?.payload,
            },
            {
              type: 'payload.removed',
              actor: bob,
              trust: 'person',
              payload: {
                cursor: target.cursor,
                type: 'comment.added',
                reason: 'A secret leaked.',
                kept: {},
                emptied: [],
                deleted: { contents: 0, transcripts: [] },
              },
            },
          )
        }),
      ),
  )

  it.effect(
    'replies unknown_event and already_removed, and changes nothing',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const target = yield* comment('the token is 1234')
          yield* remove(target.cursor)
          const before = yield* owner.query(
            'select * from events order by position',
          )
          assert.deepStrictEqual(yield* remove(target.cursor), {
            removed: false,
            code: 'already_removed',
          })
          assert.deepStrictEqual(yield* remove(cursorOf(ids.task, 99)), {
            removed: false,
            code: 'unknown_event',
          })
          assert.deepStrictEqual(
            yield* owner.query('select * from events order by position'),
            before,
          )
        }),
      ),
  )

  it.effect('refuses a cursor that this task did not give', () =>
    withStore(() =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(remove('e1.00000000'))
        assert.instanceOf(error, CursorError)
      }),
    ),
  )

  it.effect(
    'leaves a stored payload hash that a guess of a payload of one word does not give',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const target = yield* comment('yes')
          yield* remove(target.cursor)
          const event = yield* eventAt(target.cursor)
          const guess = { text: 'yes' }
          assert.notStrictEqual(
            event?.payload_hash,
            sha256(JSON.stringify(guess)),
          )
          assert.notStrictEqual(
            event?.payload_hash,
            yield* payloadHash('0'.repeat(32), guess),
          )
          assert.strictEqual(event?.payload_hash, target.payload_hash)
        }),
      ),
  )
})

const engine: Actor = { kind: 'engine', id: 'engine' }
const planner: Actor = { kind: 'agent', id: 'planner' }

// The results of a task and of its runs, and the list of emptied copies,
// read as the owner. Why the tables: the copies are what was promised.
const copies = (owner: Statements) =>
  Effect.gen(function* () {
    const [task] = yield* owner.query(
      'select title, inputs, results, emptied from tasks where id = $1',
      [ids.task],
    )
    const runs = yield* owner.query(
      'select id, result from runs where task = $1 order by id',
      [ids.task],
    )
    return { task, runs }
  })

// Appends an event in a change of its own.
const appendOne = <T extends EventType>(event: NewEvent<T>) =>
  withTask(ids.task, ({ append }) => append(event))

// The events of an attempt of a run: started, one message and ended.
const attempt = (
  run: string,
  number: number,
  ended: PayloadOf<'run.ended'> = { state: 'succeeded', active_ms: 0 },
) =>
  Effect.gen(function* () {
    yield* appendOne({
      type: 'run.started',
      payload: {},
      actor: engine,
      run,
      attempt: number,
    })
    const message = yield* appendOne({
      type: 'agent.message',
      payload: { text: `attempt ${number}` },
      actor: planner,
      trust: 'agent',
      run,
      attempt: number,
    })
    const end = yield* appendOne({
      type: 'run.ended',
      payload: ended,
      actor: engine,
      run,
      attempt: number,
    })
    return { message, end }
  })

// Stores a text and appends an artifact whose document it is. The title
// differs with the text, so two artifacts hold the same content only when
// they hold the same text.
const documentOf = (text: string) =>
  withTask(ids.task, ({ store, append }) =>
    Effect.flatMap(store(text), (document) =>
      append({
        type: 'artifact.added',
        payload: { title: `The title of: ${text}`, document },
        actor: alice,
      }),
    ),
  )

const secondRun = 'run_01m904j938e4ysf3bc1z9s07zk'

describe('a removal empties the copies of the state', () => {
  it.effect(
    'of task.created: the title, the body that is not empty, and keeps the rest',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          yield* owner.query(
            `update tasks set inputs = '{"body":"GET /health answers 200.","trust":"person"}'`,
          )
          const created = yield* appendOne({
            type: 'task.created',
            payload: {
              title: 'Add a health check',
              body: 'GET /health answers 200.',
              labels: ['agent'],
              needs: [],
              number: 1,
              definition: { version: 1, digest: 'a'.repeat(64) },
              start: 'planning',
            },
            actor: alice,
          })
          const reply = yield* remove(created.cursor)
          assert.deepStrictEqual(reply.removed && reply.emptied, [
            { what: 'title' },
            { what: 'body' },
          ])
          const { task } = yield* copies(owner)
          assert.deepStrictEqual(task, {
            title: '',
            inputs: { body: '', trust: 'person' },
            results: {},
            emptied: [{ what: 'title' }, { what: 'body' }],
          })
          assert.deepStrictEqual((yield* newestPayload).kept, {
            labels: ['agent'],
            needs: [],
            number: 1,
            definition: { version: 1, digest: 'a'.repeat(64) },
            start: 'planning',
          })
        }),
      ),
  )

  it.effect('of task.created leaves an empty body alone', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        const created = yield* appendOne({
          type: 'task.created',
          payload: {
            title: 'Add a health check',
            body: '',
            labels: [],
            needs: [],
            number: 1,
            definition: { version: 1, digest: 'a'.repeat(64) },
            start: 'planning',
          },
          actor: alice,
        })
        const reply = yield* remove(created.cursor)
        assert.deepStrictEqual(reply.removed && reply.emptied, [
          { what: 'title' },
        ])
        assert.deepStrictEqual((yield* copies(owner)).task?.emptied, [
          { what: 'title' },
        ])
      }),
    ),
  )

  it.effect(
    'of result.submitted: the result of its stage and of each run of the stage, and names the run.ended that holds it',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const result = { plan: 'Add GET /health.' }
          yield* insertRun(owner)
          yield* insertRun(owner, { id: secondRun })
          yield* insertRun(owner, {
            id: 'run_01m904j938e4ysf3bc1z9s07zm',
            stage: 'review',
          })
          yield* owner.query(`update runs set result = $1 where task = $2`, [
            JSON.stringify(result),
            ids.task,
          ])
          yield* owner.query(
            `update tasks set results = jsonb_build_object('planning', $1::jsonb, 'review', $1::jsonb)`,
            [JSON.stringify(result)],
          )
          const { end } = yield* attempt(secondRun, 1, {
            state: 'succeeded',
            active_ms: 0,
            result,
          })
          const submitted = yield* appendOne({
            type: 'result.submitted',
            payload: { stage: 'planning', result },
            actor: engine,
          })
          const reply = yield* remove(submitted.cursor)
          const emptied = [
            { what: 'result', stage: 'planning' },
            { what: 'run_result', run: ids.run },
            { what: 'run_result', run: secondRun },
          ] as const
          assert.deepStrictEqual(reply, {
            removed: true,
            emptied,
            deleted: { contents: 0, transcripts: [] },
            same: [{ cursor: end.cursor, type: 'run.ended' }],
          })
          assert.deepStrictEqual(yield* copies(owner), {
            task: {
              title: 'Add a health check',
              inputs: { body: '', trust: 'person' },
              results: { review: result },
              emptied,
            },
            runs: [
              { id: ids.run, result: null },
              { id: secondRun, result: null },
              { id: 'run_01m904j938e4ysf3bc1z9s07zm', result },
            ],
          })
          const again = yield* remove(end.cursor)
          assert.deepStrictEqual(again.removed && again.emptied, [])
          assert.deepStrictEqual(again.removed && again.same, [])
        }),
      ),
  )

  it.effect('leaves alone a copy that holds another value by now', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        yield* insertRun(owner)
        yield* owner.query(`update runs set result = '"later"'`)
        yield* owner.query(`update tasks set results = '{"planning":"later"}'`)
        const submitted = yield* appendOne({
          type: 'result.submitted',
          payload: { stage: 'planning', result: 'first' },
          actor: engine,
        })
        const reply = yield* remove(submitted.cursor)
        assert.deepStrictEqual(reply.removed && reply.emptied, [])
        const { task, runs } = yield* copies(owner)
        assert.deepStrictEqual(task?.results, { planning: 'later' })
        assert.deepStrictEqual(task?.emptied, [])
        assert.deepStrictEqual(runs, [{ id: ids.run, result: 'later' }])
      }),
    ),
  )

  it.effect(
    'of an event that a run wrote: gives up every stored transcript of that run',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          yield* insertRun(owner)
          yield* insertRun(owner, { id: secondRun })
          yield* attempt(ids.run, 1)
          const { message } = yield* attempt(ids.run, 2)
          yield* attempt(secondRun, 1)
          yield* owner.query(
            `update transcripts set state = 'deleted'
              where run = $1 and attempt = 1`,
            [ids.run],
          )
          const reply = yield* remove(message.cursor)
          assert.deepStrictEqual(reply.removed && reply.deleted, {
            contents: 0,
            transcripts: [{ run: ids.run, attempt: 2 }],
          })
          assert.deepStrictEqual(
            yield* owner.query(
              'select run, attempt, state from transcripts order by run, attempt',
            ),
            [
              { run: ids.run, attempt: 1, state: 'deleted' },
              { run: ids.run, attempt: 2, state: 'unwanted' },
              { run: secondRun, attempt: 1, state: 'stored' },
            ],
          )
          assert.deepStrictEqual((yield* newestPayload).deleted, {
            contents: 0,
            transcripts: [{ run: ids.run, attempt: 2 }],
          })
          assert.deepStrictEqual(yield* verify, { fits: true, events: 10 })
        }),
      ),
  )
})

type Members = Readonly<Record<string, unknown>>

describe('a removal deletes stored content', () => {
  it.effect('that only the removed payload referred to, and counts it', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        const shared = yield* documentOf('a plan that two events hold')
        const other = yield* documentOf('a plan that two events hold')
        const alone = yield* documentOf('a plan of its own')
        const contentRows = owner.query(
          'select text from contents order by text',
        )

        const first = yield* remove(shared.cursor)
        assert.deepStrictEqual(first.removed && first.deleted.contents, 0)
        assert.deepStrictEqual(first.removed && first.same, [
          { cursor: other.cursor, type: 'artifact.added' },
        ])
        assert.deepStrictEqual(yield* contentRows, [
          { text: 'a plan of its own' },
          { text: 'a plan that two events hold' },
        ])

        const second = yield* remove(other.cursor)
        assert.deepStrictEqual(second.removed && second.deleted.contents, 1)
        const third = yield* remove(alone.cursor)
        assert.deepStrictEqual(third.removed && third.deleted.contents, 1)
        assert.deepStrictEqual(yield* contentRows, [])
        assert.deepStrictEqual(yield* verify, { fits: true, events: 6 })
      }),
    ),
  )

  it.effect(
    'and names an event that refers to the same content inside a result',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const plan = 'a plan that a result and an artifact hold'
          const artifact = yield* documentOf(plan)
          const submitted = yield* withTask(ids.task, ({ store, append }) =>
            Effect.flatMap(store(plan), (reference) =>
              append({
                type: 'result.submitted',
                payload: {
                  stage: 'planning',
                  result: { plans: [{ plan: reference }] },
                },
                actor: engine,
              }),
            ),
          )
          yield* comment('another text')
          const first = yield* remove(artifact.cursor)
          assert.deepStrictEqual(first.removed && first.same, [
            { cursor: submitted.cursor, type: 'result.submitted' },
          ])
          assert.deepStrictEqual(first.removed && first.deleted.contents, 0)
          const second = yield* remove(submitted.cursor)
          assert.deepStrictEqual(second.removed && second.same, [])
          assert.deepStrictEqual(second.removed && second.deleted.contents, 1)
          assert.deepStrictEqual(yield* verify, { fits: true, events: 5 })
        }),
      ),
  )

  // Why: output of an agent that repeats a text word for word holds the
  // same content, and an owner who follows `same` must reach it.
  it.effect(
    'and names a stream event that holds the same text, and no other one',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const secret = 'the token is 1234'
          const held = yield* comment(secret)
          yield* insertRun(owner)
          const { message } = yield* attempt(ids.run, 1)
          yield* appendOne({
            type: 'run.started',
            payload: {},
            actor: engine,
            run: ids.run,
            attempt: 2,
          })
          const repeated = yield* appendOne({
            type: 'agent.message',
            payload: { text: secret },
            actor: planner,
            trust: 'agent',
            run: ids.run,
            attempt: 2,
          })
          const again = yield* comment(secret)
          const reply = yield* remove(held.cursor)
          // In the order of the thread, and without the other message.
          assert.deepStrictEqual(reply.removed && reply.same, [
            { cursor: repeated.cursor, type: 'agent.message' },
            { cursor: again.cursor, type: 'comment.added' },
          ])
          assert.notStrictEqual(message.cursor, repeated.cursor)
          const second = yield* remove(repeated.cursor)
          assert.deepStrictEqual(second.removed && second.same, [
            { cursor: again.cursor, type: 'comment.added' },
          ])
        }),
      ),
  )

  it.effect(
    'and after every event that held a text is removed, no table holds it',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const secret = 'sk-0f3a9c2e7b1d'
          yield* owner.query(
            `update tasks set title = $1,
                    inputs = jsonb_build_object('body', $1::text, 'trust', 'person')`,
            [secret],
          )
          yield* insertRun(owner)
          yield* owner.query('update runs set result = $1', [
            JSON.stringify(secret),
          ])
          yield* owner.query(
            `update tasks set results = jsonb_build_object('planning', $1::text)`,
            [secret],
          )
          const created = yield* appendOne({
            type: 'task.created',
            payload: {
              title: secret,
              body: secret,
              labels: [],
              needs: [],
              number: 1,
              definition: { version: 1, digest: 'a'.repeat(64) },
              start: 'planning',
            },
            actor: alice,
          })
          const held = yield* comment(secret)
          const document = yield* documentOf(secret)
          const { message, end } = yield* attempt(ids.run, 1, {
            state: 'succeeded',
            active_ms: 0,
            result: secret,
          })
          const submitted = yield* appendOne({
            type: 'result.submitted',
            payload: { stage: 'planning', result: secret },
            actor: engine,
          })

          // The task.created, the stream event, and each event that a
          // removal names in `same`.
          const named = new Set<string>()
          const queue = [created.cursor, message.cursor]
          for (let next = queue.shift(); next; next = queue.shift()) {
            const reply = yield* remove(next, 'A secret leaked.')
            if (!reply.removed) continue
            for (const { cursor } of reply.same) {
              if (!named.has(cursor)) queue.push(cursor)
              named.add(cursor)
            }
          }
          assert.deepStrictEqual(
            [...named].sort(),
            [held, document, end, submitted].map((e) => e.cursor).sort(),
          )
          assert.deepStrictEqual(yield* tablesHolding(owner, secret), [])
        }),
      ),
  )
})

// The tables of the database that hold a text in a row.
const tablesHolding = (owner: Statements, text: string) =>
  Effect.gen(function* () {
    const tables = yield* owner.query(
      `select tablename from pg_tables where schemaname = 'public'
        order by tablename`,
    )
    const holding: Array<string> = []
    for (const { tablename } of tables) {
      const [row] = yield* owner.query(
        `select count(*)::int as n from "${String(tablename)}" t
          where strpos(t::text, $1) > 0`,
        [text],
      )
      if (Number(row?.n) > 0) holding.push(String(tablename))
    }
    return holding
  })

describe('withStructure', () => {
  it.effect(
    'gives each removed event its kept members next to the mark, also a removed removal event',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          yield* insertRun(owner)
          const { end } = yield* attempt(ids.run, 1, {
            state: 'failed',
            active_ms: 0,
            result: 'no',
          })
          yield* TestClock.adjust('1 minute')
          yield* remove(end.cursor, 'first')
          const removal = (yield* thread).at(-1)
          assert.isDefined(removal)
          yield* TestClock.adjust('1 minute')
          yield* remove(removal?.cursor ?? '', 'second')
          const second = (yield* thread).at(-1)
          const events = withStructure(yield* thread)
          const at = (cursor: string | undefined) =>
            events.find((event) => event.cursor === cursor)?.payload
          assert.deepStrictEqual(at(end.cursor), {
            state: 'failed',
            active_ms: 0,
            stream_events: 1,
            stream_hash: (end.payload as Members).stream_hash,
            // Its removal event was removed, and the reason went with it.
            removed: {
              at: '1970-01-01T00:01:00.000Z',
              by: bob,
              cursor: removal?.cursor,
            },
          })
          assert.deepStrictEqual(at(removal?.cursor), {
            cursor: end.cursor,
            type: 'run.ended',
            kept: {
              state: 'failed',
              active_ms: 0,
              stream_events: 1,
              stream_hash: (end.payload as Members).stream_hash,
            },
            emptied: [],
            deleted: {
              contents: 0,
              transcripts: [{ run: ids.run, attempt: 1 }],
            },
            // The reason comes from the removal event, which still holds it.
            removed: {
              at: '1970-01-01T00:02:00.000Z',
              by: bob,
              cursor: second?.cursor,
              reason: 'second',
            },
          })
          assert.deepStrictEqual(yield* verify, { fits: true, events: 5 })
          // The reason of a removal that was removed is in no table.
          assert.deepStrictEqual(yield* tablesHolding(owner, 'first'), [])
        }),
      ),
  )
})

// Replaces the payload of the event of a cursor by a mark, by hand as the
// owner, as someone who changes stored rows would.
const markByHand = (
  owner: Statements,
  cursor: string,
  removed: Readonly<Record<string, unknown>>,
) =>
  owner.query(
    `update events set payload = $3::jsonb, salt = null, removed = true
      where task = $1 and cursor = $2`,
    [ids.task, cursor, JSON.stringify({ removed })],
  )

describe('the check of a thread after removals', () => {
  it.effect('holds for definition after task.created was removed', () =>
    Effect.gen(function* () {
      const database = yield* testDatabase
      yield* Effect.gen(function* () {
        const { project } = yield* applyFixture()
        const { task, created } = yield* insertStartedTask(database, project)
        const reply = yield* removePayload(task, created.cursor, 'GDPR', bob)
        assert.isTrue(reply.removed)
        assert.deepStrictEqual(yield* verifyThread(database.app, task), {
          fits: true,
          events: 2,
        })
      }).pipe(
        Effect.provideService(Database, database.app),
        Effect.provide(testTransactionClock),
      )
    }),
  )

  it.effect('names a mark that no removal event names', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        yield* comment('first')
        const second = yield* comment('second')
        const third = yield* comment('third')
        yield* markByHand(owner, second.cursor, {
          at: '1970-01-01T00:00:00.000Z',
          by: bob,
          cursor: third.cursor,
        })
        assert.deepStrictEqual(yield* verify, {
          fits: false,
          cursor: second.cursor,
          type: 'comment.added',
          field: 'removed',
        })
      }),
    ),
  )

  it.effect(
    'names a mark without a removal event on the end of an attempt as removed, and not as stream',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          yield* insertRun(owner)
          const { end } = yield* attempt(ids.run, 1)
          yield* markByHand(owner, end.cursor, {
            at: '1970-01-01T00:00:00.000Z',
            by: bob,
            cursor: end.cursor,
          })
          assert.deepStrictEqual(yield* verify, {
            fits: false,
            cursor: end.cursor,
            type: 'run.ended',
            field: 'removed',
          })
        }),
      ),
  )

  // Why: no hash covers the mark. The check compares it with the removal
  // event that it names, whose time and actor the hash of that event covers.
  it.effect.each([
    { what: 'time', member: 'at', value: '"1970-01-01T00:05:00.000Z"' },
    {
      what: 'actor',
      member: 'by',
      value: '{"kind":"user","id":"alice","name":"alice"}',
    },
    { what: 'removal event', member: 'cursor', value: undefined },
  ] as const)(
    'names a mark whose $what was changed by hand, also after its removal event was removed',
    ({ member, value }) =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const target = yield* comment('the token is 1234')
          const other = yield* comment('another token')
          yield* TestClock.adjust('1 minute')
          yield* remove(target.cursor)
          const removal = (yield* thread).at(-1)
          // A second removal, whose event the changed mark can name.
          yield* remove(other.cursor)
          const second = (yield* thread).at(-1)
          const change = owner.query(
            `update events
                set payload = jsonb_set(payload, $3::text[], $4::jsonb)
              where task = $1 and cursor = $2`,
            [
              ids.task,
              target.cursor,
              `{removed,${member}}`,
              value ?? JSON.stringify(second?.cursor),
            ],
          )
          const changed = {
            fits: false,
            cursor: target.cursor,
            type: 'comment.added',
            field: 'removed',
          } as const
          assert.deepStrictEqual(yield* verify, { fits: true, events: 4 })
          yield* remove(removal?.cursor ?? '')
          assert.deepStrictEqual(yield* verify, { fits: true, events: 5 })
          yield* change
          assert.deepStrictEqual(yield* verify, changed)
        }),
      ),
  )

  // Why: the check reads a thread in several statements and takes no lock,
  // so a removal can commit between two of them.
  it.effect(
    'fits a thread from which a payload is removed while the check reads it',
    () =>
      withStore(({ app }) =>
        Effect.gen(function* () {
          const target = yield* comment('the token is 1234')
          yield* comment('after')
          // A connection that lets a removal in after the first statement
          // of the check that reads the removal events.
          let removed = false
          const between: Statements = {
            query: (text, parameters) =>
              Effect.gen(function* () {
                const rows = yield* app.query(text, parameters)
                if (!removed && text.includes(`'payload.removed'`)) {
                  removed = true
                  yield* remove(target.cursor).pipe(
                    Effect.provideService(Database, app),
                    Effect.provide(testTransactionClock),
                    Effect.orDie,
                  )
                }
                return rows
              }),
          }
          assert.deepStrictEqual(yield* verifyThread(between, ids.task), {
            fits: true,
            events: 3,
          })
          assert.isTrue(removed)
        }),
      ),
  )

  it.effect('names a removal event whose kept was changed by hand', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        const submitted = yield* appendOne({
          type: 'result.submitted',
          payload: { stage: 'planning', result: 'yes' },
          actor: engine,
        })
        yield* remove(submitted.cursor)
        const removal = (yield* thread).at(-1)
        yield* owner.query(
          `update events set payload = jsonb_set(payload, '{kept,stage}', '"review"')
            where task = $1 and cursor = $2`,
          [ids.task, removal?.cursor],
        )
        assert.deepStrictEqual(yield* verify, {
          fits: false,
          cursor: removal?.cursor ?? '',
          type: 'payload.removed',
          field: 'payload_hash',
        })
      }),
    ),
  )
})
