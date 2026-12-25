import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { decideGate } from '../../src/engine/answer.ts'
import { fileActions } from '../../src/engine/background.ts'
import { createTask } from '../../src/engine/create.ts'
import { foldTask } from '../../src/engine/fold.ts'
import { moveTask } from '../../src/engine/move.ts'
import { answerQuestion } from '../../src/engine/questions.ts'
import { Admission } from '../../src/runs/admission.ts'
import { giveBack } from '../../src/runs/give-back.ts'
import { heartbeat } from '../../src/runs/heartbeat.ts'
import { callTool } from '../../src/runs/tool-call.ts'
import { readContent } from '../../src/store/content.ts'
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
import { loadDefinition } from '../../src/store/snapshots.ts'
import { withStructure } from '../../src/store/structure.ts'
import { readThread, threadHead, verifyThread } from '../../src/store/thread.ts'
import { type NewEvent, withTask } from '../../src/store/with-task.ts'
import { memoryBlobs } from '../helpers/blobs.ts'
import { testTransactionClock } from '../helpers/clock.ts'
import {
  applyProcess,
  approve,
  chain,
  claimOf,
  createProjectAndTask,
  newTask,
  queuedRun,
  reject,
  signal,
  succeed,
} from '../helpers/engine.ts'
import { byHand, driftOfTask } from '../helpers/fold.ts'
import { call, claimed, report, steer, submit } from '../helpers/runner.ts'
import { applyFiles, fixtureFiles } from '../helpers/snapshots.ts'
import { alice, comment, startAttempt, withStore } from '../helpers/store.ts'
import { timed } from '../helpers/timing.ts'

const bob: Actor = { kind: 'user', id: 'bob', name: 'bob' }

// Appends a payload.removed event of bob that names a cursor, as removal
// does before it calls the function of the database.
const allowRemoval = (task: string, cursor: string, type = 'comment.added') =>
  withTask(task, ({ append }) =>
    append({
      type: 'payload.removed',
      payload: {
        cursor,
        type,
        reason: 'A secret leaked.',
        kept: {},
        emptied: [],
        deleted: { contents: 0, transcripts: [] },
        prompts: [],
        runs: [],
      },
      actor: bob,
      trust: 'person',
    }),
  )

// Calls the function of the database on the event of a cursor. Why the
// subquery: no test reads a position.
const removePayloadOf = (on: Statements, task: string, cursor: string) =>
  on.query(
    `select remove_payload($1,
       (select position from events where task = $1 and cursor = $2))`,
    [task, cursor],
  )

// The stored row of the event of a cursor, read as the owner.
const stored = (owner: Statements, task: string, cursor: string) =>
  Effect.map(
    owner.query(
      `select payload, salt, payload_hash, prev_hash, hash, removed
         from events where task = $1 and cursor = $2`,
      [task, cursor],
    ),
    ([row]) => row,
  )

describe('the function remove_payload', () => {
  it.effect(
    'replaces the payload by the mark of the removal event and takes the salt away',
    () =>
      withStore(({ app, owner }) =>
        Effect.gen(function* () {
          const { task } = yield* createProjectAndTask
          const target = yield* comment(task, 'the token is 1234')
          yield* TestClock.adjust('1 minute')
          const allowing = yield* allowRemoval(task, target.cursor)
          const before = yield* stored(owner, task, target.cursor)
          yield* removePayloadOf(app, task, target.cursor)
          // Why no reason: the reason is content of the removal event, and
          // the mark would keep a copy that a removal of that event misses.
          assert.deepStrictEqual(yield* stored(owner, task, target.cursor), {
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
          const { task } = yield* createProjectAndTask
          const target = yield* documentOf(task, 'a plan that two events hold')
          const other = yield* documentOf(task, 'a plan that two events hold')
          yield* allowRemoval(task, target.cursor, 'artifact.added')
          yield* removePayloadOf(app, task, target.cursor)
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
        const { task } = yield* createProjectAndTask
        const target = yield* comment(task, 'the token is 1234')
        yield* allowRemoval(task, target.cursor)
        yield* removePayloadOf(app, task, target.cursor)
        const after = yield* stored(owner, task, target.cursor)
        const second = yield* Effect.flip(
          removePayloadOf(app, task, target.cursor),
        )
        assert.instanceOf(second, DatabaseError)
        const update = yield* Effect.flip(
          app.query(`update events set payload = '{}'`),
        )
        // 42501 is insufficient_privilege.
        assert.strictEqual(update.code, '42501')
        assert.deepStrictEqual(yield* stored(owner, task, target.cursor), after)
      }),
    ),
  )

  it.effect.each([
    ['without a removal event', (_: string) => Effect.void],
    [
      'with a removal event of another cursor',
      (task: string) =>
        Effect.flatMap(comment(task, 'other'), (other) =>
          allowRemoval(task, other.cursor),
        ),
    ],
  ] as const)('refuses %s', ([, allow]) =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const target = yield* comment(task, 'the token is 1234')
        yield* allow(task)
        const before = yield* stored(owner, task, target.cursor)
        const error = yield* Effect.flip(
          removePayloadOf(app, task, target.cursor),
        )
        assert.instanceOf(error, DatabaseError)
        assert.deepStrictEqual(
          yield* stored(owner, task, target.cursor),
          before,
        )
      }),
    ),
  )

  it.effect('refuses a removal event that was removed itself', () =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const target = yield* comment(task, 'the token is 1234')
        const allowing = yield* allowRemoval(task, target.cursor)
        yield* allowRemoval(task, allowing.cursor, 'payload.removed')
        yield* removePayloadOf(app, task, allowing.cursor)
        const before = yield* stored(owner, task, target.cursor)
        const error = yield* Effect.flip(
          removePayloadOf(app, task, target.cursor),
        )
        assert.instanceOf(error, DatabaseError)
        assert.deepStrictEqual(
          yield* stored(owner, task, target.cursor),
          before,
        )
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

// The number of events that the engine writes when it creates a task:
// `task.created`, `stage.entered` and `run.queued`.
const created = 3

// The thread of the task, as a client reads it.
const thread = (task: string) =>
  Effect.flatMap(Database, (database) => readThread(database, task))

// The payload of the newest event of the thread.
const newestPayload = (task: string) =>
  Effect.map(
    thread(task),
    (events) =>
      (events.at(-1)?.payload ?? {}) as Readonly<Record<string, unknown>>,
  )

// The event of a cursor, as a client reads it.
const eventAt = (task: string, cursor: string) =>
  Effect.map(thread(task), (events) => events.find((e) => e.cursor === cursor))

// Removes the payload of the event of a cursor as bob.
const remove = (task: string, cursor: string, reason = 'A secret leaked.') =>
  removePayload(task, cursor, reason, bob).pipe(timed('remove'))

const verify = (task: string) =>
  Effect.flatMap(Database, (database) => verifyThread(database, task))

// The plan, a signal gate, a build, and a check whose `when` reads the
// payload of the gate.
const signalled = `process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Write a short plan.
      result:
        type: object
        required: [plan]
        properties:
          plan: { type: string }
    gate:
      needs: plan
      signal: {}
    implement:
      needs: gate
      run: npm run build
      environment: docker-node
    check:
      needs: implement
      when: task.results.gate.payload.merged
      run: npm test
      environment: docker-node
`

describe('removePayload', () => {
  it.effect(
    'leaves the mark of the removal event, keeps the three hashes and takes the salt away',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task } = yield* createProjectAndTask
          const target = yield* comment(task, 'the token is 1234')
          yield* comment(task, 'after')
          yield* TestClock.adjust('1 minute')
          const reply = yield* remove(task, target.cursor)
          const head = yield* threadHead(yield* Database, task)
          assert.isDefined(head)
          assert.deepStrictEqual(reply, {
            removed: true,
            head,
            prompts: [],
            runs: [],
            emptied: [],
            deleted: { contents: 0, transcripts: [] },
            same: [],
          })
          const { salt: _, ...rest } = target
          assert.deepStrictEqual(yield* eventAt(task, target.cursor), {
            ...rest,
            payload: {
              removed: {
                at: '1970-01-01T00:01:00.000Z',
                by: bob,
                cursor: (yield* thread(task)).at(-1)?.cursor,
              },
            },
          })
          assert.deepStrictEqual(yield* verify(task), {
            fits: true,
            events: created + 3,
          })
        }),
      ),
  )

  it.effect(
    'appends payload.removed with the actor of the caller, the trust level person and the structure',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task } = yield* createProjectAndTask
          const target = yield* comment(task, 'the token is 1234')
          yield* remove(task, target.cursor)
          const events = yield* thread(task)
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
                prompts: [],
                runs: [],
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
          const { task } = yield* createProjectAndTask
          const target = yield* comment(task, 'the token is 1234')
          yield* remove(task, target.cursor)
          const before = yield* owner.query(
            'select * from events order by position',
          )
          assert.deepStrictEqual(yield* remove(task, target.cursor), {
            removed: false,
            code: 'already_removed',
          })
          assert.deepStrictEqual(yield* remove(task, cursorOf(task, 99)), {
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
        const { task } = yield* createProjectAndTask
        const error = yield* Effect.flip(remove(task, 'e1.00000000'))
        assert.instanceOf(error, CursorError)
      }),
    ),
  )

  it.effect(
    'leaves a stored payload hash that a guess of a payload of one word does not give',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task } = yield* createProjectAndTask
          const target = yield* comment(task, 'yes')
          yield* remove(task, target.cursor)
          const event = yield* eventAt(task, target.cursor)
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
const copies = (owner: Statements, id: string) =>
  Effect.gen(function* () {
    const [task] = yield* owner.query(
      'select title, inputs, results, emptied from tasks where id = $1',
      [id],
    )
    const runs = yield* owner.query(
      'select id, result from runs where task = $1 order by id',
      [id],
    )
    return { task, runs }
  })

// The rows of the gates of a task, read as the owner, by gate and entry.
const gateRows = (owner: Statements, id: string) =>
  owner.query(
    `select gate, entry, state, subject, subject_stage, subject_field,
            subject_size, salt, digest
       from gates where task = $1 order by gate, entry`,
    [id],
  )

// The timers of the gates of a task, read as the owner, with their times.
const timers = (owner: Statements, id: string) =>
  Effect.map(
    owner.query(
      `select key, at from background
        where task = $1 and kind = 'expire' order by key`,
      [id],
    ),
    (rows) =>
      rows.map(({ key, at }) => ({ key, at: (at as Date).toISOString() })),
  )

// Appends an event in a change of its own.
const appendOne = <T extends EventType>(task: string, event: NewEvent<T>) =>
  withTask(task, ({ append }) => append(event))

// The events of an attempt of a run of the stage that the task is at:
// started, one message and ended. The end writes the rows of the run and the
// result of the stage as the end of a run does, so that they agree with the
// fold of the thread.
const attempt = (
  task: string,
  run: string,
  number: number,
  ended: PayloadOf<'run.ended'> = { state: 'succeeded', active_ms: 0 },
) =>
  Effect.gen(function* () {
    yield* startAttempt(task, run, number, engine)
    const message = yield* appendOne(task, {
      type: 'agent.message',
      payload: { text: `attempt ${number}` },
      actor: planner,
      trust: 'agent',
      run,
      attempt: number,
    })
    const end = yield* withTask(task, ({ tx, append }) =>
      Effect.gen(function* () {
        // A run that failed keeps no result.
        const result =
          ended.state === 'succeeded' && Object.hasOwn(ended, 'result')
            ? JSON.stringify(ended.result)
            : null
        const [row] = yield* tx.query(
          `update runs set state = $2, result = $3, over = true, holder = null
            where id = $1 returning stage`,
          [run, ended.state, result],
        )
        if (ended.state === 'succeeded') {
          yield* tx.query(
            `update tasks set results = case when $3::jsonb is null
                then results - $2 else results || jsonb_build_object($2, $3::jsonb) end
              where id = $1`,
            [task, row?.stage, result],
          )
        }
        return yield* append({
          type: 'run.ended',
          payload: ended,
          actor: engine,
          run,
          attempt: number,
        })
      }),
    )
    return { message, end }
  })

// Moves the task to a stage as alice, and gives the run that it queued.
const moveTo = (task: string, stage: string) =>
  Effect.andThen(
    moveTask({ task, stage, writer: 'person', actor: alice }),
    queuedRun(task),
  )

// Stores a text and appends an artifact whose document it is. The title
// differs with the text, so two artifacts hold the same content only when
// they hold the same text.
const documentOf = (task: string, text: string) =>
  withTask(task, ({ store, append }) =>
    Effect.flatMap(store(text), (document) =>
      append({
        type: 'artifact.added',
        payload: { title: `The title of: ${text}`, document },
        actor: alice,
      }),
    ),
  )

describe('a removal empties the copies of the state', () => {
  it.effect(
    'of task.created: the title, the body that is not empty, and keeps the rest',
    () =>
      withStore(({ app, owner }) =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const creationRef = '12345678-1234-4123-8123-123456789abc'
          const { id: task } = yield* createTask(
            newTask(project, { creationRef }),
          )
          const evidence = owner.query(
            'select creation_ref, creation_digest from creation_references where task = $1',
            [task],
          )
          const [before] = yield* evidence
          assert.match(String(before?.creation_digest), /^[a-f0-9]{64}$/)
          const { digest } = yield* loadDefinition(app, project, 1)
          const [created] = yield* thread(task)
          const reply = yield* remove(task, created?.cursor ?? '')
          assert.deepEqual(yield* evidence, [
            { creation_ref: creationRef, creation_digest: null },
          ])
          assert.deepEqual(
            yield* tablesHolding(owner, String(before?.creation_digest)),
            [],
          )
          assert.deepStrictEqual(reply.removed && reply.emptied, [
            { what: 'title' },
            { what: 'body' },
          ])
          assert.deepStrictEqual((yield* copies(owner, task)).task, {
            title: '',
            inputs: { body: '', trust: 'person' },
            results: {},
            emptied: [{ what: 'title' }, { what: 'body' }],
          })
          assert.deepStrictEqual((yield* newestPayload(task)).kept, {
            labels: ['agent'],
            needs: [],
            number: 1,
            definition: { version: 1, digest },
            start: 'plan',
          })
        }),
      ),
  )

  it.effect('of task.created leaves an empty body alone', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const { id: task } = yield* createTask(newTask(project, { body: '' }))
        const [created] = yield* thread(task)
        const reply = yield* remove(task, created?.cursor ?? '')
        assert.deepStrictEqual(reply.removed && reply.emptied, [
          { what: 'title' },
        ])
        assert.deepStrictEqual((yield* copies(owner, task)).task?.emptied, [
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
          const { task } = yield* createProjectAndTask
          const result = { plan: 'Add GET /health.' }
          const ended = { state: 'succeeded', active_ms: 0, result } as const
          // Two runs of `plan` and one of `implement`, each with the result.
          const first = yield* queuedRun(task)
          const ends = [(yield* attempt(task, first, 1, ended)).end]
          const second = yield* moveTo(task, 'plan')
          ends.push((yield* attempt(task, second, 1, ended)).end)
          const other = yield* moveTo(task, 'implement')
          ends.push((yield* attempt(task, other, 1, ended)).end)
          const submitted = yield* appendOne(task, {
            type: 'result.submitted',
            payload: { stage: 'plan', result },
            actor: engine,
          })
          const reply = yield* remove(task, submitted.cursor)
          const emptied = [
            { what: 'result', stage: 'plan' },
            ...[first, second]
              .sort()
              .map((run) => ({ what: 'run_result', run }) as const),
          ] as const
          const head = yield* threadHead(yield* Database, task)
          assert.isDefined(head)
          assert.deepStrictEqual(reply, {
            removed: true,
            head,
            prompts: [],
            runs: [],
            emptied,
            deleted: { contents: 0, transcripts: [] },
            same: ends.map(({ cursor }) => ({ cursor, type: 'run.ended' })),
          })
          assert.deepStrictEqual(yield* copies(owner, task), {
            task: {
              title: 'Add a health check',
              inputs: { body: 'GET /health answers 200.', trust: 'person' },
              results: { implement: result },
              emptied,
            },
            runs: [
              { id: first, result: null },
              { id: second, result: null },
              { id: other, result },
            ].sort((a, b) => a.id.localeCompare(b.id)),
          })
          // The ends of the runs of `plan` hold copies that are empty now.
          for (const [index, end] of ends.slice(0, 2).entries()) {
            const again = yield* remove(task, end.cursor)
            assert.deepStrictEqual(again.removed && again.emptied, [])
            assert.deepStrictEqual(
              again.removed && again.same,
              ends
                .slice(index + 1)
                .map(({ cursor }) => ({ cursor, type: 'run.ended' })),
            )
          }
        }),
      ),
  )

  it.effect(
    'of a result: the subject and the salt of each gate that holds it, and the timer of such an open gate is due at once',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const secret = '[REDACTED:sk-secret] is the plan'
          const { project } = yield* applyFiles(yield* fixtureFiles)
          const { id: task } = yield* createTask(newTask(project))
          // The first plan opens the gate, and the move closes it. The next
          // plan opens it at the next entry with another subject.
          const earlier = { plan: 'Add GET /health.' }
          yield* succeed(task, earlier)
          yield* moveTask({
            task,
            stage: 'plan',
            comment: 'Write it again.',
            writer: 'person',
            actor: alice,
          })
          const second = yield* queuedRun(task)
          yield* succeed(task, { plan: secret })
          const before = yield* gateRows(owner, task)
          yield* TestClock.adjust('1 hour')
          const end = (yield* thread(task)).find(
            ({ type, run }) => type === 'run.ended' && run === second,
          )
          const reply = yield* remove(task, end?.cursor ?? '')
          const emptied = [
            { what: 'result', stage: 'plan' },
            { what: 'run_result', run: second },
            { what: 'gate_subject', gate: 'plan_approval', entry: 2 },
          ] as const
          assert.deepStrictEqual(reply.removed && reply.emptied, emptied)
          assert.deepStrictEqual((yield* copies(owner, task)).task?.emptied, [
            ...emptied,
          ])
          // The subject is gone, and the structure of the gate stays.
          const after = yield* gateRows(owner, task)
          const structure = (rows: typeof after) =>
            rows.map(({ subject: _, salt: __, ...rest }) => rest)
          assert.deepStrictEqual(structure(after), structure(before))
          assert.deepStrictEqual(
            after.map(({ subject }) => subject),
            [earlier, null],
          )
          // The salt goes with the subject, so nothing is left that a guess
          // of the subject can be hashed with. The closed gate keeps its own.
          const [keptSalt, emptiedSalt] = before.map(({ salt }) => String(salt))
          assert.match(emptiedSalt ?? '', /^[0-9a-f]{32}$/u)
          assert.deepStrictEqual(
            after.map(({ salt }) => salt),
            [keptSalt, null],
          )
          assert.deepStrictEqual(
            yield* tablesHolding(owner, emptiedSalt ?? ''),
            [],
          )
          // The move deleted the timer of the closed gate.
          assert.deepStrictEqual(yield* timers(owner, task), [
            { key: 'plan_approval:2', at: '1970-01-01T01:00:00.000Z' },
          ])
          // The agent handed the result in with result.submitted, which
          // holds the same text.
          const submitted = (yield* thread(task)).find(
            ({ type, run }) => type === 'result.submitted' && run === second,
          )
          yield* remove(task, submitted?.cursor ?? '')
          assert.deepStrictEqual(yield* tablesHolding(owner, secret), [])
        }),
      ),
  )

  it.effect(
    'of a result: the subject of a gate that names one field of it',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(`process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Write a short plan.
      result:
        type: object
        required: [plan]
        properties:
          plan: { type: string }
          steps: { type: integer }
    plan_approval:
      needs: plan
      approval: { who: approver, subject: task.results.plan.plan }
`)
          const { id: task } = yield* createTask(newTask(project))
          const run = yield* queuedRun(task)
          yield* succeed(task, { plan: 'Add GET /health.', steps: 2 })
          const end = (yield* thread(task)).find(
            (event) => event.type === 'run.ended' && event.run === run,
          )
          const reply = yield* remove(task, end?.cursor ?? '')
          assert.deepStrictEqual(reply.removed && reply.emptied, [
            { what: 'result', stage: 'plan' },
            { what: 'run_result', run },
            { what: 'gate_subject', gate: 'plan_approval', entry: 1 },
          ])
          assert.deepInclude((yield* gateRows(owner, task))[0], {
            subject: null,
            subject_field: 'plan',
            salt: null,
          })
        }),
      ),
  )

  it.effect(
    'of a comment: the steering message that holds it, and the transcripts of the run that was handed it',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const secret = '[REDACTED:sk-secret]'
          const { project } = yield* applyProcess(chain)
          // `handed` gets its messages with a heartbeat, `waiting` does not.
          const handed = yield* createTask(newTask(project))
          const first = yield* claimed
          const waiting = yield* createTask(newTask(project))
          const second = yield* claimed
          const cursors = new Map<string, string>()
          for (const { id: task } of [handed, waiting]) {
            const run = task === handed.id ? first.run : second.run
            const held = yield* comment(task, secret)
            cursors.set(task, held.cursor)
            yield* steer(owner, {
              task,
              run,
              number: 1,
              kind: 'comment',
              text: `Comment from alice: ${secret}`,
              events: [held.cursor],
            })
            yield* steer(owner, {
              task,
              run,
              number: 2,
              kind: 'comment',
              text: 'Comment from alice: hi',
            })
          }
          yield* heartbeat({
            attempts: [{ run: first.run, attempt: 1, activeMs: 0 }],
          })
          const one = yield* remove(handed.id, cursors.get(handed.id) ?? '')
          assert.deepStrictEqual(one.removed && one.emptied, [
            { what: 'message', run: first.run, number: 1 },
          ])
          assert.deepStrictEqual(one.removed && one.deleted.transcripts, [
            { run: first.run, attempt: 1 },
          ])
          // The run that was handed the message read it.
          assert.deepStrictEqual((yield* newestPayload(handed.id)).runs, [
            first.run,
          ])
          const two = yield* remove(waiting.id, cursors.get(waiting.id) ?? '')
          assert.deepStrictEqual(two.removed && two.emptied, [
            { what: 'message', run: second.run, number: 1 },
          ])
          assert.deepStrictEqual(two.removed && two.deleted.transcripts, [])
          assert.deepStrictEqual((yield* newestPayload(waiting.id)).runs, [])
          // Why each task by name: `steer` leaves both out of the check of
          // the fold when the database is dropped.
          for (const { id } of [handed, waiting]) {
            assert.deepStrictEqual(yield* driftOfTask(owner, id), [])
          }
          for (const run of [first.run, second.run]) {
            assert.deepStrictEqual(
              yield* owner.query(
                'select number, text from steering where run = $1 order by number',
                [run],
              ),
              [
                { number: 1, text: '' },
                { number: 2, text: 'Comment from alice: hi' },
              ],
            )
          }
          const [task] = yield* owner.query(
            'select emptied from tasks where id = $1',
            [handed.id],
          )
          assert.deepStrictEqual(task?.emptied, [
            { what: 'message', run: first.run, number: 1 },
          ])
          assert.deepStrictEqual(yield* tablesHolding(owner, secret), [])
        }),
      ),
  )

  it.effect('leaves alone a copy that holds another value by now', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        const { task: id } = yield* createProjectAndTask
        const run = yield* queuedRun(id)
        yield* attempt(id, run, 1, {
          state: 'succeeded',
          active_ms: 0,
          result: 'later',
        })
        const submitted = yield* appendOne(id, {
          type: 'result.submitted',
          payload: { stage: 'plan', result: 'first' },
          actor: engine,
        })
        const reply = yield* remove(id, submitted.cursor)
        assert.deepStrictEqual(reply.removed && reply.emptied, [])
        const { task, runs } = yield* copies(owner, id)
        assert.deepStrictEqual(task?.results, { plan: 'later' })
        assert.deepStrictEqual(task?.emptied, [])
        assert.deepStrictEqual(runs, [{ id: run, result: 'later' }])
      }),
    ),
  )

  it.effect(
    'of an event that a run wrote: gives up every stored transcript of that run',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { task } = yield* createProjectAndTask
          const run = yield* queuedRun(task)
          yield* attempt(task, run, 1)
          const { message } = yield* attempt(task, run, 2)
          const secondRun = yield* moveTo(task, 'plan')
          yield* attempt(task, secondRun, 1)
          yield* owner.query(
            `update transcripts set state = 'deleted'
              where run = $1 and attempt = 1`,
            [run],
          )
          const before = (yield* thread(task)).length
          const reply = yield* remove(task, message.cursor)
          assert.deepStrictEqual(reply.removed && reply.deleted, {
            contents: 0,
            transcripts: [{ run, attempt: 2 }],
          })
          assert.deepStrictEqual(
            yield* owner.query(
              'select run, attempt, state from transcripts order by run, attempt',
            ),
            [
              { run, attempt: 1, state: 'deleted' },
              { run, attempt: 2, state: 'unwanted' },
              { run: secondRun, attempt: 1, state: 'stored' },
            ].sort((a, b) => a.run.localeCompare(b.run)),
          )
          assert.deepStrictEqual((yield* newestPayload(task)).deleted, {
            contents: 0,
            transcripts: [{ run, attempt: 2 }],
          })
          assert.deepStrictEqual(yield* verify(task), {
            fits: true,
            events: before + 1,
          })
        }),
      ),
  )
})

type Members = Readonly<Record<string, unknown>>

describe('a removal deletes stored content', () => {
  it.effect('that only the removed payload referred to, and counts it', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const shared = yield* documentOf(task, 'a plan that two events hold')
        const other = yield* documentOf(task, 'a plan that two events hold')
        const alone = yield* documentOf(task, 'a plan of its own')
        const contentRows = owner.query(
          'select text from contents order by text',
        )

        const first = yield* remove(task, shared.cursor)
        assert.deepStrictEqual(first.removed && first.deleted.contents, 0)
        assert.deepStrictEqual(first.removed && first.same, [
          { cursor: other.cursor, type: 'artifact.added' },
        ])
        assert.deepStrictEqual(yield* contentRows, [
          { text: 'a plan of its own' },
          { text: 'a plan that two events hold' },
        ])

        const second = yield* remove(task, other.cursor)
        assert.deepStrictEqual(second.removed && second.deleted.contents, 1)
        const third = yield* remove(task, alone.cursor)
        assert.deepStrictEqual(third.removed && third.deleted.contents, 1)
        assert.deepStrictEqual(yield* contentRows, [])
        assert.deepStrictEqual(yield* verify(task), {
          fits: true,
          events: created + 6,
        })
      }),
    ),
  )

  it.effect(
    'and names an event that refers to the same content inside a result',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task } = yield* createProjectAndTask
          const plan = 'a plan that a result and an artifact hold'
          const artifact = yield* documentOf(task, plan)
          const submitted = yield* withTask(task, ({ store, append }) =>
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
          yield* comment(task, 'another text')
          const first = yield* remove(task, artifact.cursor)
          assert.deepStrictEqual(first.removed && first.same, [
            { cursor: submitted.cursor, type: 'result.submitted' },
          ])
          assert.deepStrictEqual(first.removed && first.deleted.contents, 0)
          const second = yield* remove(task, submitted.cursor)
          assert.deepStrictEqual(second.removed && second.same, [])
          assert.deepStrictEqual(second.removed && second.deleted.contents, 1)
          assert.deepStrictEqual(yield* verify(task), {
            fits: true,
            events: created + 5,
          })
        }),
      ),
  )

  // Why: output of an agent that repeats a text word for word holds the
  // same content, and an owner who follows `same` must reach it.
  it.effect(
    'and names a stream event that holds the same text, and no other one',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task } = yield* createProjectAndTask
          const secret = 'the token is 1234'
          const held = yield* comment(task, secret)
          const run = yield* queuedRun(task)
          const { message } = yield* attempt(task, run, 1)
          yield* startAttempt(task, run, 2, engine)
          const repeated = yield* appendOne(task, {
            type: 'agent.message',
            payload: { text: secret },
            actor: planner,
            trust: 'agent',
            run,
            attempt: 2,
          })
          const again = yield* comment(task, secret)
          const reply = yield* remove(task, held.cursor)
          // In the order of the thread, and without the other message.
          assert.deepStrictEqual(reply.removed && reply.same, [
            { cursor: repeated.cursor, type: 'agent.message' },
            { cursor: again.cursor, type: 'comment.added' },
          ])
          assert.notStrictEqual(message.cursor, repeated.cursor)
          const second = yield* remove(task, repeated.cursor)
          assert.deepStrictEqual(second.removed && second.same, [
            { cursor: again.cursor, type: 'comment.added' },
          ])
        }),
      ),
  )

  it.effect(
    'of gate.answered: the note of the gate, and keeps the answer',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const note = 'The plan leaks [REDACTED:sk-secret].'
          const { project } = yield* applyFiles(yield* fixtureFiles)
          const { id: task } = yield* createTask(newTask(project))
          yield* succeed(task, { plan: 'Add GET /health.' })
          yield* reject(task, 'plan_approval', note)
          const answered = (yield* thread(task)).find(
            ({ type }) => type === 'gate.answered',
          )
          const reply = yield* remove(task, answered?.cursor ?? '')
          assert.deepStrictEqual(reply.removed && reply.emptied, [
            { what: 'gate_answer', gate: 'plan_approval', entry: 1 },
          ])
          const [row] = yield* owner.query(
            `select state, note, answered_by from gates
              where task = $1 and gate = 'plan_approval' and entry = 1`,
            [task],
          )
          assert.deepStrictEqual(row, {
            state: 'rejected',
            note: null,
            answered_by: alice,
          })
          assert.deepStrictEqual(yield* tablesHolding(owner, note), [])
        }),
      ),
  )

  it.effect(
    'of gate.answered at a signal gate: the payload of the gate and its copy in the results, and a later read needs a decision',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const secret = 'merged with [REDACTED:sk-secret]'
          const { project } = yield* applyProcess(signalled)
          const { id: task } = yield* createTask(newTask(project))
          yield* succeed(task, { plan: 'Add GET /health.' })
          yield* signal(task, 'gate', { merged: true, note: secret })
          const answered = (yield* thread(task)).find(
            ({ type }) => type === 'gate.answered',
          )
          const reply = yield* remove(task, answered?.cursor ?? '')
          const emptied = [
            { what: 'result', stage: 'gate' },
            { what: 'gate_answer', gate: 'gate', entry: 1 },
          ] as const
          assert.deepStrictEqual(reply.removed && reply.emptied, emptied)
          const [row] = yield* owner.query(
            `select state, payload, answered_by from gates
              where task = $1 and gate = 'gate' and entry = 1`,
            [task],
          )
          assert.deepStrictEqual(row, {
            state: 'received',
            payload: null,
            answered_by: alice,
          })
          const { task: copy } = yield* copies(owner, task)
          assert.notProperty(copy?.results, 'gate')
          assert.deepStrictEqual(copy?.emptied, [...emptied])
          assert.deepStrictEqual(yield* tablesHolding(owner, secret), [])
          // The `when` of check reads the removed payload. Why an action
          // before it: the claim of an agent run whose prompt would hold the
          // removed payload stops before any `when` is read.
          yield* succeed(task, { ok: true, exit_code: 0 })
          const [after] = yield* owner.query(
            'select state, reason from tasks where id = $1',
            [task],
          )
          assert.deepStrictEqual(after, {
            state: 'needs_decision',
            reason: 'expression_error',
          })
          const condition = (yield* thread(task)).findLast(
            ({ type }) => type === 'condition.evaluated',
          )
          assert.deepInclude(condition?.payload, {
            stage: 'check',
            fault:
              'the result of the stage "gate" was removed; a move of the task decides how it goes on',
          })
        }),
      ),
  )

  it.effect(
    'of gate.answered at a signal gate: a payload of null, which the row holds as JSON null',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(signalled)
          const { id: task } = yield* createTask(newTask(project))
          yield* succeed(task, { plan: 'Add GET /health.' })
          yield* signal(task, 'gate', null)
          const answered = (yield* thread(task)).find(
            ({ type }) => type === 'gate.answered',
          )
          const reply = yield* remove(task, answered?.cursor ?? '')
          assert.deepStrictEqual(reply.removed && reply.emptied, [
            { what: 'result', stage: 'gate' },
            { what: 'gate_answer', gate: 'gate', entry: 1 },
          ])
          const [row] = yield* owner.query(
            `select payload is null as emptied from gates
              where task = $1 and gate = 'gate' and entry = 1`,
            [task],
          )
          assert.deepStrictEqual(row, { emptied: true })
          assert.notProperty((yield* copies(owner, task)).task?.results, 'gate')
        }),
      ),
  )

  it.effect(
    'of gate.answered at a signal gate: the subject of an approval that holds the payload, whose timer is due at once',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const secret = 'merged with [REDACTED:sk-secret]'
          const { project } = yield* applyProcess(`process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Write a short plan.
      result:
        type: object
        required: [plan]
        properties:
          plan: { type: string }
    gate:
      needs: plan
      signal: {}
    approve:
      needs: gate
      approval: { who: approver }
`)
          const { id: task } = yield* createTask(newTask(project))
          yield* succeed(task, { plan: 'Add GET /health.' })
          yield* signal(task, 'gate', { note: secret })
          assert.deepInclude((yield* gateRows(owner, task))[0], {
            gate: 'approve',
            subject: { payload: { note: secret } },
          })
          yield* TestClock.adjust('1 hour')
          const answered = (yield* thread(task)).find(
            ({ type }) => type === 'gate.answered',
          )
          const reply = yield* remove(task, answered?.cursor ?? '')
          assert.deepStrictEqual(reply.removed && reply.emptied, [
            { what: 'result', stage: 'gate' },
            { what: 'gate_subject', gate: 'approve', entry: 1 },
            { what: 'gate_answer', gate: 'gate', entry: 1 },
          ])
          assert.deepInclude((yield* gateRows(owner, task))[0], {
            gate: 'approve',
            subject: null,
            salt: null,
          })
          assert.deepStrictEqual(yield* timers(owner, task), [
            { key: 'approve:1', at: '1970-01-01T01:00:00.000Z' },
          ])
          assert.deepStrictEqual(yield* tablesHolding(owner, secret), [])
        }),
      ),
  )

  it.effect(
    'of a result: the subject of a gate that was answered, and no timer',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const secret = 'Add GET /health with [REDACTED:sk-secret].'
          const { project } = yield* applyFiles(yield* fixtureFiles)
          const { id: task } = yield* createTask(newTask(project))
          const run = yield* queuedRun(task)
          yield* succeed(task, { plan: secret })
          yield* approve(task, 'plan_approval')
          const end = (yield* thread(task)).find(
            (event) => event.type === 'run.ended' && event.run === run,
          )
          const reply = yield* remove(task, end?.cursor ?? '')
          assert.deepStrictEqual(reply.removed && reply.emptied, [
            { what: 'result', stage: 'plan' },
            { what: 'run_result', run },
            { what: 'gate_subject', gate: 'plan_approval', entry: 1 },
          ])
          assert.deepInclude((yield* gateRows(owner, task))[0], {
            state: 'approved',
            subject: null,
            salt: null,
          })
          assert.deepStrictEqual(yield* timers(owner, task), [])
          const submitted = (yield* thread(task)).find(
            ({ type, run: of }) => type === 'result.submitted' && of === run,
          )
          yield* remove(task, submitted?.cursor ?? '')
          assert.deepStrictEqual(yield* tablesHolding(owner, secret), [])
        }),
      ),
  )

  it.effect(
    'of gate.refused: the digest that the caller sent, and empties nothing of the refusals',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const sent = 'not a digest but [REDACTED:sk-secret]'
          const { project } = yield* applyFiles(yield* fixtureFiles)
          const { id: task } = yield* createTask(newTask(project))
          yield* succeed(task, { plan: 'Add GET /health.' })
          yield* decideGate({
            task,
            gate: 'plan_approval',
            decision: 'approved',
            digest: sent,
            writer: 'person',
            actor: alice,
            board: 'api',
            shown: 'client',
          })
          const refused = (yield* thread(task)).find(
            ({ type }) => type === 'gate.refused',
          )
          assert.deepInclude(refused?.payload as object, { digest: sent })
          const reply = yield* remove(task, refused?.cursor ?? '')
          assert.deepStrictEqual(reply.removed && reply.emptied, [])
          assert.deepStrictEqual(
            yield* owner.query(
              'select gate, entry, person, count from refusals where task = $1',
              [task],
            ),
            [{ gate: 'plan_approval', entry: 1, person: 'alice', count: 1 }],
          )
          assert.deepStrictEqual(yield* tablesHolding(owner, sent), [])
        }),
      ),
  )

  it.effect(
    'and after every event that held a text is removed, no table holds it',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const secret = 'sk-0f3a9c2e7b1d'
          const { project } = yield* applyProcess(chain)
          const { id: task } = yield* createTask(
            newTask(project, { title: secret, body: secret }),
          )
          const [created] = yield* thread(task)
          const run = yield* queuedRun(task)
          const held = yield* comment(task, secret)
          yield* steer(owner, {
            task,
            run,
            number: 1,
            kind: 'comment',
            text: `Comment from alice: ${secret}`,
            events: [held.cursor],
          })
          assert.include(yield* tablesHolding(owner, secret), 'steering')
          const document = yield* documentOf(task, secret)
          const { message, end } = yield* attempt(task, run, 1, {
            state: 'succeeded',
            active_ms: 0,
            result: secret,
          })
          const submitted = yield* appendOne(task, {
            type: 'result.submitted',
            payload: { stage: 'plan', result: secret },
            actor: engine,
          })

          // The task.created, the stream event, and each event that a
          // removal names in `same`.
          const named = new Set<string>()
          const queue = [created?.cursor, message.cursor]
          for (let next = queue.shift(); next; next = queue.shift()) {
            const reply = yield* remove(task, next, 'A secret leaked.')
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

describe('a removal of follow_up.added', () => {
  it.effect(
    'leaves its key in no table, also not as a digest, and frees the key',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const secret = 'key-[REDACTED:sk-secret]'
          const { task } = yield* createProjectAndTask
          const attempt = yield* claimed
          const followUp = {
            key: secret,
            title: 'Rotate it',
            reason: 'Leaked.',
          }
          const reply = yield* call(attempt, 'add_follow_up', followUp)
          const added = (yield* readThread(yield* Database, task)).find(
            ({ type }) => type === 'follow_up.added',
          )
          yield* removePayload(task, added?.cursor ?? '', 'A secret.', alice)
          assert.deepStrictEqual(yield* tablesHolding(owner, secret), [])
          // The key is free: a call with it records a new follow-up.
          const before = (yield* readThread(yield* Database, task)).length
          assert.deepStrictEqual(
            yield* call(attempt, 'add_follow_up', followUp),
            reply,
          )
          const thread = yield* readThread(yield* Database, task)
          assert.strictEqual(thread.length, before + 1)
          assert.deepInclude(thread.at(-1), {
            type: 'follow_up.added',
            payload: { ...followUp, stage: 'plan' },
          })
        }),
      ),
  )
})

describe('a removal of artifact.added with a file', () => {
  it.effect(
    'removing an omitted catalogue entry keeps the prompt until a listed file goes',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { task } = yield* createProjectAndTask
          const first = yield* claimed
          const { run } = first
          const original = (yield* newestOf(task, 'run.spec'))
            ?.payload as PayloadOf<'run.spec'>
          if (original.kind !== 'agent') assert.fail('Expected an agent spec')
          yield* giveBack({ run, attempt: first.attempt, activeMs: 0 })
          const attempt = 2
          const attach = (path: string) =>
            withTask(task, ({ append }) =>
              append({
                type: 'artifact.added',
                actor: alice,
                payload: {
                  stage: 'plan',
                  path,
                  size: 2,
                  digest: 'c'.repeat(64),
                },
              }),
            )
          const listed = yield* attach('shown.bin')
          const omitted = yield* attach('hidden.bin')
          yield* startAttempt(task, run, attempt, undefined, [omitted.cursor])
          const { prompt, files } = yield* withTask(task, ({ append, store }) =>
            Effect.gen(function* () {
              const prompt = yield* store('shown.bin', { salted: true })
              const files = yield* store('shown.bin hidden.bin', {
                salted: true,
              })
              yield* append({
                type: 'run.spec',
                run,
                attempt,
                actor: alice,
                payload: {
                  ...original,
                  prompt,
                  files,
                  events: [listed.cursor, omitted.cursor],
                },
              })
              return { prompt, files }
            }),
          )
          yield* remove(task, omitted.cursor)
          assert.deepInclude(yield* newestPayload(task), {
            runs: [run],
            prompts: [],
            deleted: { contents: 1, transcripts: [{ run, attempt }] },
          })
          assert.strictEqual(yield* transcriptOf(owner, first), 'stored')
          const db = yield* Database
          assert.isTrue(
            yield* Effect.isFailure(readContent(db, task, files.digest)),
          )
          assert.strictEqual(
            yield* readContent(db, task, prompt.digest),
            'shown.bin',
          )
          assert.deepStrictEqual(yield* tablesHolding(owner, 'hidden.bin'), [])
          yield* remove(task, listed.cursor)
          assert.deepInclude(yield* newestPayload(task), {
            runs: [run],
            prompts: [{ run, attempt }],
            deleted: { contents: 1, transcripts: [] },
          })
          assert.deepStrictEqual(yield* tablesHolding(owner, 'shown.bin'), [])
        }),
      ),
  )

  it.effect(
    'keeps the handoff of each attempt after a shared catalogue is gone',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(`process:
  start: record
  stages:
    record:
      run: record
      environment: docker-node
      artifacts: [{ file: left.bin }, { file: right.bin }]
    check:
      needs: record
      run: check
      environment: docker-node
      files: [left.bin]
    review:
      needs: check
      agent: planner
      prompt: Review the recording.
      files: [right.bin]
`)
          const { id: task } = yield* createTask(newTask(project))
          const blobs = memoryBlobs()
          const digest = yield* blobs.put(
            task,
            Stream.succeed(Uint8Array.of(42)),
          )
          const left = { path: 'left.bin', size: 1, digest }
          const right = { ...left, path: 'right.bin' }
          const producer = yield* claimed
          const success = {
            state: 'succeeded',
            result: { ok: true, exit_code: 0 },
          } as const
          yield* report(producer, { ...success, files: [left, right] })
          const check = yield* claimed
          yield* report(check, success)
          const review = yield* claimed
          yield* giveBack({
            run: review.run,
            attempt: review.attempt,
            activeMs: 0,
          })
          const retry = yield* claimed
          const db = yield* Database
          const events = yield* thread(task)
          const [a, b] = events
            .filter((e) => e.type === 'artifact.added')
            .map((e) => e.cursor)
          assert.isDefined(a)
          assert.isDefined(b)
          const specs = events.filter((e) => e.type === 'run.spec').slice(1)
          const references: string[] = []
          for (const e of specs) {
            const spec = e.payload as PayloadOf<'run.spec'>
            assert.isDefined(spec.files)
            assert.includeMembers([...(spec.events ?? [])], [a, b])
            const text = yield* readContent(db, task, spec.files.digest)
            assert.notStrictEqual(spec.files.digest, sha256(text))
            const { catalogue, files } = JSON.parse(text)
            const action = spec.kind === 'action'
            assert.deepStrictEqual(files, [action ? left : right])
            assert.deepStrictEqual(
              catalogue,
              [left, right].map(({ path, size }, i) => ({
                path,
                size,
                cursor: [a, b][i],
                stage: 'record',
                trust: 'external',
                available: action === (i === 0),
              })),
            )
            references.push(spec.files.digest)
            if (spec.kind === 'agent') references.push(spec.prompt.digest)
          }
          assert.strictEqual(new Set(references).size, 5)
          const readers = [check.run, review.run].sort()
          const attempts = [check, review, retry].map(({ run, attempt }) => ({
            run,
            attempt,
          }))
          yield* remove(task, a)
          assert.deepInclude(yield* newestPayload(task), {
            runs: readers,
            prompts: attempts.slice(1),
            deleted: {
              contents: 5,
              transcripts: [...attempts].sort((x, y) =>
                x.run < y.run
                  ? -1
                  : x.run === y.run
                    ? x.attempt - y.attempt
                    : 1,
              ),
            },
          })
          for (const ref of references)
            assert.strictEqual(
              (yield* Effect.flip(readContent(db, task, ref)))._tag,
              'NotFoundError',
            )
          for (const attempt of attempts)
            assert.strictEqual(yield* transcriptOf(owner, attempt), 'unwanted')
          assert.strictEqual(yield* transcriptOf(owner, producer), 'stored')
          const { deleteFileStep } = yield* fileActions
          assert.isFalse(yield* deleteFileStep(blobs.delete))
          assert.isDefined(yield* blobs.read(task, digest))
          yield* remove(task, b)
          assert.deepInclude(yield* newestPayload(task), {
            runs: readers,
            prompts: [],
            deleted: { contents: 0, transcripts: [] },
          })
          const history = withStructure(yield* thread(task))
          assert.deepStrictEqual(
            history
              .filter((e) => e.type === 'run.started')
              .map((e) => [
                e.run,
                e.attempt,
                (e.payload as PayloadOf<'run.started'>).handoff,
              ]),
            [
              [producer.run, 1, undefined],
              [check.run, 1, [a]],
              [review.run, 1, [b]],
              [review.run, 2, [b]],
            ],
          )
          assert.deepStrictEqual(yield* tablesHolding(owner, digest), [
            'background',
          ])
          assert.isTrue(yield* deleteFileStep(blobs.delete))
          assert.isUndefined(yield* blobs.read(task, digest))
          assert.deepStrictEqual(yield* tablesHolding(owner, digest), [])
          assert.isTrue((yield* verify(task)).fits)
          assert.deepStrictEqual(yield* driftOfTask(owner, task), [])
        }),
      ),
  )

  const keptFile = Effect.gen(function* () {
    const { task } = yield* createProjectAndTask
    const attempt = yield* claimed
    const blobs = memoryBlobs()
    const digest = yield* blobs.put(task, Stream.succeed(Uint8Array.of(1)))
    const attach = (path: string) =>
      Effect.gen(function* () {
        yield* callTool({
          ...attempt,
          id: path,
          tool: 'add_artifact',
          arguments: { path },
          file: { digest, size: 1 },
        })
        const file = (yield* readThread(yield* Database, task)).findLast(
          (e) => e.type === 'artifact.added',
        )
        return String(file?.cursor)
      })
    const first = yield* attach('a')
    const remove = (cursor: string) =>
      removePayload(task, cursor, 'Private.', alice)
    return { task, blobs, digest, first, attach, remove }
  })

  it.effect('does not lose a publication racing a delete after its check', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, blobs, digest, first, attach, remove } = yield* keptFile
        yield* remove(first)
        const { publish, deleteFileStep } = yield* fileActions
        const checked = yield* Deferred.make<void>()
        const resume = yield* Deferred.make<void>()
        const worker = yield* Effect.forkChild(
          deleteFileStep((id, key) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(checked, undefined)
              yield* Deferred.await(resume)
              yield* blobs.delete(id, key)
            }),
          ),
        )
        yield* Deferred.await(checked)
        const writer = yield* Effect.forkChild(
          Effect.scoped(
            Effect.gen(function* () {
              yield* publish(task, blobs.delete)
              yield* blobs.put(task, Stream.succeed(Uint8Array.of(1)))
              yield* attach('next')
            }),
          ),
          { startImmediately: true },
        )
        yield* Deferred.succeed(resume, undefined)
        yield* Fiber.join(worker)
        yield* Fiber.join(writer)
        assert.isDefined(yield* blobs.read(task, digest))
      }),
    ),
  )

  it.effect(
    'counts a failed delete, backs off and reports the fault without its message',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { task, first, remove, attach, blobs, digest } = yield* keptFile
          const { deleteFileStep } = yield* fileActions
          yield* remove(first)
          const fail = deleteFileStep(() =>
            Effect.die(new Error('private path')),
          )
          for (let i = 0; i < 8; i++) {
            if (i > 0) {
              yield* /* virtual timer: just before the next deletion retry */ TestClock.adjust(
                5000 * 2 ** (i - 1) - 1,
              )
              assert.isFalse(yield* fail)
              yield* /* virtual timer: reach the retry deadline */ TestClock.adjust(
                1,
              )
            }
            assert.isTrue(yield* fail)
            assert.isFalse(yield* fail)
          }
          const events = yield* readThread(yield* Database, task)
          assert.deepStrictEqual(events.at(-1)?.payload, {
            kind: 'delete_file',
            attempts: 8,
            fault: 'Error',
          })
          yield* TestClock.adjust('1 hour')
          assert.isFalse(yield* fail)
          // A fresh removal must leave no digest in the failed row either.
          yield* remove(yield* attach('again'))
          assert.isTrue(yield* deleteFileStep(blobs.delete))
          assert.deepStrictEqual(yield* tablesHolding(owner, digest), [])
        }),
      ),
  )

  it.effect(
    'keeps shared bytes and drops a pending delete when a new file needs them',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, blobs, digest, first, attach, remove } = yield* keptFile
          const { deleteFileStep } = yield* fileActions
          const second = yield* attach('b')
          yield* remove(first)
          assert.isFalse(yield* deleteFileStep(blobs.delete))
          yield* remove(second)
          const third = yield* attach('c')
          yield* deleteFileStep(blobs.delete)
          assert.isDefined(yield* blobs.read(task, digest))
          assert.isFalse(yield* deleteFileStep(blobs.delete))
          yield* remove(third)
          assert.isTrue(yield* deleteFileStep(blobs.delete))
          assert.isUndefined(yield* blobs.read(task, digest))
        }),
      ),
  )

  it.effect(
    'leaves its path, its title and its digest in no table, and keeps its size, its stage and the file that it replaced',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const path = 'out/[REDACTED:sk-secret].txt'
          const title = 'The key [REDACTED:sk-secret]'
          const { project } = yield* applyProcess(`process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Prepare the files.
    review:
      needs: plan
      approval: { who: owner, files: ['out/**'] }
`)
          const { id: task } = yield* createTask(newTask(project))
          const blobs = memoryBlobs()
          const { deleteFileStep } = yield* fileActions
          const digest = yield* blobs.put(
            task,
            Stream.succeed(new TextEncoder().encode('private')),
          )
          const attempt = yield* claimed
          const attach = (id: string, file: { digest: string; size: number }) =>
            callTool({
              ...attempt,
              id,
              tool: 'add_artifact',
              arguments: { path, title },
              file,
            })
          yield* attach('first', { digest: 'a'.repeat(64), size: 1 })
          yield* attach('second', { digest, size: 7 })
          yield* giveBack({
            run: attempt.run,
            attempt: attempt.attempt,
            activeMs: 0,
          })
          const reader = yield* claimed
          assert.deepStrictEqual(reader.spec.files, [{ path, digest, size: 7 }])
          yield* submit(reader, {})
          yield* report(reader, { state: 'succeeded' })
          for (const text of [path, digest]) {
            assert.include(yield* tablesHolding(owner, text), 'gates', text)
          }
          assert.include(yield* tablesHolding(owner, digest), 'contents')
          const thread = yield* readThread(yield* Database, task)
          const [first, second] = thread.filter(
            ({ type }) => type === 'artifact.added',
          )
          for (const text of [path, title, digest]) {
            assert.include(yield* tablesHolding(owner, text), 'events', text)
          }
          yield* removePayload(task, second?.cursor ?? '', 'A secret.', alice)
          assert.isDefined(yield* blobs.read(task, digest))
          assert.isTrue(yield* deleteFileStep(blobs.delete))
          assert.isUndefined(yield* blobs.read(task, digest))
          assert.isFalse(yield* deleteFileStep(blobs.delete))
          assert.deepStrictEqual(yield* tablesHolding(owner, digest), [])
          // The file that it replaced holds the same path and title.
          yield* removePayload(task, first?.cursor ?? '', 'A secret.', alice)
          for (const text of [path, title]) {
            assert.deepStrictEqual(yield* tablesHolding(owner, text), [], text)
          }
          const removed = withStructure(
            yield* readThread(yield* Database, task),
          ).find(({ cursor }) => cursor === second?.cursor)
          assert.deepInclude(removed?.payload, {
            size: 7,
            stage: 'plan',
            replaces: first?.cursor,
          })
        }),
      ),
  )
})

describe('a removal of memory.recorded', () => {
  it.effect(
    'empties its key and its text, leaves them in no table, and keeps its stage and the memory that it replaced',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const key = 'deploy-key-of-alice-7f3a'
          const text = 'The deploy key of alice is q8v2-k41m-zz07'
          const { task } = yield* createProjectAndTask
          const attempt = yield* claimed
          yield* call(attempt, 'remember', { key, text: 'A first one.' })
          yield* call(attempt, 'remember', { key, text })
          const [first, second] = (yield* readThread(
            yield* Database,
            task,
          )).filter(({ type }) => type === 'memory.recorded')
          yield* removePayload(task, second?.cursor ?? '', 'A secret.', alice)
          assert.deepStrictEqual(yield* tablesHolding(owner, text), [])
          const removed = (yield* readThread(yield* Database, task)).findLast(
            ({ type }) => type === 'payload.removed',
          )
          assert.deepStrictEqual(
            (removed?.payload as { kept?: unknown } | undefined)?.kept,
            { stage: 'plan', replaces: first?.cursor },
          )
          yield* removePayload(task, first?.cursor ?? '', 'A secret.', alice)
          assert.deepStrictEqual(yield* tablesHolding(owner, key), [])
        }),
      ),
  )
})

describe('a removal of question.asked', () => {
  it.effect(
    'empties the text of the question in the table of questions, lists the copy, and keeps the number, the run, the state and the people whom it names',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const secret = 'Is [REDACTED:sk-secret] the key?'
          const { task } = yield* createProjectAndTask
          const attempt = yield* claimed
          yield* call(attempt, 'ask', {
            questions: [{ text: 'Which port?' }, { text: secret, to: ['bob'] }],
          })
          assert.deepStrictEqual(yield* tablesHolding(owner, secret), [
            'events',
            'questions',
          ])
          const asked = (yield* readThread(yield* Database, task)).findLast(
            ({ type }) => type === 'question.asked',
          )
          const reply = yield* removePayload(
            task,
            asked?.cursor ?? '',
            'A secret.',
            alice,
          )
          assert.deepInclude(reply, {
            removed: true,
            emptied: [{ what: 'question', number: 2 }],
          })
          assert.deepStrictEqual(
            yield* owner.query(
              `select number, run, text, state, asked from questions
                where task = $1 order by number`,
              [task],
            ),
            [
              {
                number: 1,
                run: attempt.run,
                text: 'Which port?',
                state: 'open',
                asked: null,
              },
              {
                number: 2,
                run: attempt.run,
                text: '',
                state: 'open',
                asked: ['bob'],
              },
            ],
          )
          assert.deepStrictEqual((yield* foldTask(owner, task)).questions[2], {
            run: attempt.run,
            state: 'open',
            to: ['bob'],
          })
          assert.deepStrictEqual(yield* tablesHolding(owner, secret), [])
        }),
      ),
  )
})

describe('a removal of question.answered', () => {
  it.effect(
    'empties the answer in the table of questions and the steering message that held it, lists both copies, and keeps the number, the state and who answered',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const secret = 'The key is [REDACTED:sk-secret].'
          const { task } = yield* createProjectAndTask
          const attempt = yield* claimed
          yield* call(attempt, 'ask', { questions: [{ text: 'Which key?' }] })
          yield* answerQuestion({
            task,
            question: 1,
            text: secret,
            writer: 'person',
            actor: alice,
          })
          assert.deepStrictEqual(yield* tablesHolding(owner, secret), [
            'events',
            'questions',
            'steering',
          ])
          const answered = (yield* readThread(yield* Database, task)).findLast(
            ({ type }) => type === 'question.answered',
          )
          const reply = yield* removePayload(
            task,
            answered?.cursor ?? '',
            'A secret.',
            alice,
          )
          assert.deepInclude(reply, {
            removed: true,
            emptied: [
              { what: 'answer', number: 1 },
              { what: 'message', run: attempt.run, number: 1 },
            ],
          })
          assert.deepStrictEqual(
            yield* owner.query(
              `select number, state, answer, closed_by from questions
                where task = $1`,
              [task],
            ),
            [{ number: 1, state: 'answered', answer: '', closed_by: alice }],
          )
          assert.deepStrictEqual(yield* tablesHolding(owner, secret), [])
        }),
      ),
  )
})

describe('the check that no table holds a removed text', () => {
  it.effect('names a table that holds the SHA-256 of the text', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        const secret = '[REDACTED:sk-secret]'
        const { task } = yield* createProjectAndTask
        const run = yield* queuedRun(task)
        assert.deepStrictEqual(yield* tablesHolding(owner, secret), [])
        yield* steer(owner, {
          task,
          run,
          number: 1,
          kind: 'comment',
          text: `digest ${sha256(secret)}`,
        })
        assert.deepStrictEqual(yield* tablesHolding(owner, secret), [
          'steering',
        ])
      }),
    ),
  )
})

// The tables of the database that hold a text in a row, as it is or as its
// SHA-256 without a salt. Why the digest: a text can be short, and a reader
// of the database could hash guesses of it against a digest that stayed (see
// "A hash that cannot be guessed" in docs/design/tasks-and-process.md).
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
          where strpos(t::text, $1) > 0 or strpos(t::text, $2) > 0`,
        [text, sha256(text)],
      )
      if (Number(row?.n) > 0) holding.push(String(tablename))
    }
    return holding
  }).pipe(timed('scan'))

// A plan, then a review whose prompt shows the plan, with the lines of its
// `with`, and a signal gate after the review.
const reviewed = (variables: string) => `process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Write a short plan.
      result:
        type: object
        required: [plan]
        properties:
          plan: { type: string }
    review:
      needs: plan
      agent: planner
      prompt: Review the plan.
      with:
        ${variables}
    merged:
      needs: review
      signal: {}
    implement:
      needs: merged
      agent: builder
      prompt: Implement the plan.
`

// A task whose plan is the text, and the attempt of its review.
const atReview = (plan: string, variables = 'PLAN: task.results.plan.plan') =>
  Effect.gen(function* () {
    const { project } = yield* applyProcess(reviewed(variables))
    const { id: task } = yield* createTask(newTask(project))
    const planned = yield* claimOf(task)
    yield* submit(planned, { plan })
    yield* report(planned, { state: 'succeeded' })
    return { task, planned, review: yield* claimOf(task) }
  })

// The newest event of a type in the thread.
const newestOf = (task: string, type: string, run?: string) =>
  Effect.map(thread(task), (events) =>
    events.findLast(
      (event) =>
        event.type === type && (run === undefined || event.run === run),
    ),
  )

// The prompt of the run.spec of a run: its reference in the payload, and
// whether the event still refers to a stored content under its digest.
const promptOf = (owner: Statements, task: string, run: string) =>
  Effect.gen(function* () {
    const spec = yield* newestOf(task, 'run.spec', run)
    const prompt = (
      spec?.payload as { prompt?: { digest: string } } | undefined
    )?.prompt
    const [row] = yield* owner.query(
      `select count(r.digest)::int as referred, count(c.digest)::int as stored
         from events e
           left join event_contents r
             on r.task = e.task and r.position = e.position and r.digest = $3
           left join contents c on c.task = e.task and c.digest = $3
        where e.task = $1 and e.cursor = $2`,
      [task, spec?.cursor, prompt?.digest],
    )
    return { prompt, referred: row?.referred, stored: row?.stored }
  })

// The state of the raw transcript of an attempt.
const transcriptOf = (
  owner: Statements,
  of: { readonly run: string; readonly attempt: number },
) =>
  Effect.map(
    owner.query(
      'select state from transcripts where run = $1 and attempt = $2',
      [of.run, of.attempt],
    ),
    ([row]) => row?.state,
  )

describe('a removal reaches the prompts', () => {
  it.effect(
    'deletes each prompt that showed the removed event, keeps its reference, and gives up the transcript of its attempt',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { task, planned, review } = yield* atReview('Add GET /health.')
          const before = yield* promptOf(owner, task, review.run)
          assert.deepStrictEqual([before.referred, before.stored], [1, 1])
          const submitted = yield* newestOf(task, 'result.submitted')
          const reply = yield* remove(task, submitted?.cursor ?? '')
          assert.isTrue(reply.removed)
          const removal = (yield* newestOf(task, 'payload.removed'))
            ?.payload as PayloadOf<'payload.removed'>
          assert.deepStrictEqual(removal.prompts, [
            { run: review.run, attempt: review.attempt },
          ])
          assert.deepStrictEqual(removal.runs, [review.run])
          assert.deepStrictEqual(
            removal.deleted.transcripts,
            [
              { run: planned.run, attempt: planned.attempt },
              { run: review.run, attempt: review.attempt },
            ].sort((a, b) => (a.run < b.run ? -1 : 1)),
          )
          assert.deepStrictEqual(yield* promptOf(owner, task, review.run), {
            prompt: before.prompt,
            referred: 0,
            stored: 0,
          })
          assert.strictEqual(yield* transcriptOf(owner, review), 'unwanted')

          // The run.ended of the plan holds the same result. The prompt is
          // gone, so the second removal deletes none and names the run.
          const ended = yield* newestOf(task, 'run.ended', planned.run)
          yield* remove(task, ended?.cursor ?? '')
          const again = (yield* newestOf(task, 'payload.removed'))
            ?.payload as PayloadOf<'payload.removed'>
          assert.deepStrictEqual(
            { prompts: again.prompts, runs: again.runs },
            { prompts: [], runs: [review.run] },
          )
          assert.deepStrictEqual((yield* verify(task)).fits, true)
        }),
      ),
  )

  it.effect('deletes the prompt that showed the answer of a signal gate', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        const { task, review } = yield* atReview('Add GET /health.')
        yield* submit(review, {})
        yield* report(review, { state: 'succeeded' })
        yield* signal(task, 'merged', { merged: 'by alice' })
        const implement = yield* claimOf(task)
        const answered = yield* newestOf(task, 'gate.answered')
        const spec = yield* newestOf(task, 'run.spec', implement.run)
        assert.include(
          (spec?.payload as { events: Array<string> } | undefined)?.events ??
            [],
          answered?.cursor,
        )
        yield* remove(task, answered?.cursor ?? '')
        const removal = (yield* newestOf(task, 'payload.removed'))
          ?.payload as PayloadOf<'payload.removed'>
        assert.deepStrictEqual(removal.prompts, [
          { run: implement.run, attempt: implement.attempt },
        ])
        assert.deepStrictEqual(removal.runs, [implement.run])
        const after = yield* promptOf(owner, task, implement.run)
        assert.deepStrictEqual([after.referred, after.stored], [0, 0])
        assert.strictEqual(yield* transcriptOf(owner, implement), 'unwanted')
      }),
    ),
  )

  it.effect.each([
    ['names a run.spec whose variable holds the text alone', 'PLAN', true],
    [
      'does not name a run.spec whose variable built the text into a longer value',
      'BOTH',
      false,
    ],
  ] as const)('%s', ([, name, named]) =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, review } = yield* atReview(
          'Add GET /health.',
          name === 'PLAN'
            ? 'PLAN: task.results.plan.plan'
            : 'BOTH: task.results.plan.plan + task.labels[0]',
        )
        const submitted = yield* newestOf(task, 'result.submitted')
        const spec = yield* newestOf(task, 'run.spec', review.run)
        const reply = yield* remove(task, submitted?.cursor ?? '')
        assert.isTrue(reply.removed)
        const same = reply.removed ? reply.same.map(({ cursor }) => cursor) : []
        assert.strictEqual(same.includes(spec?.cursor ?? ''), named)
      }),
    ),
  )

  it.effect(
    'of run.spec takes the values out and deletes its prompt, and keeps the reference, the digests, the time limit and the names',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { task, review } = yield* atReview('Add GET /health.')
          const spec = yield* newestOf(task, 'run.spec', review.run)
          const { values, ...structure } = (spec?.payload ?? {}) as Record<
            string,
            unknown
          >
          assert.strictEqual(
            (values as Record<string, string>).PLAN,
            'Add GET /health.',
          )
          yield* remove(task, spec?.cursor ?? '')
          const removal = (yield* newestOf(task, 'payload.removed'))
            ?.payload as PayloadOf<'payload.removed'>
          assert.deepStrictEqual(removal.kept as unknown, structure)
          assert.deepStrictEqual(
            { prompts: removal.prompts, runs: removal.runs },
            {
              prompts: [{ run: review.run, attempt: review.attempt }],
              runs: [review.run],
            },
          )
          const after = yield* promptOf(owner, task, review.run)
          assert.strictEqual(after.stored, 0)
          assert.notInclude(
            yield* tablesHolding(owner, 'Review the plan.'),
            'contents',
          )
        }),
      ),
  )

  it.effect(
    'after its run.spec was removed names the run whose prompt held the event, from the list that the removal of the run.spec kept',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { task, review } = yield* atReview('Add GET /health.')
          const spec = yield* newestOf(task, 'run.spec', review.run)
          yield* remove(task, spec?.cursor ?? '')
          // The removal of the run.spec is removed as well, so the list
          // lies in the removal event of that removal.
          const first = yield* newestOf(task, 'payload.removed')
          yield* remove(task, first?.cursor ?? '')
          const submitted = yield* newestOf(task, 'result.submitted')
          yield* remove(task, submitted?.cursor ?? '')
          const removal = (yield* newestOf(task, 'payload.removed'))
            ?.payload as PayloadOf<'payload.removed'>
          assert.deepStrictEqual(
            { prompts: removal.prompts, runs: removal.runs },
            { prompts: [], runs: [review.run] },
          )
          assert.strictEqual(yield* transcriptOf(owner, review), 'unwanted')
        }),
      ),
  )

  it.effect(
    'and after every event that held a result is removed, no table holds it, a prompt among them',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const secret = '[REDACTED:sk-secret]'
          const { task } = yield* atReview(secret)
          assert.include(yield* tablesHolding(owner, secret), 'contents')
          const submitted = yield* newestOf(task, 'result.submitted')
          const queue = [submitted?.cursor]
          const named = new Set<string>()
          for (let next = queue.shift(); next; next = queue.shift()) {
            const reply = yield* remove(task, next)
            if (!reply.removed) continue
            for (const { cursor } of reply.same) {
              if (!named.has(cursor)) queue.push(cursor)
              named.add(cursor)
            }
          }
          assert.deepStrictEqual(yield* tablesHolding(owner, secret), [])
        }),
      ),
  )
})

describe('withStructure', () => {
  it.effect(
    'gives each removed event its kept members next to the mark, also a removed removal event',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { task } = yield* createProjectAndTask
          const run = yield* queuedRun(task)
          const { end } = yield* attempt(task, run, 1, {
            state: 'failed',
            active_ms: 0,
            result: 'no',
          })
          yield* TestClock.adjust('1 minute')
          yield* remove(task, end.cursor, 'removed first')
          const removal = (yield* thread(task)).at(-1)
          assert.isDefined(removal)
          yield* TestClock.adjust('1 minute')
          yield* remove(task, removal?.cursor ?? '', 'second')
          const second = (yield* thread(task)).at(-1)
          const events = withStructure(yield* thread(task))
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
              transcripts: [{ run, attempt: 1 }],
            },
            prompts: [],
            runs: [],
            // The reason comes from the removal event, which still holds it.
            removed: {
              at: '1970-01-01T00:02:00.000Z',
              by: bob,
              cursor: second?.cursor,
              reason: 'second',
            },
          })
          assert.deepStrictEqual(yield* verify(task), {
            fits: true,
            events: created + 5,
          })
          // The reason of a removal that was removed is in no table. The
          // files of the definition hold the word `first`, and not the reason.
          assert.deepStrictEqual(
            yield* tablesHolding(owner, 'removed first'),
            [],
          )
        }),
      ),
  )
})

// Replaces the payload of the event of a cursor by a mark, by hand as the
// owner, as someone who changes stored rows would.
const markByHand = (
  owner: Statements,
  task: string,
  cursor: string,
  removed: Readonly<Record<string, unknown>>,
) =>
  owner.query(
    `update events set payload = $3::jsonb, salt = null, removed = true
      where task = $1 and cursor = $2`,
    [task, cursor, JSON.stringify({ removed })],
  )

describe('the check of a thread after removals', () => {
  it.effect('holds for definition after task.created was removed', () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const [first] = yield* thread(task)
        const reply = yield* removePayload(
          task,
          first?.cursor ?? '',
          'GDPR',
          bob,
        )
        assert.isTrue(reply.removed)
        assert.deepStrictEqual(yield* verifyThread(app, task), {
          fits: true,
          events: created + 1,
        })
      }),
    ),
  )

  it.effect('names a mark that no removal event names', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        yield* comment(task, 'first')
        const second = yield* comment(task, 'second')
        const third = yield* comment(task, 'third')
        yield* markByHand(owner, task, second.cursor, {
          at: '1970-01-01T00:00:00.000Z',
          by: bob,
          cursor: third.cursor,
        })
        assert.deepStrictEqual(yield* verify(task), {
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
          const { task } = yield* createProjectAndTask
          const run = yield* queuedRun(task)
          const { end } = yield* attempt(task, run, 1)
          // The mark takes the state of the run out of the thread.
          yield* byHand(owner, task, 'the end of the run is marked by hand')
          yield* markByHand(owner, task, end.cursor, {
            at: '1970-01-01T00:00:00.000Z',
            by: bob,
            cursor: end.cursor,
          })
          assert.deepStrictEqual(yield* verify(task), {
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
          const { task } = yield* createProjectAndTask
          const target = yield* comment(task, 'the token is 1234')
          const other = yield* comment(task, 'another token')
          yield* TestClock.adjust('1 minute')
          yield* remove(task, target.cursor)
          const removal = (yield* thread(task)).at(-1)
          // A second removal, whose event the changed mark can name.
          yield* remove(task, other.cursor)
          const second = (yield* thread(task)).at(-1)
          const change = owner.query(
            `update events
                set payload = jsonb_set(payload, $3::text[], $4::jsonb)
              where task = $1 and cursor = $2`,
            [
              task,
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
          assert.deepStrictEqual(yield* verify(task), {
            fits: true,
            events: created + 4,
          })
          yield* remove(task, removal?.cursor ?? '')
          assert.deepStrictEqual(yield* verify(task), {
            fits: true,
            events: created + 5,
          })
          yield* change
          assert.deepStrictEqual(yield* verify(task), changed)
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
          const { task } = yield* createProjectAndTask
          const target = yield* comment(task, 'the token is 1234')
          yield* comment(task, 'after')
          // A connection that lets a removal in after the first statement
          // of the check that reads the removal events.
          let removed = false
          const between: Statements = {
            query: (text, parameters) =>
              Effect.gen(function* () {
                const rows = yield* app.query(text, parameters)
                if (!removed && text.includes(`'payload.removed'`)) {
                  removed = true
                  yield* remove(task, target.cursor).pipe(
                    Effect.provideService(Database, app),
                    Effect.provide([testTransactionClock, Admission.layer]),
                    Effect.orDie,
                  )
                }
                return rows
              }),
          }
          assert.deepStrictEqual(yield* verifyThread(between, task), {
            fits: true,
            events: created + 3,
          })
          assert.isTrue(removed)
        }),
      ),
  )

  it.effect('names a removal event whose kept was changed by hand', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const submitted = yield* appendOne(task, {
          type: 'result.submitted',
          payload: { stage: 'planning', result: 'yes' },
          actor: engine,
        })
        yield* remove(task, submitted.cursor)
        const removal = (yield* thread(task)).at(-1)
        yield* owner.query(
          `update events set payload = jsonb_set(payload, '{kept,stage}', '"review"')
            where task = $1 and cursor = $2`,
          [task, removal?.cursor],
        )
        assert.deepStrictEqual(yield* verify(task), {
          fits: false,
          cursor: removal?.cursor ?? '',
          type: 'payload.removed',
          field: 'payload_hash',
        })
      }),
    ),
  )
})
