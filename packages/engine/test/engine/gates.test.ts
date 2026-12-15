import { assert, describe, it } from '@effect/vitest'
import { DateTime, Effect } from 'effect'
import { decideGate } from '../../src/engine/answer.ts'
import { createTask } from '../../src/engine/create.ts'
import { TaskRefusedError } from '../../src/engine/errors.ts'
import { foldTask } from '../../src/engine/fold.ts'
import { readGate } from '../../src/engine/gates.ts'
import { cancelTask, moveTask } from '../../src/engine/move.ts'
import { walkTask } from '../../src/engine/walk.ts'
import { Database } from '../../src/store/database.ts'
import type { PayloadOf } from '../../src/store/event-types.ts'
import { sha256 } from '../../src/store/hash.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import { withTask } from '../../src/store/with-task.ts'
import {
  applyProcess,
  claimOf,
  eventsOf,
  newTask,
  readOpenGate,
  reject,
  succeed,
} from '../helpers/engine.ts'
import { claimed, report, submit } from '../helpers/runner.ts'
import { applyFiles, fixtureFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

// A plan with a character outside ASCII, so that its size in bytes of UTF-8
// is not its length in characters.
const plan = { plan: 'Füge GET /health hinzu.' }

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

// The row of the gate of a task at an entry, as the table holds it.
const gateRow = (task: string, gate: string, entry = 1) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      `select kind, state, role, subject, subject_stage, subject_field,
              subject_size, salt, digest, deadline, opened_at
         from gates where task = $1 and gate = $2 and entry = $3`,
      [task, gate, entry],
    )
    if (row === undefined) return undefined
    const times = {
      deadline: (row.deadline as Date).toISOString(),
      opened_at: (row.opened_at as Date).toISOString(),
    }
    return { ...row, ...times } as Record<string, unknown>
  })

// The salt of the gate of a task at an entry, as the table holds it.
const saltOf = (task: string, gate: string, entry = 1) =>
  Effect.map(gateRow(task, gate, entry), (row) => String(row?.salt))

// The rows of the actions in the background of a task.
const backgroundOf = (task: string) =>
  Effect.gen(function* () {
    return yield* (yield* Database).query(
      `select kind, key, at from background where task = $1 order by kind, key`,
      [task],
    )
  })

const stateOf = (task: string) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      'select state, stage from tasks where id = $1',
      [task],
    )
    return row
  })

// 72 hours after the start of the test clock, and 7 days after it.
const after72h = '1970-01-04T00:00:00.000Z'
const after7d = '1970-01-08T00:00:00.000Z'

describe('a gate', () => {
  for (const source of ['file', 'result'] as const) {
    it.effect(
      `removing the ${source} empties the whole approval and its salt`,
      () =>
        withStore(() =>
          Effect.gen(function* () {
            const subject =
              source === 'file' ? '' : ', subject: task.results.plan.plan'
            const { project } = yield* applyProcess(
              gated(`      approval: { who: owner, files: [cut]${subject} }`),
            )
            const { id } = yield* createTask(newTask(project))
            const file = {
              stage: 'plan',
              path: 'cut',
              size: 3,
              digest: sha256('cut'),
            }
            const { cursor } = yield* withTask(id, ({ append }) =>
              append({ type: 'artifact.added', actor: alice, payload: file }),
            )
            yield* succeed(id, plan)
            const opening = yield* readOpenGate(id, 'gate')
            assert.deepStrictEqual(opening.subject, {
              ...(source === 'result' && { result: plan.plan }),
              files: [{ ...file, cursor, trust: 'external' }],
            })
            const canonical = JSON.stringify({
              files: [
                {
                  cursor,
                  digest: file.digest,
                  path: 'cut',
                  size: 3,
                  stage: 'plan',
                  trust: 'external',
                },
              ],
              ...(source === 'result' && { result: plan.plan }),
            })
            assert.equal(opening.size, Buffer.byteLength(canonical))
            assert.equal(
              opening.digest,
              sha256(
                `{"entry":1,"gate":"gate","salt":"${opening.salt}","subject":${canonical},"task":"${id}"}`,
              ),
            )
            const ended = (yield* readEvents(id)).find(
              (e) => e.type === 'run.ended',
            )
            assert.isDefined(ended)
            yield* removePayload(
              id,
              source === 'file' ? cursor : ended.cursor,
              'Remove copy',
              alice,
            )
            assert.deepInclude(yield* gateRow(id, 'gate'), {
              subject: null,
              salt: null,
            })
            assert.deepStrictEqual(
              yield* readGate({ task: id, gate: 'gate' }),
              { refused: 'subject_removed' },
            )
          }),
        ),
    )
  }

  for (const [selectors, missing] of [
    ["{ path: notes, optional: true }, 'clips/**', cut", 'clips/**'],
    ['{ path: notes, optional: true }', 'notes'],
  ] as const) {
    it.effect(`a missing ${missing} stops before the gate opens`, () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(
            gated(`      approval: { who: owner, files: [${selectors}] }`),
          )
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, plan)
          assert.isUndefined(yield* gateRow(id, 'gate'))
          assert.deepStrictEqual((yield* eventsOf(id)).at(-1), {
            type: 'task.needs_decision',
            payload: {
              stage: 'gate',
              reason: 'file_fault',
              files: [{ fault: 'missing', paths: [missing] }],
            },
          })
        }),
      ),
    )
  }

  it.effect(
    'opens when the walk enters it: the fixture waits at plan_approval after the plan',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyFiles(yield* fixtureFiles)
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, plan)
          const salt = yield* saltOf(id, 'plan_approval')
          assert.match(salt, /^[0-9a-f]{32}$/u)
          const digest = sha256(
            `{"entry":1,"gate":"plan_approval","salt":"${salt}","subject":{"plan":"Füge GET /health hinzu."},"task":"${id}"}`,
          )
          const size = Buffer.byteLength(
            '{"plan":"Füge GET /health hinzu."}',
            'utf8',
          )
          const events = yield* eventsOf(id)
          assert.deepStrictEqual(events.slice(-3), [
            { type: 'stage.passed', payload: { stage: 'plan', entry: 1 } },
            {
              type: 'stage.entered',
              payload: { stage: 'plan_approval', entry: 1 },
            },
            {
              type: 'gate.opened',
              payload: {
                gate: 'plan_approval',
                entry: 1,
                kind: 'approval',
                role: 'approver',
                deadline: after72h,
                digest,
                subject: { stage: 'plan' },
                size,
              },
            },
          ])
          assert.deepStrictEqual(yield* stateOf(id), {
            state: 'waiting',
            stage: 'plan_approval',
          })
          assert.deepStrictEqual(yield* gateRow(id, 'plan_approval'), {
            kind: 'approval',
            state: 'open',
            role: 'approver',
            subject: plan,
            subject_stage: 'plan',
            subject_field: null,
            subject_size: size,
            salt,
            digest,
            deadline: after72h,
            opened_at: '1970-01-01T00:00:00.000Z',
          })
          // The thread records the event as structure, with the default
          // trust level, and no event holds the salt.
          const thread = yield* readEvents(id)
          const [opened] = thread.filter(({ type }) => type === 'gate.opened')
          assert.strictEqual(opened?.trust, 'external')
          assert.notInclude(JSON.stringify(thread), salt)
          // A task that waits is left alone.
          yield* walkTask(id)
          assert.strictEqual((yield* eventsOf(id)).length, events.length)
          // The fold gives the state and the open gate.
          const folded = yield* foldTask(yield* Database, id)
          assert.strictEqual(folded.state, 'waiting')
          assert.deepStrictEqual(folded.gates, {
            'plan_approval:1': {
              state: 'open',
              digest,
              role: 'approver',
              deadline: after72h,
            },
          })
        }),
      ),
  )

  it.effect(
    'gets a salt of its own at each opening, also with the same subject',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyFiles(yield* fixtureFiles)
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, plan)
          yield* moveTask({
            task: id,
            stage: 'plan',
            comment: 'Hand the same plan in again.',
            writer: 'person',
            actor: alice,
          })
          yield* succeed(id, plan)
          const first = yield* gateRow(id, 'plan_approval', 1)
          const second = yield* gateRow(id, 'plan_approval', 2)
          assert.deepStrictEqual(second?.subject, first?.subject)
          assert.match(String(second?.salt), /^[0-9a-f]{32}$/u)
          assert.notStrictEqual(second?.salt, first?.salt)
          assert.notStrictEqual(second?.digest, first?.digest)
          assert.strictEqual(
            second?.digest,
            sha256(
              `{"entry":2,"gate":"plan_approval","salt":"${String(second?.salt)}","subject":{"plan":"Füge GET /health hinzu."},"task":"${id}"}`,
            ),
          )
          // Another task that opens the same gate with the same subject
          // differs in the salt as well.
          const other = yield* createTask(newTask(project))
          yield* succeed(other.id, plan)
          assert.notStrictEqual(
            yield* saltOf(other.id, 'plan_approval'),
            first?.salt,
          )
        }),
      ),
  )

  it.effect('writes its timer, due at the deadline', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyFiles(yield* fixtureFiles)
        const { id } = yield* createTask(newTask(project))
        yield* succeed(id, plan)
        const timers = yield* backgroundOf(id)
        assert.deepStrictEqual(
          timers.map(({ kind, key, at }) => ({
            kind,
            key,
            at: (at as Date).toISOString(),
          })),
          [{ kind: 'expire', key: 'plan_approval:1', at: after72h }],
        )
      }),
    ),
  )

  it.effect('binds the one field that its subject names', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(
          gated(
            '      approval: { who: owner, timeout: 1h, subject: task.results.plan.plan }',
          ),
        )
        const { id } = yield* createTask(newTask(project))
        yield* succeed(id, plan)
        const digest = sha256(
          `{"entry":1,"gate":"gate","salt":"${yield* saltOf(id, 'gate')}","subject":"Füge GET /health hinzu.","task":"${id}"}`,
        )
        const size = Buffer.byteLength('"Füge GET /health hinzu."', 'utf8')
        assert.deepStrictEqual((yield* eventsOf(id)).at(-1), {
          type: 'gate.opened',
          payload: {
            gate: 'gate',
            entry: 1,
            kind: 'approval',
            role: 'owner',
            deadline: '1970-01-01T01:00:00.000Z',
            digest,
            subject: { stage: 'plan', field: 'plan' },
            size,
          },
        })
        assert.deepInclude(yield* gateRow(id, 'gate'), {
          subject: 'Füge GET /health hinzu.',
          subject_stage: 'plan',
          subject_field: 'plan',
          subject_size: size,
        })
      }),
    ),
  )

  it.effect(
    'at a signal gate has no subject, and without who records the role owner',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(gated('      signal: {}'))
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, plan)
          const digest = sha256(
            `{"entry":1,"gate":"gate","salt":"${yield* saltOf(id, 'gate')}","subject":null,"task":"${id}"}`,
          )
          assert.deepStrictEqual((yield* eventsOf(id)).at(-1), {
            type: 'gate.opened',
            payload: {
              gate: 'gate',
              entry: 1,
              kind: 'signal',
              role: 'owner',
              deadline: after7d,
              digest,
            },
          })
          assert.deepInclude(yield* gateRow(id, 'gate'), {
            kind: 'signal',
            role: 'owner',
            subject: null,
            subject_stage: null,
            subject_field: null,
            subject_size: null,
          })
          assert.deepInclude(yield* stateOf(id), { state: 'waiting' })
        }),
      ),
  )

  it.effect('whose when is false is skipped and gets no row', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(
          gated(`      when: "'big' in task.labels"
      approval: { who: approver }`),
        )
        const { id } = yield* createTask(newTask(project))
        yield* succeed(id, plan)
        assert.deepStrictEqual(
          (yield* eventsOf(id)).slice(-5).map(({ type }) => type),
          [
            'stage.passed',
            'condition.evaluated',
            'stage.skipped',
            'stage.entered',
            'run.queued',
          ],
        )
        assert.isUndefined(yield* gateRow(id, 'gate'))
        assert.deepStrictEqual(yield* backgroundOf(id), [])
      }),
    ),
  )

  it.effect(
    'opens while an earlier run of the task is not yet known to be over',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyFiles(yield* fixtureFiles)
          const { id } = yield* createTask(newTask(project))
          yield* claimed
          yield* moveTask({
            task: id,
            stage: 'merged',
            comment: 'The pull request is open already.',
            writer: 'person',
            actor: alice,
          })
          assert.deepInclude((yield* eventsOf(id)).at(-1), {
            type: 'gate.opened',
          })
          assert.deepInclude(yield* stateOf(id), {
            state: 'waiting',
            stage: 'merged',
          })
        }),
      ),
  )
})

// Asserts that the gate of the task did not open: it has no row, no
// `gate.opened` and no timer, and the task needs a decision at the gate with
// the member that names the subject that is not there. No condition is
// recorded for the subject.
const notOpened = (
  task: string,
  subject: PayloadOf<'task.needs_decision'>['subject'],
  entry = 1,
) =>
  Effect.gen(function* () {
    assert.isUndefined(yield* gateRow(task, 'gate', entry))
    const events = yield* eventsOf(task)
    assert.notInclude(
      events.map(({ type }) => type),
      'gate.opened',
    )
    assert.deepStrictEqual(
      (yield* backgroundOf(task)).filter(({ kind }) => kind === 'expire'),
      [],
    )
    assert.deepStrictEqual(yield* stateOf(task), {
      state: 'needs_decision',
      stage: 'gate',
    })
    assert.deepStrictEqual(events.slice(-2), [
      { type: 'stage.entered', payload: { stage: 'gate', entry } },
      {
        type: 'task.needs_decision',
        payload: { reason: 'expression_error', stage: 'gate', subject },
      },
    ])
    // The fold gives the task that needs a decision, without a gate.
    const folded = yield* foldTask(yield* Database, task)
    assert.strictEqual(folded.state, 'needs_decision')
    assert.strictEqual(folded.reason, 'expression_error')
    assert.deepStrictEqual(folded.gates, {})
  })

describe('a gate whose subject is not there', () => {
  it.effect(
    'does not open on a missing result, which a move reaches without a run of the stages before it',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(
            gated('      approval: { who: approver }'),
          )
          const { id } = yield* createTask(newTask(project))
          yield* moveTask({
            task: id,
            stage: 'gate',
            comment: 'The plan is in the issue.',
            writer: 'person',
            actor: alice,
          })
          yield* notOpened(id, { stage: 'plan', absent: 'missing' })
        }),
      ),
  )

  it.effect('does not open on a field that is null, and names the field', () =>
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
        required: [plan, risk]
        properties:
          plan: { type: string }
          risk: { type: [string, "null"] }
    gate:
      needs: plan
      when: task.results.plan.risk != null
      approval: { who: approver, subject: task.results.plan.risk }
    implement:
      needs: gate
      agent: builder
      prompt: Implement the plan.
`)
        const { id } = yield* createTask(newTask(project))
        yield* succeed(id, { ...plan, risk: null })
        // Without a risk the gate is skipped. A move enters it without
        // reading its `when`.
        assert.deepInclude(yield* stateOf(id), { stage: 'implement' })
        yield* moveTask({
          task: id,
          stage: 'gate',
          comment: 'Approve the plan anyway.',
          writer: 'person',
          actor: alice,
        })
        yield* notOpened(id, { stage: 'plan', field: 'risk', absent: 'null' })
      }),
    ),
  )

  it.effect(
    'does not open on a removed result, and reads it as missing after the move that decides it',
    () =>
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
    implement:
      needs: plan
      agent: builder
      prompt: Implement the plan.
    gate:
      needs: implement
      approval: { who: approver, subject: task.results.plan }
`)
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, plan)
          // Why claimed first: a prompt that would hold the removed plan
          // starts no run until a move decides.
          const implement = yield* claimOf(id)
          const thread = yield* readEvents(id)
          const ended = thread.find(({ type }) => type === 'run.ended')
          assert.isDefined(ended)
          yield* removePayload(id, ended.cursor, 'A secret.', alice)
          yield* submit(implement, {})
          yield* report(implement, { state: 'succeeded' })
          yield* notOpened(id, { stage: 'plan', absent: 'removed' })
          yield* moveTask({
            task: id,
            stage: 'gate',
            comment: 'Ask again without the plan.',
            writer: 'person',
            actor: alice,
          })
          yield* notOpened(id, { stage: 'plan', absent: 'missing' }, 2)
        }),
      ),
  )
})

describe('reading a gate', () => {
  it.effect(
    'gives the open gate at the entry at which the task stands, and changes nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyFiles(yield* fixtureFiles)
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, plan)
          const events = (yield* eventsOf(id)).length
          const salt = yield* saltOf(id, 'plan_approval')
          const read = yield* readGate({ task: id, gate: 'plan_approval' })
          assert.deepStrictEqual(
            'refused' in read
              ? read
              : { ...read, deadline: DateTime.formatIso(read.deadline) },
            {
              kind: 'approval',
              gate: 'plan_approval',
              entry: 1,
              description: 'A person approves every plan.',
              role: 'approver',
              deadline: after72h,
              subject: plan,
              size: Buffer.byteLength(
                '{"plan":"Füge GET /health hinzu."}',
                'utf8',
              ),
              salt,
              digest: sha256(
                `{"entry":1,"gate":"plan_approval","salt":"${salt}","subject":{"plan":"Füge GET /health hinzu."},"task":"${id}"}`,
              ),
            },
          )
          assert.strictEqual((yield* eventsOf(id)).length, events)
          // The helper of the tests gives the same.
          assert.strictEqual(
            (yield* readOpenGate(id, 'plan_approval')).digest,
            'refused' in read ? undefined : read.digest,
          )
        }),
      ),
  )

  it.effect(
    'gives a gate that opened before gates had a salt, with its digest and without a salt',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { project } = yield* applyFiles(yield* fixtureFiles)
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, plan)
          // The row as a gate has it that opened before the column of the
          // salt: a digest, and no salt to work it out from.
          const stored = (yield* gateRow(id, 'plan_approval'))?.digest
          yield* owner.query('update gates set salt = null where task = $1', [
            id,
          ])
          const read = yield* readOpenGate(id, 'plan_approval')
          assert.strictEqual(read.digest, stored)
          assert.deepStrictEqual(read.subject, plan)
          assert.notProperty(read, 'salt')
        }),
      ),
  )

  it.effect('answers not_open for a gate without an open row', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyFiles(yield* fixtureFiles)
        const { id } = yield* createTask(newTask(project))
        assert.deepStrictEqual(
          yield* readGate({ task: id, gate: 'plan_approval' }),
          { refused: 'not_open' },
        )
        assert.deepStrictEqual(yield* readGate({ task: id, gate: 'merged' }), {
          refused: 'not_open',
        })
      }),
    ),
  )

  it.effect('answers not_open once the task stands at another stage', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyFiles(yield* fixtureFiles)
        const { id } = yield* createTask(newTask(project))
        yield* succeed(id, plan)
        yield* moveTask({
          task: id,
          stage: 'plan',
          comment: 'The plan misses the tests.',
          writer: 'person',
          actor: alice,
        })
        assert.deepStrictEqual(
          yield* readGate({ task: id, gate: 'plan_approval' }),
          { refused: 'not_open' },
        )
      }),
    ),
  )

  it.effect('answers not_open once the task is cancelled', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyFiles(yield* fixtureFiles)
        const { id } = yield* createTask(newTask(project))
        yield* succeed(id, plan)
        yield* cancelTask({ task: id, writer: 'person', actor: alice })
        assert.deepStrictEqual(
          yield* readGate({ task: id, gate: 'plan_approval' }),
          { refused: 'not_open' },
        )
      }),
    ),
  )

  it.effect('refuses a name that is no gate of the process as an input', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyFiles(yield* fixtureFiles)
        const { id } = yield* createTask(newTask(project))
        for (const gate of ['plan', 'planning', 'nowhere', 'constructor']) {
          const error = yield* Effect.flip(readGate({ task: id, gate }))
          assert.instanceOf(error, TaskRefusedError)
          assert.strictEqual(
            error instanceof TaskRefusedError ? error.input : undefined,
            'gate',
          )
        }
      }),
    ),
  )
})

// The events of a thread with their trust levels.
const readEvents = (task: string) =>
  Effect.gen(function* () {
    return yield* readThread(yield* Database, task)
  })

describe('a move and a cancel at an open gate', () => {
  // The rows of the timers and the refusals of a task.
  const timersAndRefusalsOf = (task: string) =>
    Effect.gen(function* () {
      const database = yield* Database
      return {
        timers: yield* backgroundOf(task),
        refusals: yield* database.query(
          'select gate, entry, count from refusals where task = $1',
          [task],
        ),
      }
    })

  // A decision at plan_approval with a wrong digest, which is refused.
  const bob = { kind: 'user', id: 'bob', name: 'bob' } as const
  const refusedBy = (task: string, actor: typeof bob | typeof alice) =>
    decideGate({
      task,
      gate: 'plan_approval',
      decision: 'approved',
      digest: 'b'.repeat(64),
      writer: 'person',
      actor,
      board: 'api',
      shown: 'client',
    })

  it.effect(
    'refuses a move without a comment or with white space only, and writes nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyFiles(yield* fixtureFiles)
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, plan)
          const events = (yield* eventsOf(id)).length
          const before = yield* gateRow(id, 'plan_approval')
          for (const comment of [undefined, '', ' \n\t ']) {
            const error = yield* Effect.flip(
              moveTask({
                task: id,
                stage: 'plan',
                comment,
                writer: 'person',
                actor: alice,
              }),
            )
            assert.instanceOf(error, TaskRefusedError)
            assert.strictEqual(
              error instanceof TaskRefusedError ? error.input : undefined,
              'comment',
            )
          }
          assert.strictEqual((yield* eventsOf(id)).length, events)
          assert.deepStrictEqual(yield* gateRow(id, 'plan_approval'), before)
          assert.deepStrictEqual(yield* stateOf(id), {
            state: 'waiting',
            stage: 'plan_approval',
          })
        }),
      ),
  )

  it.effect(
    'closes the gate with the reason moved before task.moved, which names it, and carries the refusals',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyFiles(yield* fixtureFiles)
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, plan)
          yield* refusedBy(id, bob)
          yield* refusedBy(id, alice)
          yield* refusedBy(id, bob)
          const from = (yield* eventsOf(id)).length
          yield* moveTask({
            task: id,
            stage: 'plan',
            comment: 'The plan misses the tests.',
            writer: 'person',
            actor: alice,
          })
          assert.deepStrictEqual((yield* eventsOf(id)).slice(from, from + 3), [
            {
              type: 'gate.closed',
              payload: {
                gate: 'plan_approval',
                entry: 1,
                reason: 'moved',
                refusals: [
                  { actor: alice, count: 1 },
                  { actor: bob, count: 2 },
                ],
              },
            },
            {
              type: 'task.moved',
              payload: {
                from: 'plan_approval',
                to: 'plan',
                gates: ['plan_approval'],
              },
            },
            {
              type: 'comment.added',
              payload: { text: 'The plan misses the tests.' },
            },
          ])
          const [closed] = (yield* readEvents(id)).filter(
            ({ type }) => type === 'gate.closed',
          )
          assert.strictEqual(closed?.trust, 'external')
          assert.strictEqual(
            (yield* gateRow(id, 'plan_approval'))?.state,
            'closed',
          )
          // The timer of the gate and the rows of its refusals are gone; the
          // run of plan has none.
          assert.deepStrictEqual(yield* timersAndRefusalsOf(id), {
            timers: [],
            refusals: [],
          })
          // The fold gives the closed gate.
          const { gates } = yield* foldTask(yield* Database, id)
          assert.strictEqual(gates['plan_approval:1']?.state, 'closed')
        }),
      ),
  )

  it.effect(
    'closes the gate with the reason cancelled without a comment, and task.cancelled names it',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyFiles(yield* fixtureFiles)
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, plan)
          const from = (yield* eventsOf(id)).length
          yield* cancelTask({ task: id, writer: 'person', actor: alice })
          assert.deepStrictEqual((yield* eventsOf(id)).slice(from), [
            {
              type: 'gate.closed',
              payload: { gate: 'plan_approval', entry: 1, reason: 'cancelled' },
            },
            { type: 'task.cancelled', payload: { gates: ['plan_approval'] } },
          ])
          assert.deepStrictEqual(yield* timersAndRefusalsOf(id), {
            timers: [],
            refusals: [],
          })
          const folded = yield* foldTask(yield* Database, id)
          assert.strictEqual(folded.state, 'cancelled')
          assert.strictEqual(folded.gates['plan_approval:1']?.state, 'closed')
          // A decision that arrives afterwards is refused and recorded.
          const before = (yield* eventsOf(id)).length
          assert.deepInclude(yield* approveLate(id), {
            refused: 'not_open',
          })
          assert.deepStrictEqual((yield* eventsOf(id)).slice(before), [
            {
              type: 'gate.refused',
              payload: {
                gate: 'plan_approval',
                reason: 'not_open',
                digest: firstDigestOf(folded),
              },
            },
          ])
        }),
      ),
  )

  it.effect(
    'names no gate in task.moved and task.cancelled when the task waits at none',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyFiles(yield* fixtureFiles)
          const { id } = yield* createTask(newTask(project))
          yield* moveTask({
            task: id,
            stage: 'plan',
            writer: 'person',
            actor: alice,
          })
          yield* cancelTask({ task: id, writer: 'person', actor: alice })
          const events = yield* eventsOf(id)
          assert.notInclude(
            events.map(({ type }) => type),
            'gate.closed',
          )
          assert.deepStrictEqual(
            events.filter(({ type }) => type.startsWith('task.')).slice(1),
            [
              { type: 'task.moved', payload: { from: 'plan', to: 'plan' } },
              { type: 'task.cancelled', payload: {} },
            ],
          )
        }),
      ),
  )

  it.effect(
    'refuses a decision after a move with not_open, and records it',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyFiles(yield* fixtureFiles)
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, plan)
          const { digest } = yield* readOpenGate(id, 'plan_approval')
          yield* moveTask({
            task: id,
            stage: 'plan',
            comment: 'Again.',
            writer: 'person',
            actor: alice,
          })
          const before = (yield* eventsOf(id)).length
          assert.deepInclude(yield* approveLate(id, digest), {
            refused: 'not_open',
          })
          assert.deepStrictEqual(
            (yield* eventsOf(id)).slice(before).map(({ type }) => type),
            ['gate.refused'],
          )
        }),
      ),
  )

  it.effect(
    'from an open gate to the same gate closes the entry and opens the next, and the result of the gate stays what the earlier entry left',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyFiles(yield* fixtureFiles)
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, plan)
          yield* reject(id, 'plan_approval', 'Too broad.')
          yield* succeed(id, plan)
          const second = yield* readOpenGate(id, 'plan_approval')
          yield* moveTask({
            task: id,
            stage: 'plan_approval',
            comment: 'Ask again.',
            writer: 'person',
            actor: alice,
          })
          const third = yield* readOpenGate(id, 'plan_approval')
          assert.strictEqual(third.entry, 3)
          assert.deepStrictEqual(third.subject, second.subject)
          assert.notStrictEqual(third.digest, second.digest)
          assert.strictEqual(
            (yield* gateRow(id, 'plan_approval', 2))?.state,
            'closed',
          )
          const [row] = yield* (yield* Database).query(
            'select results from tasks where id = $1',
            [id],
          )
          assert.deepStrictEqual(
            (row?.results as Record<string, unknown> | undefined)
              ?.plan_approval,
            { approved: false, rejected: true },
          )
          // Only the timer of the new entry is left.
          assert.deepStrictEqual(
            (yield* backgroundOf(id)).map(({ kind, key }) => ({ kind, key })),
            [{ kind: 'expire', key: 'plan_approval:3' }],
          )
        }),
      ),
  )
})

// The digest of the first entry of plan_approval, as the fold gives it.
const firstDigestOf = (folded: { gates: Record<string, { digest: string }> }) =>
  folded.gates['plan_approval:1']?.digest

// An approval of plan_approval as alice with a digest, or with the digest
// of its first entry, after the gate closed.
const approveLate = (task: string, digest?: string) =>
  Effect.gen(function* () {
    const folded = yield* foldTask(yield* Database, task)
    return yield* decideGate({
      task,
      gate: 'plan_approval',
      decision: 'approved',
      digest: digest ?? firstDigestOf(folded),
      writer: 'person',
      actor: alice,
      board: 'api',
      shown: 'client',
    })
  })
