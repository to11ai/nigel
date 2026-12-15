import { assert, it } from '@effect/vitest'
import { Effect, Result } from 'effect'
import { apiClient } from '../../src/api/client.ts'
import { ContentCheck } from '../../src/api/content.ts'
import { apiRoutes, listenForApi } from '../../src/api/server.ts'
import { moveTask } from '../../src/engine/move.ts'
import { Admission } from '../../src/runs/admission.ts'
import { giveBack } from '../../src/runs/give-back.ts'
import { Database, NoAnswerError } from '../../src/store/database.ts'
import { readThread } from '../../src/store/thread.ts'
import { TransactionClock } from '../../src/store/transaction-clock.ts'
import { createProjectAndTask } from '../helpers/engine.ts'
import { call, claimed } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'

const token = 'local-control'
const client = Effect.fnUntraced(function* (user = alice) {
  const port = yield* listenForApi(token, yield* Database, {
    writes: {
      user,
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
  return apiClient(port, token)
})

it.effect(
  'returns the comment event and destination without claiming delivery',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const api = yield* client()
        const first = yield* api.comment('issue-to-pr#1', {
          text: `Check ${token}`,
        })
        yield* claimed
        const second = yield* api.comment(task, { text: 'Check again' })
        const events = yield* readThread(yield* Database, task)
        const comments = events.filter((e) => e.type === 'comment.added')
        assert.lengthOf(comments, 2)
        assert.isDefined(comments[0])
        assert.isDefined(comments[1])
        assert.deepInclude(comments[0], {
          actor: alice,
          trust: 'person',
          payload: { text: 'Check ***' },
        })
        assert.deepEqual(first, {
          cursor: comments[0].cursor,
          destination: 'thread',
          masking: { replacements: 1 },
        })
        assert.deepEqual(second, {
          cursor: comments[1].cursor,
          destination: 'run',
        })
        assert.isFalse(events.some((e) => e.type === 'steering.delivered'))
      }),
    ),
)

it.effect(
  'keeps the winning closure and identifies only the late answer as a comment',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        yield* call(yield* claimed, 'ask', {
          questions: [{ text: 'Port?', to: ['bob'] }, { text: 'Host?' }],
        })
        const api = yield* client()
        const bob = { kind: 'user', id: 'bob' } as const
        const other = yield* client(bob)
        const answer = yield* api.answer(task, 1, { text: `Use ${token}` })
        assert.deepEqual(answer.head, (yield* api.task(task)).head)
        const early = yield* Effect.flip(other.skip(task, 1))
        assert.deepInclude(early, {
          status: 409,
          error: {
            code: 'not_open',
            message: 'Question is no longer open.',
            details: { state: 'answered', by: alice },
          },
        })
        const skip = yield* other.skip(task, 2)
        assert.deepEqual(skip.head, (yield* api.task(task)).head)
        const late = yield* Effect.flip(
          api.answer(task, 2, { text: `Use ${token}` }),
        )
        const events = yield* readThread(yield* Database, task)
        assert.deepInclude(
          events.find((e) => e.cursor === answer.cursor),
          {
            type: 'question.answered',
            actor: alice,
            trust: 'person',
            payload: { number: 1, text: 'Use ***', as_owner: true },
          },
        )
        assert.deepInclude(
          events.find((e) => e.cursor === skip.cursor),
          { type: 'question.skipped', actor: bob },
        )
        const comment = events.at(-1)
        assert.isDefined(comment)
        assert.deepInclude(comment, {
          type: 'comment.added',
          payload: { text: 'Use ***' },
        })
        assert.deepInclude(late, { status: 409 })
        if (late._tag !== 'ApiError')
          return assert.fail('Expected a recorded refusal')
        assert.deepInclude(late.error, {
          code: 'not_open',
          details: { state: 'skipped', by: bob },
          committed: {
            type: 'comment.added',
            cursor: comment.cursor,
            destination: 'run',
            masking: { replacements: 1 },
          },
        })
        assert.lengthOf(
          events.filter((e) => e.type === 'answer.refused'),
          1,
        )
        assert.deepEqual((yield* api.task(task)).questions, [])
      }),
    ),
)

it.effect(
  'refuses a queued run and separates the redirect from the resulting skips',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const api = yield* client()
        const refused = yield* Effect.flip(
          api.redirect(task, { run: 'old', text: 'Stop' }),
        )
        if (refused._tag !== 'ApiError')
          return assert.fail('Expected a conflict')
        assert.equal(refused.status, 409)
        assert.equal(refused.error.code, 'no_live_run')
        yield* call(yield* claimed, 'ask', { questions: [{ text: 'Port?' }] })
        const run = (yield* api.task(task)).run?.id
        assert.isDefined(run)
        const reply = yield* api.redirect(task, { run, text: `Use ${token}` })
        const events = yield* readThread(yield* Database, task)
        assert.deepInclude(
          events.find((e) => e.cursor === reply.cursor),
          {
            type: 'redirect.requested',
            actor: alice,
            payload: { text: 'Use ***' },
          },
        )
        assert.notEqual(reply.cursor, reply.head.cursor)
        assert.deepEqual(reply.head, (yield* api.task(task)).head)
        assert.deepEqual(reply.masking, { replacements: 1 })
      }),
    ),
)

it.effect(
  'binds a redirect to a run across attempts but never across replacements',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const api = yield* client()
        const first = yield* claimed
        const run = (yield* api.task(task)).run?.id
        assert.equal(run, first.run)
        assert.isDefined(run)
        const input = { run, text: 'Change direction' }
        yield* giveBack({ run, attempt: first.attempt, activeMs: 0 })
        const queued = yield* api.task(task)
        const absent = yield* Effect.flip(api.redirect(task, input))
        assert.deepInclude(absent, { status: 409 })
        assert.equal(
          absent._tag === 'ApiError' && absent.error.code,
          'no_live_run',
        )
        assert.deepEqual((yield* api.task(task)).head, queued.head)
        const second = yield* claimed
        assert.equal(second.attempt, 2)
        yield* api.redirect(task, input)
        yield* giveBack({ run, attempt: second.attempt, activeMs: 0 })
        yield* moveTask({ task, stage: 'plan', actor: alice, writer: 'person' })
        const replacement = yield* claimed
        assert.notEqual(replacement.run, run)
        yield* call(replacement, 'ask', { questions: [{ text: 'Port?' }] })
        const before = yield* api.task(task)
        const stale = yield* Effect.flip(api.redirect(task, input))
        assert.deepInclude(stale, { status: 409 })
        assert.equal(stale._tag === 'ApiError' && stale.error.code, 'stale_run')
        assert.deepEqual((yield* api.task(task)).head, before.head)
      }),
    ),
)

it.effect('returns the original head when two answers race', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { task } = yield* createProjectAndTask
      yield* call(yield* claimed, 'ask', { questions: [{ text: 'Port?' }] })
      const users = [alice, { kind: 'user', id: 'bob' } as const]
      const results = yield* Effect.forEach(
        users,
        (user) =>
          Effect.gen(function* () {
            const api = yield* client(user)
            return yield* Effect.result(api.answer(task, 1, { text: user.id }))
          }),
        { concurrency: 'unbounded' },
      )
      const winner = results.find(Result.isSuccess)
      const loser = results.find(Result.isFailure)
      assert.isDefined(winner)
      assert.isDefined(loser)
      if (loser.failure._tag !== 'ApiError')
        return assert.fail('Expected a refusal')
      const events = yield* readThread(yield* Database, task)
      const answered = events.filter((e) => e.type === 'question.answered')
      assert.lengthOf(answered, 1)
      assert.equal(winner.success.cursor, answered[0]?.cursor)
      assert.equal(winner.success.head.cursor, events.at(-3)?.cursor)
      assert.deepEqual(loser.failure.error.details?.by, answered[0]?.actor)
      assert.equal(loser.failure.error.committed?.cursor, events.at(-1)?.cursor)
    }),
  ),
)

it.effect(
  'rejects unknown questions and invalid text without changing the head',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const api = yield* client()
        const before = yield* api.task(task)
        for (const [field, action] of [
          ['question', Effect.flip(api.answer(task, 1, { text: 'Yes' }))],
          ['question', Effect.flip(api.skip(task, 1.5))],
          ['text', Effect.flip(api.comment(task, { text: '\u0000' }))],
          ['text', Effect.flip(api.answer(task, 1, { text: ' ' }))],
          [
            'text',
            Effect.flip(
              api.redirect(task, { run: 'old', text: 'é'.repeat(32769) }),
            ),
          ],
        ] as const) {
          const failure = yield* action
          if (failure._tag !== 'ApiError')
            return assert.fail('Expected an input fault')
          assert.equal(failure.status, 422)
          assert.equal(failure.error.field, field)
        }
        assert.deepEqual((yield* api.task(task)).head, before.head)
      }),
    ),
)

it('refuses caller identity, trust and owner before reaching the engine', async () => {
  const app = apiRoutes(4321, token, {
    query: () => Effect.die('Unexpected query'),
    transaction: () => Effect.die('Unexpected transaction'),
  })
  for (const route of [
    'comments',
    'redirect',
    'questions/1/answer',
    'questions/1/skip',
  ]) {
    for (const field of ['actor', 'trust', 'owner', 'keepPossibleSecrets']) {
      const response = await app.request(`/tasks/example/${route}`, {
        method: 'POST',
        headers: {
          host: '127.0.0.1:4321',
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          [field]: true,
          text: 'Check',
          run: route === 'redirect' ? 'target' : undefined,
        }),
      })
      assert.equal(response.status, 422)
      assert.include((await response.json()).error, {
        code: 'invalid_input',
        field,
      })
    }
  }
  const missing = await app.request('/tasks/example/redirect', {
    method: 'POST',
    headers: {
      host: '127.0.0.1:4321',
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ text: 'Stop' }),
  })
  assert.equal(missing.status, 422)
  assert.equal((await missing.json()).error.field, 'run')
})

it.effect(
  'distinguishes an unavailable database from a lost commit reply without retrying',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const database = yield* Database
        const lost = new NoAnswerError({ message: 'private', cause: null })
        let transactions = 0
        for (const committed of [false, true]) {
          const api = yield* client().pipe(
            Effect.provideService(Database, {
              query: database.query,
              transaction: (body) => {
                transactions++
                return committed
                  ? database
                      .transaction(body)
                      .pipe(Effect.andThen(Effect.fail(lost)))
                  : Effect.fail(lost)
              },
            }),
          )
          const failure = yield* Effect.flip(
            api.comment(task, { text: 'Check' }),
          )
          assert.equal(
            failure._tag,
            committed ? 'OutcomeUnknownError' : 'ApiError',
          )
          if (failure._tag === 'ApiError') assert.equal(failure.status, 503)
        }
        assert.equal(transactions, 2)
        assert.lengthOf(
          (yield* readThread(database, task)).filter(
            (e) => e.type === 'comment.added',
          ),
          1,
        )
      }),
    ),
)
