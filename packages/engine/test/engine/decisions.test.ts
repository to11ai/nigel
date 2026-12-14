import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { decideGate, type GateDecision } from '../../src/engine/answer.ts'
import { workStep } from '../../src/engine/background.ts'
import { createTask } from '../../src/engine/create.ts'
import { foldTask } from '../../src/engine/fold.ts'
import { readGate } from '../../src/engine/gates.ts'
import { Database } from '../../src/store/database.ts'
import type { Actor } from '../../src/store/event.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread, threadHead, verifyThread } from '../../src/store/thread.ts'
import {
  applyProcess,
  approve,
  eventsOf,
  newTask,
  readOpenGate,
  reject,
  succeed,
  typesOf,
} from '../helpers/engine.ts'
import { applyFiles, fixtureFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

const plan = { plan: 'Add GET /health.' }

// The plan, then a gate that each test declares, then a stage after it.
const gated = (gate: string) => `process:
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
${gate}
    implement:
      needs: gate
      agent: builder
      prompt: Implement the plan.
`

// A task of the fixture that waits at plan_approval after its first plan.
const waitingTask = Effect.gen(function* () {
  const { project } = yield* applyFiles(yield* fixtureFiles)
  const { id } = yield* createTask(newTask(project))
  yield* succeed(id, plan)
  return id
})

// A task of a process from `gated` that waits at the gate after the plan.
const waitingAt = (gate: string) =>
  Effect.gen(function* () {
    const { project } = yield* applyProcess(gated(gate))
    const { id } = yield* createTask(newTask(project))
    yield* succeed(id, plan)
    return id
  })

// A decision of `alice` at a gate through the API, which a test changes.
const decision = (
  task: string,
  gate: string,
  more: Partial<GateDecision> = {},
): GateDecision => ({
  task,
  gate,
  decision: 'approved',
  writer: 'person',
  actor: alice,
  board: 'api',
  shown: 'client',
  ...more,
})

// What a fault of an input must leave as it was: the thread, the task, its
// gates, its timers and its refusals.
const snapshotOf = (task: string) =>
  Effect.gen(function* () {
    const database = yield* Database
    const [row] = yield* database.query(
      'select state, stage, visits, verdicts, results from tasks where id = $1',
      [task],
    )
    return {
      events: (yield* readThread(database, task)).length,
      task: row,
      gates: yield* database.query(
        `select gate, entry, state, note, answered_by, board, shown
           from gates where task = $1 order by gate, entry`,
        [task],
      ),
      timers: yield* database.query(
        'select kind, key from background where task = $1 order by key',
        [task],
      ),
      refusals: yield* refusalsOf(task),
    }
  })

// What a refusal must leave as it was: the task, its gates and its timers.
const unchangedOf = (task: string) =>
  Effect.map(snapshotOf(task), ({ events: _, refusals: __, ...rest }) => rest)

// The rows of the refusals of a task, by gate, entry and person.
const refusalsOf = (task: string) =>
  Effect.flatMap(Database, (database) =>
    database.query(
      `select gate, entry, actor, count from refusals
        where task = $1 order by gate, entry, person`,
      [task],
    ),
  )

// The gate.refused events of a task, with who wrote them.
const refusedOf = (task: string) =>
  Effect.gen(function* () {
    const events = yield* readThread(yield* Database, task)
    return events
      .filter(({ type }) => type === 'gate.refused')
      .map(({ payload, actor, trust }) => ({ payload, actor, trust }))
  })

const stateOf = (task: string) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      'select state, reason, stage from tasks where id = $1',
      [task],
    )
    return row
  })

describe('a decision at an approval', () => {
  it.effect(
    'that approves takes the fixture to build and records who decided what',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const id = yield* waitingTask
          const { digest } = yield* readOpenGate(id, 'plan_approval')
          const before = (yield* eventsOf(id)).length
          const reply = yield* approve(id, 'plan_approval')
          assert.isTrue('head' in reply)
          const events = (yield* eventsOf(id)).slice(before)
          assert.deepStrictEqual(events.slice(0, 2), [
            {
              type: 'gate.answered',
              payload: {
                gate: 'plan_approval',
                entry: 1,
                state: 'approved',
                digest,
                role: 'approver',
                board: 'api',
                shown: 'client',
              },
            },
            {
              type: 'stage.passed',
              payload: { stage: 'plan_approval', entry: 1 },
            },
          ])
          assert.deepStrictEqual(
            events.slice(2).map(({ type }) => type),
            [
              'stage.passed',
              'stage.entered',
              'loop.round_started',
              'stage.entered',
              'run.queued',
            ],
          )
          assert.deepStrictEqual(yield* stateOf(id), {
            state: 'open',
            reason: null,
            stage: 'implement',
          })
          const database = yield* Database
          const [row] = yield* database.query(
            `select state, role, note, answered_by, answered_at, board, shown
               from gates where task = $1 and gate = 'plan_approval'`,
            [id],
          )
          assert.deepStrictEqual(
            {
              ...row,
              answered_at: String(
                (row?.answered_at as Date | undefined)?.toISOString(),
              ),
            },
            {
              state: 'approved',
              role: 'approver',
              note: null,
              answered_by: alice,
              answered_at: '1970-01-01T00:00:00.000Z',
              board: 'api',
              shown: 'client',
            },
          )
          // The answer deleted the timer of the gate.
          assert.deepStrictEqual(
            yield* database.query(
              'select key from background where task = $1',
              [id],
            ),
            [],
          )
          // A person wrote the answer.
          const [answered] = (yield* readThread(database, id)).filter(
            ({ type }) => type === 'gate.answered',
          )
          assert.strictEqual(answered?.actor.id, 'alice')
          assert.strictEqual(answered?.trust, 'person')
          const results = (yield* foldTask(database, id)).results
          assert.deepStrictEqual(results.plan_approval, {
            approved: true,
            rejected: false,
          })
        }),
      ),
  )

  it.effect(
    'that rejects inside a loop starts the next round at plan and keeps the note',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const id = yield* waitingTask
          const before = (yield* eventsOf(id)).length
          yield* reject(id, 'plan_approval', 'Split the migration out.')
          const events = (yield* eventsOf(id)).slice(before)
          assert.deepInclude(events[0]?.payload as object, {
            state: 'rejected',
            note: 'Split the migration out.',
          })
          assert.deepStrictEqual(events.slice(1, 4), [
            {
              type: 'stage.not_passed',
              payload: { stage: 'plan_approval', entry: 1 },
            },
            {
              type: 'loop.round_started',
              payload: { loop: 'planning', entry: 1, round: 2 },
            },
            { type: 'stage.entered', payload: { stage: 'plan', entry: 2 } },
          ])
          assert.deepStrictEqual(
            events.slice(4).map(({ type }) => type),
            ['run.queued'],
          )
          const [row] = yield* (yield* Database).query(
            `select state, note from gates where task = $1`,
            [id],
          )
          assert.deepStrictEqual(row, {
            state: 'rejected',
            note: 'Split the migration out.',
          })
          const results = (yield* foldTask(yield* Database, id)).results
          assert.deepStrictEqual(results.plan_approval, {
            approved: false,
            rejected: true,
          })
        }),
      ),
  )

  it.effect('that rejects outside a loop needs a decision', () =>
    withStore(() =>
      Effect.gen(function* () {
        const id = yield* waitingAt('      approval: { who: approver }')
        yield* reject(id, 'gate')
        assert.deepStrictEqual((yield* typesOf(id)).slice(-3), [
          'gate.answered',
          'stage.not_passed',
          'task.needs_decision',
        ])
        assert.deepStrictEqual(yield* stateOf(id), {
          state: 'needs_decision',
          reason: 'not_passed',
          stage: 'gate',
        })
      }),
    ),
  )

  it.effect('is read as result by passes of the gate', () =>
    withStore(() =>
      Effect.gen(function* () {
        const id = yield* waitingAt(`      approval: { who: approver }
      passes: result.rejected`)
        yield* approve(id, 'gate')
        assert.deepStrictEqual((yield* typesOf(id)).slice(-4), [
          'gate.answered',
          'condition.evaluated',
          'stage.not_passed',
          'task.needs_decision',
        ])
        assert.deepInclude(yield* stateOf(id), { reason: 'not_passed' })
      }),
    ),
  )

  it.effect('is read as result by stops of the gate, before the verdict', () =>
    withStore(() =>
      Effect.gen(function* () {
        const id = yield* waitingAt(`      approval: { who: approver }
      stops: result.rejected`)
        yield* reject(id, 'gate')
        assert.deepStrictEqual((yield* typesOf(id)).slice(-3), [
          'gate.answered',
          'condition.evaluated',
          'task.needs_decision',
        ])
        assert.deepInclude(yield* stateOf(id), { reason: 'stopped' })
      }),
    ),
  )

  it.effect('is read by a later stage as task.results.<gate>', () =>
    withStore(() =>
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
    gate:
      needs: plan
      approval: { who: approver }
    redo:
      needs: gate
      when: task.results.gate.rejected
      agent: builder
      prompt: Write the plan again.
`)
        const { id } = yield* createTask(newTask(project))
        yield* succeed(id, plan)
        yield* approve(id, 'gate')
        assert.deepStrictEqual((yield* typesOf(id)).slice(-4), [
          'stage.passed',
          'condition.evaluated',
          'stage.skipped',
          'task.finished',
        ])
      }),
    ),
  )

  it.effect(
    'returns the head of the thread, which the check of the thread takes',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const id = yield* waitingTask
          const reply = yield* approve(id, 'plan_approval')
          const database = yield* Database
          const newest = (yield* readThread(database, id))
            .filter((event) => event.class === 'process')
            .at(-1)
          assert.strictEqual(newest?.type, 'run.queued')
          if (!('head' in reply) || newest === undefined) {
            return assert.fail('no head')
          }
          assert.deepStrictEqual(reply.head, {
            task: id,
            cursor: newest.cursor,
            hash: newest.hash,
          })
          assert.deepStrictEqual(reply.head, yield* threadHead(database, id))
          assert.isTrue((yield* verifyThread(database, id, reply.head)).fits)
        }),
      ),
  )

  it.effect(
    'that arrives after the deadline, while the gate is open, is taken',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const id = yield* waitingTask
          yield* TestClock.adjust('100 hours')
          const reply = yield* approve(id, 'plan_approval')
          assert.isTrue('head' in reply)
          assert.deepInclude(yield* stateOf(id), { stage: 'implement' })
        }),
      ),
  )

  it.effect('records the trust level of the writer that the caller gives', () =>
    withStore(() =>
      Effect.gen(function* () {
        const id = yield* waitingTask
        const { digest } = yield* readOpenGate(id, 'plan_approval')
        yield* decideGate(
          decision(id, 'plan_approval', {
            digest,
            writer: 'unknown',
            board: 'cli',
            shown: 'none',
          }),
        )
        const [answered] = (yield* readThread(yield* Database, id)).filter(
          ({ type }) => type === 'gate.answered',
        )
        assert.strictEqual(answered?.trust, 'external')
        assert.deepInclude(answered?.payload as object, {
          board: 'cli',
          shown: 'none',
        })
      }),
    ),
  )
})

describe('a decision that the engine refuses', () => {
  it.effect(
    'answers not_open for a gate without an open row at the entry of the task',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyFiles(yield* fixtureFiles)
          const { id } = yield* createTask(newTask(project))
          const before = yield* unchangedOf(id)
          assert.deepInclude(
            yield* decideGate(
              decision(id, 'plan_approval', { digest: 'a'.repeat(64) }),
            ),
            { refused: 'not_open' },
          )
          assert.deepStrictEqual(yield* unchangedOf(id), before)
          assert.deepStrictEqual(yield* refusedOf(id), [
            {
              payload: {
                gate: 'plan_approval',
                reason: 'not_open',
                digest: 'a'.repeat(64),
              },
              actor: alice,
              trust: 'person',
            },
          ])
          // The task has not entered the gate yet: the entry is 0.
          assert.deepStrictEqual(yield* refusalsOf(id), [
            { gate: 'plan_approval', entry: 0, actor: alice, count: 1 },
          ])
        }),
      ),
  )

  it.effect(
    'answers digest_missing for a missing or an empty digest, and changes nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const id = yield* waitingTask
          const before = yield* unchangedOf(id)
          // The first one, which the event records, carries an empty one.
          for (const digest of ['', undefined]) {
            assert.deepInclude(
              yield* decideGate(decision(id, 'plan_approval', { digest })),
              { refused: 'digest_missing' },
            )
          }
          assert.deepStrictEqual(yield* unchangedOf(id), before)
          assert.deepStrictEqual(
            (yield* refusedOf(id)).map(({ payload }) => payload),
            [{ gate: 'plan_approval', reason: 'digest_missing' }],
          )
          assert.deepStrictEqual(yield* refusalsOf(id), [
            { gate: 'plan_approval', entry: 1, actor: alice, count: 2 },
          ])
        }),
      ),
  )

  it.effect(
    'answers digest_mismatch for another or a shortened digest, and changes nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const id = yield* waitingTask
          const { digest } = yield* readOpenGate(id, 'plan_approval')
          const before = yield* unchangedOf(id)
          for (const other of [
            digest.slice(0, 63),
            digest.slice(0, 8),
            digest.toUpperCase(),
            `${digest.slice(0, 63)}${digest.endsWith('0') ? '1' : '0'}`,
          ]) {
            assert.deepInclude(
              yield* decideGate(
                decision(id, 'plan_approval', { digest: other }),
              ),
              { refused: 'digest_mismatch' },
            )
          }
          assert.deepStrictEqual(yield* unchangedOf(id), before)
          // One event, with the first digest; the further ones are counted.
          assert.deepStrictEqual(
            (yield* refusedOf(id)).map(({ payload }) => payload),
            [
              {
                gate: 'plan_approval',
                reason: 'digest_mismatch',
                digest: digest.slice(0, 63),
              },
            ],
          )
          assert.deepStrictEqual(yield* refusalsOf(id), [
            { gate: 'plan_approval', entry: 1, actor: alice, count: 4 },
          ])
        }),
      ),
  )

  it.effect(
    'checks the open row before the digest: a gate that is not open answers not_open without a digest',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const id = yield* waitingTask
          yield* approve(id, 'plan_approval')
          assert.deepInclude(yield* decideGate(decision(id, 'plan_approval')), {
            refused: 'not_open',
          })
        }),
      ),
  )

  it.effect(
    'refuses the digest of the plan of an earlier entry: a stale approval',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const id = yield* waitingTask
          const { digest: stale } = yield* readOpenGate(id, 'plan_approval')
          yield* reject(id, 'plan_approval', 'Too broad.')
          // The same plan, handed in again at the next entry.
          yield* succeed(id, plan)
          const fresh = yield* readOpenGate(id, 'plan_approval')
          assert.strictEqual(fresh.entry, 2)
          assert.notStrictEqual(fresh.digest, stale)
          const before = yield* unchangedOf(id)
          assert.deepInclude(
            yield* decideGate(decision(id, 'plan_approval', { digest: stale })),
            { refused: 'digest_mismatch' },
          )
          assert.deepStrictEqual(yield* unchangedOf(id), before)
          assert.deepStrictEqual(yield* refusalsOf(id), [
            { gate: 'plan_approval', entry: 2, actor: alice, count: 1 },
          ])
        }),
      ),
  )

  it.effect(
    'answers subject_removed once a removal emptied the subject, before the digest, and expires the gate before the worker',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const id = yield* waitingTask
          const { digest } = yield* readOpenGate(id, 'plan_approval')
          const stale = 'a'.repeat(64)
          assert.deepInclude(
            yield* decideGate(decision(id, 'plan_approval', { digest: stale })),
            { refused: 'digest_mismatch' },
          )
          const ended = (yield* readThread(yield* Database, id)).find(
            ({ type }) => type === 'run.ended',
          )
          yield* removePayload(id, ended?.cursor ?? '', 'A secret leaked.', {
            kind: 'user',
            id: 'bob',
          })
          // A read changes nothing and counts no refusal.
          const before = yield* snapshotOf(id)
          assert.deepStrictEqual(
            yield* readGate({ task: id, gate: 'plan_approval' }),
            { refused: 'subject_removed' },
          )
          assert.deepStrictEqual(yield* snapshotOf(id), before)
          assert.deepStrictEqual(
            yield* decideGate(decision(id, 'plan_approval', { digest })),
            { refused: 'subject_removed' },
          )
          // The refusal is counted first, so the expiry names it. The person
          // was refused before, so no second gate.refused.
          const [removal, ...closing] = (yield* eventsOf(id)).slice(-3)
          assert.strictEqual(removal?.type, 'payload.removed')
          assert.deepStrictEqual(closing, [
            {
              type: 'gate.expired',
              payload: {
                gate: 'plan_approval',
                entry: 1,
                reason: 'subject_removed',
                refusals: [{ actor: alice, count: 2 }],
              },
            },
            {
              type: 'task.needs_decision',
              payload: { reason: 'gate_expired', stage: 'plan_approval' },
            },
          ])
          assert.deepStrictEqual(
            (yield* refusedOf(id)).map(({ payload }) => payload),
            [
              {
                gate: 'plan_approval',
                reason: 'digest_mismatch',
                digest: stale,
              },
            ],
          )
          const after = yield* snapshotOf(id)
          assert.deepStrictEqual(after.timers, [])
          assert.deepStrictEqual(after.refusals, [])
          assert.deepStrictEqual(yield* stateOf(id), {
            state: 'needs_decision',
            reason: 'gate_expired',
            stage: 'plan_approval',
          })
          // The worker finds no row, and the gate expired once.
          assert.isFalse(yield* workStep)
          assert.deepStrictEqual(yield* snapshotOf(id), after)
          assert.deepInclude(
            yield* decideGate(decision(id, 'plan_approval', { digest })),
            { refused: 'not_open' },
          )
        }),
      ),
  )

  it.effect('answers not_open to the same decision sent a second time', () =>
    withStore(() =>
      Effect.gen(function* () {
        const id = yield* waitingTask
        const { digest } = yield* readOpenGate(id, 'plan_approval')
        const sent = decision(id, 'plan_approval', { digest })
        assert.isTrue('head' in (yield* decideGate(sent)))
        const before = yield* unchangedOf(id)
        assert.deepInclude(yield* decideGate(sent), {
          refused: 'not_open',
        })
        assert.deepStrictEqual(yield* unchangedOf(id), before)
        // The gate is closed: the repeat starts a new row and one event.
        assert.deepStrictEqual(
          (yield* refusedOf(id)).map(({ payload }) => payload),
          [{ gate: 'plan_approval', reason: 'not_open', digest }],
        )
        assert.deepStrictEqual(yield* refusalsOf(id), [
          { gate: 'plan_approval', entry: 1, actor: alice, count: 1 },
        ])
      }),
    ),
  )

  it.effect(
    'moves the task once when two decisions come at the same moment',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const id = yield* waitingTask
          const { digest } = yield* readOpenGate(id, 'plan_approval')
          const replies = yield* Effect.all(
            [
              decideGate(decision(id, 'plan_approval', { digest })),
              decideGate(
                decision(id, 'plan_approval', {
                  digest,
                  decision: 'rejected',
                }),
              ),
            ],
            { concurrency: 'unbounded' },
          )
          assert.strictEqual(
            replies.filter((reply) => 'head' in reply).length,
            1,
          )
          assert.deepInclude(
            replies.find((reply) => 'refused' in reply),
            { refused: 'not_open' },
          )
          const events = yield* eventsOf(id)
          assert.strictEqual(
            events.filter(({ type }) => type === 'gate.answered').length,
            1,
          )
          // The gate got one verdict.
          assert.strictEqual(
            events.filter(
              ({ type, payload }) =>
                (type === 'stage.passed' || type === 'stage.not_passed') &&
                (payload as { stage: string }).stage === 'plan_approval',
            ).length,
            1,
          )
        }),
      ),
  )

  it.effect(
    'refuses a name that is no gate and the name of a signal gate as an input, and writes nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const id = yield* waitingTask
          const { digest } = yield* readOpenGate(id, 'plan_approval')
          const before = yield* snapshotOf(id)
          for (const gate of ['plan_aproval', 'plan', 'merged']) {
            const error = yield* Effect.flip(
              decideGate(decision(id, gate, { digest })),
            )
            assert.strictEqual(error._tag, 'TaskRefusedError')
            assert.deepInclude(error, { input: 'gate' })
          }
          assert.deepStrictEqual(yield* snapshotOf(id), before)
        }),
      ),
  )

  it.effect(
    'refuses an actor that is no user as an input, and writes nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const id = yield* waitingTask
          const { digest } = yield* readOpenGate(id, 'plan_approval')
          const before = yield* snapshotOf(id)
          for (const kind of ['agent', 'engine', 'service'] as const) {
            const error = yield* Effect.flip(
              decideGate(
                decision(id, 'plan_approval', {
                  digest,
                  actor: { kind, id: 'planner' },
                }),
              ),
            )
            assert.deepInclude(error, {
              _tag: 'TaskRefusedError',
              input: 'actor',
            })
          }
          assert.deepStrictEqual(yield* snapshotOf(id), before)
        }),
      ),
  )

  it.effect(
    'refuses a note of more than 64 KB in UTF-8 as an input, and takes one of 64 KB',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const id = yield* waitingTask
          const { digest } = yield* readOpenGate(id, 'plan_approval')
          const before = yield* snapshotOf(id)
          // 32,769 characters, and 65,538 bytes.
          const error = yield* Effect.flip(
            decideGate(
              decision(id, 'plan_approval', {
                digest,
                note: 'ü'.repeat(32 * 1024 + 1),
              }),
            ),
          )
          assert.deepInclude(error, {
            _tag: 'TaskRefusedError',
            input: 'note',
          })
          assert.deepStrictEqual(yield* snapshotOf(id), before)
          const reply = yield* decideGate(
            decision(id, 'plan_approval', {
              digest,
              note: 'x'.repeat(64 * 1024),
            }),
          )
          assert.isTrue('head' in reply)
        }),
      ),
  )
})

describe('refusals', () => {
  const bob: Actor = { kind: 'user', id: 'bob', name: 'bob' }
  const carol: Actor = { kind: 'user', id: 'carol', name: 'carol' }

  it.effect(
    'append one gate.refused for each person, with the trust of the writer, and count the further ones whatever their reason',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const id = yield* waitingTask
          const mismatch = { digest: 'b'.repeat(64) }
          for (const more of [
            { actor: bob, writer: 'unknown', ...mismatch },
            { ...mismatch },
            { digest: undefined },
            { ...mismatch },
          ] as const) {
            assert.deepInclude(
              yield* decideGate(decision(id, 'plan_approval', more)),
              {
                refused:
                  'digest' in more && more.digest !== undefined
                    ? 'digest_mismatch'
                    : 'digest_missing',
              },
            )
          }
          assert.deepStrictEqual(yield* refusedOf(id), [
            {
              payload: {
                gate: 'plan_approval',
                reason: 'digest_mismatch',
                digest: 'b'.repeat(64),
              },
              actor: bob,
              trust: 'external',
            },
            {
              payload: {
                gate: 'plan_approval',
                reason: 'digest_mismatch',
                digest: 'b'.repeat(64),
              },
              actor: alice,
              trust: 'person',
            },
          ])
          assert.deepStrictEqual(yield* refusalsOf(id), [
            { gate: 'plan_approval', entry: 1, actor: alice, count: 3 },
            { gate: 'plan_approval', entry: 1, actor: bob, count: 1 },
          ])
        }),
      ),
  )

  it.effect(
    'are carried by gate.answered for its gate and entry, in the order of the ids of the actors, and their rows end with it',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyFiles(yield* fixtureFiles)
          const { id } = yield* createTask(newTask(project))
          // Before the gate opens: the entry 0, which the answer of the
          // entry 1 leaves alone.
          yield* decideGate(decision(id, 'plan_approval', { actor: carol }))
          yield* succeed(id, plan)
          for (const actor of [bob, alice, bob, alice, alice]) {
            yield* decideGate(decision(id, 'plan_approval', { actor }))
          }
          yield* approve(id, 'plan_approval')
          const [answered] = (yield* eventsOf(id)).filter(
            ({ type }) => type === 'gate.answered',
          )
          assert.deepInclude(answered?.payload as object, {
            refusals: [
              { actor: alice, count: 3 },
              { actor: bob, count: 2 },
            ],
          })
          assert.deepStrictEqual(yield* refusalsOf(id), [
            { gate: 'plan_approval', entry: 0, actor: carol, count: 1 },
          ])
          // A refusal at the closed gate starts a new row and one event.
          const events = (yield* refusedOf(id)).length
          yield* decideGate(decision(id, 'plan_approval', { actor: bob }))
          yield* decideGate(decision(id, 'plan_approval', { actor: bob }))
          assert.strictEqual((yield* refusedOf(id)).length, events + 1)
          assert.deepStrictEqual(yield* refusalsOf(id), [
            { gate: 'plan_approval', entry: 0, actor: carol, count: 1 },
            { gate: 'plan_approval', entry: 1, actor: bob, count: 2 },
          ])
        }),
      ),
  )

  it.effect(
    'record the digest that the caller sent cut at 64 characters, never inside one',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const id = yield* waitingTask
          // 63 characters, then one that takes two code units of UTF-16.
          const sent = `${'a'.repeat(63)}😀${'b'.repeat(10)}`
          yield* decideGate(decision(id, 'plan_approval', { digest: sent }))
          assert.deepStrictEqual(
            (yield* refusedOf(id)).map(({ payload }) => payload),
            [
              {
                gate: 'plan_approval',
                reason: 'digest_mismatch',
                digest: `${'a'.repeat(63)}😀`,
              },
            ],
          )
        }),
      ),
  )
})

describe('the fold', () => {
  it.effect('gives the gate after an approval and after a rejection', () =>
    withStore(() =>
      Effect.gen(function* () {
        const id = yield* waitingTask
        // A refusal adds nothing to the gate that the fold gives.
        yield* decideGate(decision(id, 'plan_approval'))
        const first = yield* readOpenGate(id, 'plan_approval')
        yield* reject(id, 'plan_approval', 'Too broad.')
        yield* succeed(id, plan)
        const second = yield* readOpenGate(id, 'plan_approval')
        yield* approve(id, 'plan_approval')
        const { gates } = yield* foldTask(yield* Database, id)
        assert.deepStrictEqual(gates, {
          'plan_approval:1': {
            state: 'rejected',
            digest: first.digest,
            role: 'approver',
            deadline: '1970-01-04T00:00:00.000Z',
            by: alice,
            board: 'api',
            shown: 'client',
            note: 'Too broad.',
          },
          'plan_approval:2': {
            state: 'approved',
            digest: second.digest,
            role: 'approver',
            deadline: '1970-01-04T00:00:00.000Z',
            by: alice,
            board: 'api',
            shown: 'client',
          },
        })
      }),
    ),
  )
})
