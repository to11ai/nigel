import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { type GateSignal, signalGate } from '../../src/engine/answer.ts'
import { createTask } from '../../src/engine/create.ts'
import { foldTask } from '../../src/engine/fold.ts'
import { moveTask } from '../../src/engine/move.ts'
import { Database } from '../../src/store/database.ts'
import { readThread, verifyThread } from '../../src/store/thread.ts'
import {
  applyProcess,
  approve,
  eventsOf,
  newTask,
  readOpenGate,
  signal,
  succeed,
  typesOf,
} from '../helpers/engine.ts'
import { applyFiles, fixtureFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

const plan = { plan: 'Add GET /health.' }

// A task of the fixture that waits at the signal gate merged: the plan is
// approved, the pull request is open and the tests passed.
const waitingAtMerged = Effect.gen(function* () {
  const { project } = yield* applyFiles(yield* fixtureFiles)
  const { id } = yield* createTask(newTask(project))
  yield* succeed(id, plan)
  yield* approve(id, 'plan_approval')
  yield* succeed(id, { pr_url: 'https://example.com/acme/api/pull/7' })
  yield* succeed(id, { ok: true, exit_code: 0 })
  return id
})

// The plan, then a signal gate with what each test adds, then a stage that
// reads its answer.
const signalled = (more: string, after = '') => `process:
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
${more}
    implement:
      needs: gate
${after}
      agent: builder
      prompt: Implement the plan.
`

const waitingAt = (more: string, after = '') =>
  Effect.gen(function* () {
    const { project } = yield* applyProcess(signalled(more, after))
    const { id } = yield* createTask(newTask(project))
    yield* succeed(id, plan)
    return id
  })

// A payload of `alice` at a gate through the API, which a test changes.
const sent = (
  task: string,
  gate: string,
  more: Partial<GateSignal> = {},
): GateSignal => ({
  task,
  gate,
  payload: { merged: true },
  writer: 'person',
  actor: alice,
  board: 'api',
  shown: 'client',
  ...more,
})

// What a fault of an input must leave as it was.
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
        `select gate, entry, state, payload, answered_by, board, shown
           from gates where task = $1 order by gate, entry`,
        [task],
      ),
      timers: yield* database.query(
        'select kind, key from background where task = $1 order by key',
        [task],
      ),
      refusals: yield* database.query(
        'select gate, entry, count from refusals where task = $1',
        [task],
      ),
    }
  })

// What a refusal must leave as it was: the task, its gates and its timers.
const unchangedOf = (task: string) =>
  Effect.map(snapshotOf(task), ({ events: _, refusals: __, ...rest }) => rest)

const refusedOf = (task: string) =>
  Effect.map(eventsOf(task), (events) =>
    events
      .filter(({ type }) => type === 'gate.refused')
      .map(({ payload }) => payload),
  )

const stateOf = (task: string) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      'select state, reason, stage, results from tasks where id = $1',
      [task],
    )
    return row
  })

describe('a payload at a signal gate', () => {
  it.effect(
    'that says merged finishes the fixture and records who sent what',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const id = yield* waitingAtMerged
          const { digest } = yield* readOpenGate(id, 'merged')
          const before = (yield* eventsOf(id)).length
          const reply = yield* signal(id, 'merged', { merged: true })
          assert.isTrue('head' in reply)
          assert.deepStrictEqual((yield* eventsOf(id)).slice(before), [
            {
              type: 'gate.answered',
              payload: {
                gate: 'merged',
                entry: 1,
                state: 'received',
                payload: { merged: true },
                digest,
                role: 'owner',
                board: 'api',
                shown: 'client',
              },
            },
            {
              type: 'condition.evaluated',
              payload: {
                stage: 'merged',
                key: 'passes',
                expression: 'result.payload.merged',
                value: true,
                reads: [{ read: 'result.payload.merged', value: true }],
              },
            },
            { type: 'stage.passed', payload: { stage: 'merged', entry: 1 } },
            { type: 'task.finished', payload: {} },
          ])
          const database = yield* Database
          const [row] = yield* database.query(
            `select state, payload, answered_by, board, shown
               from gates where task = $1 and gate = 'merged'`,
            [id],
          )
          assert.deepStrictEqual(row, {
            state: 'received',
            payload: { merged: true },
            answered_by: alice,
            board: 'api',
            shown: 'client',
          })
          assert.deepStrictEqual(
            yield* database.query(
              'select key from background where task = $1',
              [id],
            ),
            [],
          )
          const [answered] = (yield* readThread(database, id)).filter(
            ({ type }) => type === 'gate.answered',
          )
          assert.strictEqual(answered?.trust, 'person')
          assert.deepStrictEqual(
            (yield* foldTask(database, id)).results.merged,
            { payload: { merged: true } },
          )
          if (!('head' in reply)) return assert.fail('no head')
          assert.isTrue((yield* verifyThread(database, id, reply.head)).fits)
        }),
      ),
  )

  it.effect('that says not merged makes the task need a decision', () =>
    withStore(() =>
      Effect.gen(function* () {
        const id = yield* waitingAtMerged
        yield* signal(id, 'merged', { merged: false })
        assert.deepStrictEqual((yield* typesOf(id)).slice(-4), [
          'gate.answered',
          'condition.evaluated',
          'stage.not_passed',
          'task.needs_decision',
        ])
        assert.deepInclude(yield* stateOf(id), {
          state: 'needs_decision',
          reason: 'not_passed',
          stage: 'merged',
        })
      }),
    ),
  )

  it.effect('passes by its kind when its payload came, whatever it is', () =>
    withStore(() =>
      Effect.gen(function* () {
        // Why the stage after the gate is skipped: the task ends, and the
        // claim of the next task finds no run of this one.
        for (const payload of [false, null, 0, '', []]) {
          const id = yield* waitingAt('', '      when: 1 == 2')
          yield* signal(id, 'gate', payload)
          assert.deepStrictEqual((yield* typesOf(id)).slice(-5), [
            'gate.answered',
            'stage.passed',
            'condition.evaluated',
            'stage.skipped',
            'task.finished',
          ])
          assert.deepInclude(
            (yield* stateOf(id))?.results as object,
            { gate: { payload } },
            JSON.stringify(payload),
          )
        }
      }),
    ),
  )

  it.effect('is read as result by stops of the gate, before the verdict', () =>
    withStore(() =>
      Effect.gen(function* () {
        const id = yield* waitingAt('      stops: result.payload == "abandon"')
        yield* signal(id, 'gate', 'abandon')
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
        const id = yield* waitingAt(
          '',
          '      when: task.results.gate.payload.ship',
        )
        yield* signal(id, 'gate', { ship: false })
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
    'that arrives after the deadline, while the gate is open, is taken',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const id = yield* waitingAtMerged
          yield* TestClock.adjust('15 days')
          assert.isTrue(
            'head' in (yield* signal(id, 'merged', { merged: true })),
          )
          assert.deepInclude(yield* stateOf(id), { state: 'finished' })
        }),
      ),
  )

  it.effect('records the trust level of the writer that the caller gives', () =>
    withStore(() =>
      Effect.gen(function* () {
        const id = yield* waitingAtMerged
        const { digest } = yield* readOpenGate(id, 'merged')
        yield* signalGate(
          sent(id, 'merged', {
            digest,
            writer: 'unknown',
            board: 'cli',
            shown: 'none',
          }),
        )
        const answered = (yield* readThread(yield* Database, id)).findLast(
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

describe('a payload that the engine refuses', () => {
  it.effect('answers not_open before the gate opened and to a repeat', () =>
    withStore(() =>
      Effect.gen(function* () {
        const id = yield* waitingAt('')
        const { digest } = yield* readOpenGate(id, 'gate')
        assert.isTrue(
          'head' in (yield* signalGate(sent(id, 'gate', { digest }))),
        )
        const before = yield* unchangedOf(id)
        assert.deepStrictEqual(
          yield* signalGate(sent(id, 'gate', { digest })),
          { refused: 'not_open' },
        )
        assert.deepStrictEqual(yield* unchangedOf(id), before)
        assert.deepStrictEqual(yield* refusedOf(id), [
          { gate: 'gate', reason: 'not_open', digest },
        ])
        const { project } = yield* applyFiles(yield* fixtureFiles)
        const { id: early } = yield* createTask(newTask(project))
        assert.deepStrictEqual(
          yield* signalGate(sent(early, 'merged', { digest: 'a'.repeat(64) })),
          { refused: 'not_open' },
        )
      }),
    ),
  )

  it.effect(
    'answers digest_missing and digest_mismatch, counts them and changes nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const id = yield* waitingAtMerged
          const { digest } = yield* readOpenGate(id, 'merged')
          const before = yield* unchangedOf(id)
          const cases = [
            [undefined, 'digest_missing'],
            ['', 'digest_missing'],
            [digest.slice(0, 63), 'digest_mismatch'],
            [digest.toUpperCase(), 'digest_mismatch'],
          ] as const
          for (const [given, refused] of cases) {
            assert.deepStrictEqual(
              yield* signalGate(sent(id, 'merged', { digest: given })),
              { refused },
            )
          }
          assert.deepStrictEqual(yield* unchangedOf(id), before)
          // One event for the person and the gate, and the count on the
          // event that closes it.
          assert.deepStrictEqual(yield* refusedOf(id), [
            { gate: 'merged', reason: 'digest_missing' },
          ])
          yield* signal(id, 'merged', { merged: true })
          const closing = (yield* eventsOf(id)).findLast(
            ({ type }) => type === 'gate.answered',
          )
          assert.deepInclude(closing?.payload as object, {
            refusals: [{ actor: alice, count: 4 }],
          })
        }),
      ),
  )

  it.effect('refuses a payload with the digest of an earlier opening', () =>
    withStore(() =>
      Effect.gen(function* () {
        const id = yield* waitingAtMerged
        const first = yield* readOpenGate(id, 'merged')
        yield* moveTask({
          task: id,
          stage: 'merged',
          comment: 'The pull request was opened again.',
          writer: 'person',
          actor: alice,
        })
        const second = yield* readOpenGate(id, 'merged')
        assert.strictEqual(second.entry, 2)
        const before = yield* unchangedOf(id)
        assert.deepStrictEqual(
          yield* signalGate(sent(id, 'merged', { digest: first.digest })),
          { refused: 'digest_mismatch' },
        )
        assert.deepStrictEqual(yield* unchangedOf(id), before)
        assert.isTrue(
          'head' in
            (yield* signalGate(sent(id, 'merged', { digest: second.digest }))),
        )
      }),
    ),
  )

  it.effect(
    'refuses a name that is no gate and the name of an approval as an input, and writes nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const id = yield* waitingAtMerged
          const { digest } = yield* readOpenGate(id, 'merged')
          const before = yield* snapshotOf(id)
          for (const gate of ['mergd', 'check', 'build', 'plan_approval']) {
            const error = yield* Effect.flip(
              signalGate(sent(id, gate, { digest })),
            )
            assert.deepInclude(error, {
              _tag: 'TaskRefusedError',
              input: 'gate',
            })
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
          const id = yield* waitingAtMerged
          const { digest } = yield* readOpenGate(id, 'merged')
          const before = yield* snapshotOf(id)
          for (const kind of ['agent', 'engine', 'service'] as const) {
            const error = yield* Effect.flip(
              signalGate(
                sent(id, 'merged', { digest, actor: { kind, id: 'github' } }),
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
    'refuses a payload larger than one result as an input, and takes one of that size',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const id = yield* waitingAtMerged
          const { digest } = yield* readOpenGate(id, 'merged')
          const before = yield* snapshotOf(id)
          // The canonical form of a text is the text and its two quotes.
          const limit = 256 * 1024
          const error = yield* Effect.flip(
            signalGate(
              sent(id, 'merged', { digest, payload: 'x'.repeat(limit - 1) }),
            ),
          )
          assert.deepInclude(error, {
            _tag: 'TaskRefusedError',
            input: 'payload',
          })
          // Two bytes in UTF-8 for each character: counted in bytes.
          const wide = yield* Effect.flip(
            signalGate(
              sent(id, 'merged', {
                digest,
                payload: 'ü'.repeat(limit / 2),
              }),
            ),
          )
          assert.deepInclude(wide, { input: 'payload' })
          assert.deepStrictEqual(yield* snapshotOf(id), before)
          const reply = yield* signalGate(
            sent(id, 'merged', { digest, payload: 'x'.repeat(limit - 2) }),
          )
          assert.isTrue('head' in reply)
        }),
      ),
  )

  it.effect(
    'refuses a value that the canonical form refuses and a number that is not the same in every language',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const id = yield* waitingAtMerged
          const { digest } = yield* readOpenGate(id, 'merged')
          const before = yield* snapshotOf(id)
          let deep: unknown = true
          for (let level = 0; level < 64; level++) deep = [deep]
          const payloads = [
            undefined,
            { title: 'half \uD800 of a pair' },
            { merged: Number.NaN },
            { count: 10n },
            { at: undefined, merged: () => true },
            deep,
            { merged: true, number: 2 ** 53 },
            [-(2 ** 53)],
            { merged: true, size: 1e300 },
          ]
          for (const payload of payloads) {
            const error = yield* Effect.flip(
              signalGate(sent(id, 'merged', { digest, payload })),
            )
            assert.deepInclude(error, {
              _tag: 'TaskRefusedError',
              input: 'payload',
            })
          }
          assert.deepStrictEqual(yield* snapshotOf(id), before)
          // The largest integer that every language carries is taken.
          assert.isTrue(
            'head' in
              (yield* signalGate(
                sent(id, 'merged', {
                  digest,
                  payload: { merged: true, number: 2 ** 53 - 1, part: 0.5 },
                }),
              )),
          )
        }),
      ),
  )
})

describe('the fold', () => {
  it.effect('gives the gate after a payload', () =>
    withStore(() =>
      Effect.gen(function* () {
        const id = yield* waitingAtMerged
        const { digest } = yield* readOpenGate(id, 'merged')
        yield* signal(id, 'merged', { merged: false })
        const { gates } = yield* foldTask(yield* Database, id)
        assert.deepStrictEqual(gates['merged:1'], {
          state: 'received',
          digest,
          role: 'owner',
          deadline: '1970-01-15T00:00:00.000Z',
          by: alice,
          board: 'api',
          shown: 'client',
          payload: { merged: false },
        })
      }),
    ),
  )

  it.effect('gives a payload of null', () =>
    withStore(() =>
      Effect.gen(function* () {
        const id = yield* waitingAt('')
        yield* signal(id, 'gate', null)
        const { gates } = yield* foldTask(yield* Database, id)
        assert.deepInclude(gates['gate:1'], {
          state: 'received',
          payload: null,
        })
      }),
    ),
  )
})
