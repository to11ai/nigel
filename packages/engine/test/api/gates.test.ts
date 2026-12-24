import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { apiClient } from '../../src/api/client.ts'
import { ContentCheck } from '../../src/api/content.ts'
import { apiRoutes, listenForApi } from '../../src/api/server.ts'
import { createTask } from '../../src/engine/create.ts'
import { Admission } from '../../src/runs/admission.ts'
import { Database, NoAnswerError } from '../../src/store/database.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread, threadHead } from '../../src/store/thread.ts'
import { TransactionClock } from '../../src/store/transaction-clock.ts'
import { newTask, succeed } from '../helpers/engine.ts'
import { applyFiles, fixtureFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

const gate = 'plan_approval'
it('authenticates every gate route and refuses caller attribution', async () => {
  const app = apiRoutes(4321, 'local-control', {
    query: () => Effect.die('Unexpected query'),
    transaction: () => Effect.die('Unexpected transaction'),
  })
  const path = '/tasks/id/gates/approve'
  const headers = { host: '127.0.0.1:4321', 'content-type': 'application/json' }
  assert.equal((await app.request(path, { headers })).status, 401)
  for (const [route, input] of [
    ['signal', { payload: { actor: 'data' } }],
    ['decision', { decision: 'approved' }],
  ] as const) {
    const url = `${path}/${route}`
    assert.equal(
      (await app.request(url, { headers, method: 'POST' })).status,
      401,
    )
    const post = (body: unknown) =>
      app.request(url, {
        headers: { ...headers, authorization: 'Bearer local-control' },
        method: 'POST',
        body: JSON.stringify(body),
      })
    for (const field of ['actor', 'role', 'writer', 'trust']) {
      const response = await post({ ...input, [field]: 'owner' })
      assert.equal(response.status, 422)
      assert.equal((await response.json()).error.field, field)
    }
    assert.equal((await post(input)).status, 503)
  }
})
const client = Effect.fnUntraced(function* (db: Database['Service']) {
  const port = yield* listenForApi('local-control', db, {
    writes: {
      user: alice,
      clock: yield* TransactionClock,
      admission: yield* Admission,
      content: ContentCheck.local(
        Effect.succeed({
          token: 'local-control',
          stored: new Map(),
          declared: [],
          environment: {},
        }),
      ),
    },
  })
  return apiClient(port, 'local-control')
})

const waiting = Effect.gen(function* () {
  const { project } = yield* applyFiles(yield* fixtureFiles)
  const { id } = yield* createTask(newTask(project))
  yield* succeed(id, { plan: 'Go' })
  const db = yield* Database
  return { id, db, api: yield* client(db) }
})

it.effect(
  'distinguishes lookup and transaction failures from a lost gate commit',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, db, api } = yield* waiting
        const { digest } = yield* api.gate(id, gate)
        const lost = new NoAnswerError({ message: 'private', cause: null })
        let transactions = 0
        for (const point of ['lookup', 'transaction', 'commit']) {
          const caller = yield* client({
            query: point === 'lookup' ? () => Effect.fail(lost) : db.query,
            transaction: (body) => {
              transactions++
              return point === 'transaction'
                ? Effect.fail(lost)
                : db.transaction(body).pipe(Effect.andThen(Effect.fail(lost)))
            },
          })
          const error = yield* Effect.flip(
            caller.decideGate(id, gate, { digest, decision: 'approved' }),
          )
          if (point === 'commit')
            assert.equal(error._tag, 'OutcomeUnknownError')
          else {
            if (error._tag !== 'ApiError')
              return assert.fail('expected an explicit failure')
            assert.equal(error.status, 503)
            assert.equal(error.error.code, 'unavailable')
          }
        }
        assert.equal(transactions, 2)
        assert.lengthOf(
          (yield* readThread(db, id)).filter((e) => e.type === 'gate.answered'),
          1,
        )
      }),
    ),
)

it.effect('checks the complete opening and keeps legacy digests', () =>
  withStore(({ owner: db }) =>
    Effect.gen(function* () {
      const { api, id } = yield* waiting
      const opening = yield* api.gate('issue-to-pr#1', gate)
      assert.deepInclude(opening, {
        task: id,
        gate,
        entry: 1,
        kind: 'approval',
        role: 'approver',
        subject: { plan: 'Go' },
        size: 13,
        description: 'A person approves every plan.',
      })
      assert.match(opening.salt ?? '', /^[a-f0-9]{32}$/)
      assert.equal(opening.digest, (yield* api.task(id)).gates[0]?.digest)
      yield* db.query(
        `update gates set subject = '{"plan":"No"}' where task = $1`,
        [id],
      )
      assert.equal(
        (yield* Effect.flip(api.gate(id, gate)))._tag,
        'IntegrityError',
      )
      yield* db.query('update gates set salt = null where task = $1', [id])
      const legacy = yield* api.gate(id, gate)
      assert.isUndefined(legacy.salt)
      assert.equal(legacy.digest, opening.digest)
    }),
  ),
)

it.effect(
  'returns the answer cursor before the resulting head for approval and merge',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { api, id, db } = yield* waiting
        const { digest } = yield* api.gate(id, gate)
        const approved = yield* api.decideGate('issue-to-pr#1', gate, {
          digest,
          decision: 'approved',
          board: 'cli',
          shown: 'client',
          note: 'Check local-control',
        })
        assert.deepEqual(approved.masking, { replacements: 1 })
        assert.deepEqual(approved.head, yield* threadHead(db, id))
        assert.notEqual(approved.cursor, approved.head.cursor)
        const event = (yield* readThread(db, id)).find(
          (e) => e.cursor === approved.cursor,
        )
        assert.deepInclude(event, {
          type: 'gate.answered',
          actor: alice,
          trust: 'person',
        })
        assert.deepInclude(event?.payload, {
          role: 'approver',
          board: 'cli',
          shown: 'client',
          note: 'Check ***',
        })
        yield* succeed(id, { pr_url: 'https://example.com/acme/api/pull/7' })
        yield* succeed(id, { ok: true, exit_code: 0 })
        const merge = yield* api.gate(id, 'merged')
        assert.isNull(merge.subject)
        const received = yield* api.signalGate(id, 'merged', {
          digest: merge.digest,
          payload: { commit_id: ['local-control'] },
        })
        assert.deepEqual(received.head, yield* threadHead(db, id))
        assert.deepEqual(received.masking, { replacements: 1 })
        const signal = (yield* readThread(db, id)).find(
          (e) => e.cursor === received.cursor,
        )
        assert.deepInclude(signal?.payload, {
          state: 'received',
          role: 'owner',
          board: 'api',
          shown: 'none',
          payload: { commit_id: ['***'] },
        })
      }),
    ),
)

it.effect(
  'records a missing digest once and never substitutes one after a stale answer',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { api, id } = yield* waiting
        const reject = (digest?: string) =>
          api.decideGate(id, gate, {
            decision: 'rejected',
            ...(digest && { digest }),
          })
        const before = yield* api.task(id)
        const invalid = yield* Effect.flip(reject('bad\0digest'))
        assert.deepInclude(invalid, { _tag: 'ApiError', status: 422 })
        assert.deepEqual((yield* api.task(id)).head, before.head)
        const missing = yield* Effect.flip(reject())
        const { head } = yield* api.task(id)
        assert.deepInclude(missing, { status: 409 })
        if (missing._tag !== 'ApiError') return assert.fail('expected refusal')
        assert.deepInclude(missing.error, {
          code: 'digest_missing',
          field: 'digest',
          committed: { type: 'gate.refused', cursor: head.cursor },
        })
        assert.deepInclude(yield* api.event(id, head.cursor), {
          type: 'gate.refused',
          actor: alice,
          trust: 'person',
          payload: { gate, reason: 'digest_missing' },
        })
        const stale = yield* Effect.flip(reject('stale'))
        if (stale._tag !== 'ApiError') return assert.fail('expected refusal')
        assert.deepInclude(stale.error, {
          code: 'digest_mismatch',
          committed: { counted: true },
        })
        assert.deepEqual((yield* api.task(id)).head, head)
        const { digest } = yield* api.gate(id, gate)
        assert.equal(digest, before.gates[0]?.digest)
        const answer = yield* reject(digest)
        const event = yield* api.event(id, answer.cursor)
        assert.deepInclude(event, {
          type: 'gate.answered',
          actor: alice,
          trust: 'person',
        })
        assert.deepInclude(event.payload, {
          state: 'rejected',
          role: 'approver',
          digest,
          refusals: [{ actor: alice, count: 2 }],
        })
      }),
    ),
)

it.effect('refuses a removed subject both before and after inspection', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { api, id, db } = yield* waiting
      const { digest } = yield* api.gate(id, gate)
      const result = yield* api.result(id, 'plan')
      yield* removePayload(id, result.cursor, 'Remove plan.', alice)
      const read = yield* Effect.flip(api.gate(id, gate))
      if (read._tag !== 'ApiError') return assert.fail('expected refusal')
      assert.equal(read.error.code, 'subject_removed')
      assert.isUndefined(read.error.committed)
      const write = yield* Effect.flip(
        api.decideGate(id, gate, { digest, decision: 'approved' }),
      )
      if (write._tag !== 'ApiError') return assert.fail('expected refusal')
      const refused = (yield* readThread(db, id)).find(
        (e) => e.type === 'gate.refused',
      )
      assert.isDefined(refused)
      assert.deepInclude(write.error, {
        code: 'subject_removed',
        committed: { type: 'gate.refused', cursor: refused.cursor },
      })
    }),
  ),
)
