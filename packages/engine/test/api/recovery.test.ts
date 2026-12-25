import { assert, it } from '@effect/vitest'
import { Clock, Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { apiClient } from '../../src/api/client.ts'
import { ContentCheck } from '../../src/api/content.ts'
import { apiRoutes, listenForApi } from '../../src/api/server.ts'
import { workStep } from '../../src/engine/background.ts'
import { createTask } from '../../src/engine/create.ts'
import { Admission } from '../../src/runs/admission.ts'
import { confirmOver } from '../../src/runs/confirm.ts'
import { giveBack } from '../../src/runs/give-back.ts'
import { inspectExecution } from '../../src/runs/recovery.ts'
import { Database, NoAnswerError } from '../../src/store/database.ts'
import { readThread } from '../../src/store/thread.ts'
import { TransactionClock } from '../../src/store/transaction-clock.ts'
import { invoke } from '../cli/task.ts'
import {
  applyProcess,
  chain,
  createProjectAndTask,
  newTask,
  queuedRun,
  succeed,
} from '../helpers/engine.ts'
import { claimed, report } from '../helpers/runner.ts'
import { applyFiles, fixtureFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

const token = 'local-control'
it('authenticates every recovery action and refuses unexpected fields before execution', async () => {
  const app = apiRoutes(4321, token, {
    query: () => Effect.die('Unexpected query'),
    transaction: () => Effect.die('Unexpected transaction'),
  })
  const headers = { host: '127.0.0.1:4321', 'content-type': 'application/json' }
  for (const [action, input] of Object.entries({
    raise: { duration_ms: 10 },
    retry: { failure: '1' },
    cancel: {},
    'accept-risk': { inspection: 'e7.12345678', note: 'Checked.' },
    move: { stage: 'plan' },
    result: { stage: 'plan', result: { plan: 'Go' }, comment: 'Checked' },
    'remove-payload': { cursor: 'e1.12345678', reason: 'Private' },
  })) {
    const path = `/tasks/example/${action}`
    const post = (body: object) =>
      app.request(path, {
        method: 'POST',
        headers: { ...headers, authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      })
    assert.equal(
      (await app.request(path, { method: 'POST', headers })).status,
      401,
    )
    const reply = await post({ ...input, actor: alice })
    assert.equal(reply.status, 422)
    assert.equal((await reply.json()).error.field, 'actor')
    assert.equal((await post(input)).status, 503)
    if (action === 'retry') assert.equal((await post({})).status, 422)
    if (action === 'remove-payload')
      assert.equal((await post({ cursor: 'e1.12345678' })).status, 422)
    if (action === 'result')
      assert.equal((await post({ stage: 'plan', result: {} })).status, 422)
    const bad = await post(
      action === 'raise' ? {} : { ...input, duration_ms: 10 },
    )
    assert.equal(bad.status, 422)
    assert.equal((await bad.json()).error.field, 'duration_ms')
  }
})

const listener = Effect.gen(function* () {
  const clock = yield* TransactionClock
  const time = yield* Clock.Clock
  const port = yield* listenForApi(token, yield* Database, {
    writes: {
      user: alice,
      clock: {
        time: (tx) =>
          clock.time(tx).pipe(Effect.provideService(Clock.Clock, time)),
      },
      admission: yield* Admission,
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
  return port
})
const client = Effect.map(listener, (port) => apiClient(port, token))

const administration = Effect.map(listener, (port) => {
  const env = { NIGEL_URL: `http://127.0.0.1:${port}`, NIGEL_TOKEN: token }
  return (...args: string[]) => Effect.promise(() => invoke(args, { env }))
})

it.effect(
  'keeps suspected text only on explicit resubmission and still masks known secrets',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        yield* report(yield* claimed, {
          state: 'failed',
          reason: 'setup_failed',
        })
        yield* TestClock.adjust(1)
        const cli = yield* administration
        const suspect = `sk-${'example'.repeat(5)}`
        const text = `${suspect} ${token}`
        const submit = Effect.fnUntraced(function* (...args: string[]) {
          const refused = yield* cli(...args, '--json')
          assert.equal(refused.code, 1)
          const { error } = JSON.parse(refused.stdout.join(''))
          assert.equal(error.code, 'possible_secret')
          assert.include(error.message, 'nigel secret set')
          assert.include(error.message, '--keep-possible-secrets')
          const kept = yield* cli(...args, '--json', '--keep-possible-secrets')
          assert.equal(kept.code, 0)
          assert.notInclude(JSON.stringify([refused, kept]), suspect)
          assert.notInclude(JSON.stringify([refused, kept]), token)
          const reply = JSON.parse(kept.stdout.join(''))
          assert.equal(reply.masking.replacements, 1)
          return reply.cursor
        })
        const cursor = yield* submit(
          'result',
          task,
          'plan',
          '--result',
          '{"plan":"Go"}',
          '--comment',
          text,
        )
        yield* submit('remove-payload', task, cursor, '--reason', text)
        yield* submit('move', task, 'plan', '--comment', text)
      }),
    ),
)

it.effect.each([false, true])(
  'records, inspects and removes a manual result (JSON: %s)',
  (json) =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        yield* report(yield* claimed, {
          state: 'failed',
          reason: 'setup_failed',
        })
        yield* TestClock.adjust(1)
        const cli = yield* administration
        const flags = json ? ['--json'] : []
        const result = [
          'result',
          task,
          'plan',
          '--comment',
          'Checked',
          '--result',
        ]
        const refused = yield* cli(...result, '{"plan":1}', '--json')
        assert.equal(refused.code, 1)
        assert.include(JSON.parse(refused.stdout.join('')).error, {
          code: 'invalid_input',
          field: 'result',
        })
        const saved = yield* cli(...result, '{"plan":"Private"}', ...flags)
        assert.equal(saved.code, 0)
        const show = ['result', 'show', task, 'plan', '--json']
        const { cursor, run, byHand, value } = JSON.parse(
          (yield* cli(...show)).stdout.join(''),
        )
        assert.isTrue(byHand)
        assert.deepEqual(value, { plan: 'Private' })
        if (json)
          assert.include(JSON.parse(saved.stdout.join('')), {
            cursor,
            run,
            stage: 'plan',
          })
        else
          for (const part of [cursor, run, 'plan', task])
            assert.include(saved.stdout.join(''), part)
        const reader = yield* claimed
        const remove = [
          'remove-payload',
          task,
          cursor,
          '--reason',
          `Sensitive ${token}`,
        ]
        const removed = yield* cli(...remove, ...flags)
        assert.equal(removed.code, 0)
        assert.notInclude(JSON.stringify(removed), token)
        assert.notInclude(JSON.stringify(removed), 'Sensitive')
        const output = removed.stdout.join('\n')
        if (json) {
          const receipt = JSON.parse(output)
          const attempt = { run: reader.run, attempt: reader.attempt }
          assert.deepInclude(receipt, {
            removed: true,
            emptied: [
              { what: 'result', stage: 'plan' },
              { what: 'run_result', run },
            ],
            deleted: { contents: 1, transcripts: [attempt] },
            prompts: [attempt],
            runs: [reader.run],
            masking: { replacements: 1 },
          })
          assert.equal(receipt.same[0].type, 'result.submitted')
          assert.equal(receipt.cursor, receipt.head.cursor)
        } else
          for (const part of [
            cursor,
            run,
            'result plan',
            'Deleted contents: 1',
            `Transcript: ${reader.run} #1`,
            `Prompt: ${reader.run} #1`,
            `Reader: ${reader.run}`,
            'result.submitted',
          ])
            assert.include(output, part)
        const again = yield* cli(...remove)
        assert.equal(again.code, 1)
        assert.include(again.stderr.join(''), '[already_removed]')
        const missing = yield* cli(...show)
        assert.equal(missing.code, 1)
        assert.equal(
          JSON.parse(missing.stdout.join('')).error.code,
          'result_removed',
        )
      }),
    ),
)

it.effect('moves by reference only after explaining a gate closure', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { project } = yield* applyFiles(yield* fixtureFiles)
      const { id } = yield* createTask(newTask(project))
      yield* succeed(id, { plan: 'Go' })
      const cli = yield* administration
      const move = ['move', 'issue-to-pr#1', 'plan']
      const refused = yield* cli(...move)
      assert.equal(refused.code, 1)
      assert.include(refused.stderr.join(''), '--comment')
      const moved = yield* cli(
        ...move,
        '--comment',
        `revise ${token}`,
        '--json',
      )
      assert.equal(moved.code, 0)
      const receipt = JSON.parse(moved.stdout.join(''))
      assert.equal(receipt.head.task, id)
      assert.notEqual(receipt.cursor, receipt.head.cursor)
      assert.equal(receipt.masking.replacements, 1)
      assert.notInclude(JSON.stringify(moved), token)
      const again = yield* cli('move', id, 'plan')
      assert.equal(again.code, 0)
      assert.include(again.stdout.join(''), `Moved ${id} to plan`)
    }),
  ),
)

it.effect(
  'requires a reason to move past a gate and returns the move before the new entry',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyFiles(yield* fixtureFiles)
        const { id: task } = yield* createTask(newTask(project))
        yield* succeed(task, { plan: 'Go' })
        const api = yield* client
        const before = yield* api.task(task)
        assert.lengthOf(before.gates, 1)
        const refused = yield* Effect.flip(api.move(task, { stage: 'plan' }))
        assert.equal(refused._tag, 'ApiError')
        if (refused._tag === 'ApiError')
          assert.include(refused.error, {
            code: 'invalid_input',
            field: 'comment',
          })
        assert.deepEqual(yield* api.task(task), before)
        const reply = yield* api.move('issue-to-pr#1', {
          stage: 'plan',
          comment: `revise ${token}`,
        })
        assert.equal((yield* api.event(task, reply.cursor)).type, 'task.moved')
        assert.equal(reply.masking?.replacements, 1)
        const after = yield* api.task(task)
        assert.deepEqual(after.head, reply.head)
        assert.isEmpty(after.gates)
        assert.equal(after.stage, 'plan')
      }),
    ),
)

it.effect(
  'checks a manual result and its source before resuming the failed stage',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        yield* report(yield* claimed, {
          state: 'failed',
          reason: 'setup_failed',
        })
        yield* TestClock.adjust(1)
        const api = yield* client
        const before = yield* api.task(task)
        const input = {
          stage: 'plan',
          result: { plan: `Go ${token}` },
          comment: `checked ${token}`,
        }
        for (const [field, change] of [
          ['stage', { stage: 'implement' }],
          ['comment', { comment: ' ' }],
          ['comment', { comment: 'bad\0' }],
          ['result', { result: { plan: 1 } }],
        ] as const) {
          const refused = yield* Effect.flip(
            api.handInResult(task, { ...input, ...change }),
          )
          assert.equal(refused._tag, 'ApiError')
          if (refused._tag === 'ApiError')
            assert.include(refused.error, { code: 'invalid_input', field })
        }
        assert.deepEqual(yield* api.task(task), before)
        const reply = yield* api.handInResult(task, input)
        assert.equal(reply.masking?.replacements, 2)
        assert.deepInclude(yield* api.result(task, 'plan'), {
          byHand: true,
          cursor: reply.cursor,
          value: { plan: 'Go ***' },
        })
        assert.deepEqual((yield* api.task(task)).head, reply.head)
        const stale = yield* Effect.flip(api.handInResult(task, input))
        assert.equal(
          stale._tag === 'ApiError' && stale.error.code,
          'invalid_state',
        )
      }),
    ),
)

it.effect(
  'reports the removed result and equal content without exposing the reason',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        yield* report(yield* claimed, {
          state: 'failed',
          reason: 'setup_failed',
        })
        yield* TestClock.adjust(1)
        const api = yield* client
        const { cursor, head, run } = yield* api.handInResult(task, {
          stage: 'plan',
          result: { plan: 'Private' },
          comment: 'Checked',
        })
        for (const [input, code] of [
          [{ cursor, reason: ' ' }, 'invalid_input'],
          [{ cursor: 'oops', reason: 'Private' }, 'invalid_cursor'],
        ] as const) {
          const error = yield* Effect.flip(api.removePayload(task, input))
          assert.equal(error._tag === 'ApiError' && error.error.code, code)
        }
        assert.deepEqual((yield* api.task(task)).head, head)
        const reader = yield* claimed
        const reply = yield* api.removePayload(task, {
          cursor,
          reason: `Private ${token}`,
        })
        assert.deepEqual(reply.emptied, [
          { what: 'result', stage: 'plan' },
          { what: 'run_result', run },
        ])
        const attempt = { run: reader.run, attempt: reader.attempt }
        assert.deepEqual(reply.deleted, { contents: 1, transcripts: [attempt] })
        assert.deepEqual(reply.prompts, [attempt])
        assert.deepEqual(reply.runs, [reader.run])
        assert.equal(reply.same[0]?.type, 'result.submitted')
        assert.equal(reply.masking?.replacements, 1)
        assert.deepEqual(reply.head, (yield* api.task(task)).head)
        const removal = yield* api.event(task, reply.cursor)
        assert.equal(removal.type, 'payload.removed')
        assert.deepInclude(removal.payload, { reason: 'Private ***', cursor })
        const missing = yield* Effect.flip(api.result(task, 'plan'))
        assert.equal(
          missing._tag === 'ApiError' && missing.error.code,
          'result_removed',
        )
        const repeat = yield* Effect.flip(
          api.removePayload(task, { cursor, reason: 'Private' }),
        )
        assert.equal(
          repeat._tag === 'ApiError' && repeat.error.code,
          'already_removed',
        )
        assert.deepInclude(yield* api.verify(task, head), { fits: true })
      }),
    ),
)

const escalated = Effect.gen(function* () {
  const { task } = yield* createProjectAndTask
  const attempt = yield* claimed
  yield* giveBack({ ...attempt, activeMs: 0, pending: 'both' })
  const inspect = inspectExecution({ ...attempt, evidence: 'groups_absent' })
  yield* inspect
  yield* TestClock.adjust(5000)
  const { cursor } = yield* inspect
  if (!cursor) return assert.fail('Expected escalation')
  return { task, run: attempt.run, cursor }
})

it.effect(
  'a verified stop remains visible without a pending row or a human decision',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const attempt = yield* claimed
        yield* giveBack({ ...attempt, activeMs: 0, pending: 'termination' })
        const port = yield* listener
        const api = apiClient(port, token)
        assert.deepInclude((yield* api.recovery(task)).executions[0], {
          inspection: null,
          terminationPending: true,
          cleanupPending: false,
        })
        yield* inspectExecution({ ...attempt, evidence: 'verified_stop' })
        const [resolved] = (yield* api.recovery(task)).executions
        assert.deepInclude(resolved, {
          terminationPending: false,
          accepted: null,
        })
        assert.deepInclude(resolved?.inspection, {
          evidence: 'verified_stop',
          risk: 'none',
          outcome: 'verified',
        })
        const view = yield* Effect.promise(() =>
          invoke(['recovery', task], {
            env: { NIGEL_URL: `http://127.0.0.1:${port}`, NIGEL_TOKEN: token },
          }),
        )
        assert.include(view.stdout.join(''), 'Verified stop')
        assert.notInclude(view.stdout.join(''), '--accept-risk')
      }),
    ),
)

it.effect(
  'the CLI distinguishes accepted risk from a verified stop after restart',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, cursor } = yield* escalated
        const cli = (port: number, args: string[], credential = token) =>
          Effect.promise(() =>
            invoke(['recovery', task, ...args], {
              env: {
                NIGEL_URL: `http://127.0.0.1:${port}`,
                NIGEL_TOKEN: credential,
              },
            }),
          )
        const decision = [
          '--accept-risk',
          cursor,
          '--note',
          'Checked the machine',
          '--json',
        ]
        yield* Effect.scoped(
          Effect.gen(function* () {
            const port = yield* listener
            yield* apiClient(port, token).cancel(task)
            const view = (yield* cli(port, [])).stdout.join('\n')
            for (const fact of [
              'machine',
              'verified',
              'groups_absent',
              'Detached work',
              'Cleanup pending',
              cursor,
            ])
              assert.include(view, fact)
            assert.equal((yield* cli(port, ['--accept-risk', cursor])).code, 2)
            const denied = yield* cli(port, decision, 'wrong')
            assert.equal(denied.code, 1)
            assert.include(denied.stdout.join(''), 'unauthorized')
            const accepted = yield* cli(port, decision)
            assert.equal(accepted.code, 0)
            assert.equal(
              JSON.parse(accepted.stdout.join('')).inspection,
              cursor,
            )
          }),
        )
        const port = yield* listener
        const stale = yield* cli(port, decision)
        assert.equal(stale.code, 1)
        assert.include(stale.stdout.join(''), 'stale_inspection')
        const view = (yield* cli(port, [])).stdout.join('\n')
        assert.include(view, 'Risk accepted by alice')
        assert.include(view, 'Cleanup pending')
        assert.notInclude(view, 'Verified stop')
      }),
    ),
)

it.effect(
  'only the owner can accept a cancelled task’s execution risk once',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, run, cursor } = yield* escalated
        const port = yield* listener
        const api = apiClient(port, token)
        yield* api.cancel(task)
        const stranger = apiClient(port, 'wrong')
        const input = { inspection: cursor, note: `Checked ${token}` }
        assert.deepInclude(yield* Effect.flip(stranger.recovery(task)), {
          status: 401,
        })
        assert.deepInclude(
          yield* Effect.flip(stranger.acceptRisk(task, input)),
          { status: 401 },
        )
        assert.deepStrictEqual(yield* api.recovery(task), {
          task,
          executions: [
            {
              run,
              attempt: 1,
              scope: 'machine',
              policy: 'verified',
              terminationPending: true,
              cleanupPending: true,
              inspection: {
                cursor,
                evidence: 'groups_absent',
                risk: 'detached_work',
                outcome: 'needs_person',
              },
              accepted: null,
            },
          ],
        })
        const receipt = yield* api.acceptRisk(task, input)
        assert.deepStrictEqual(receipt.masking, { replacements: 1 })
        const restarted = yield* client
        assert.deepInclude(
          yield* Effect.flip(restarted.acceptRisk(task, input)),
          { status: 409 },
        )
        const [execution] = (yield* restarted.recovery(task)).executions
        assert.deepInclude(execution, {
          terminationPending: false,
          cleanupPending: true,
          accepted: { by: 'alice', cursor: receipt.cursor, inspection: cursor },
        })
        const decision = yield* restarted.event(task, receipt.cursor)
        assert.equal(decision.type, 'execution.risk_accepted')
        assert.notInclude(JSON.stringify(decision.payload), token)
      }),
    ),
)

it.effect(
  'a comment keeps the inspected failure, a second identical failure replaces it',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const api = yield* client
        const fail = Effect.gen(function* () {
          yield* report(yield* claimed, {
            state: 'failed',
            reason: 'setup_failed',
          })
          yield* TestClock.adjust(1)
          return yield* api.task(task)
        })
        const first = yield* fail
        const failure = first.failure
        assert.isDefined(failure)
        assert.equal(
          failure,
          (yield* readThread(yield* Database, task)).find(
            (e) => e.type === 'task.needs_decision',
          )?.cursor,
        )
        yield* api.comment(task, { text: 'Checking' })
        assert.equal((yield* api.task(task)).failure, failure)
        yield* api.retry(task, { failure })
        assert.notProperty(yield* api.task(task), 'failure')
        const second = yield* fail
        assert.equal(second.reason, first.reason)
        assert.isDefined(second.failure)
        assert.notEqual(second.failure, failure)
        const stale = yield* Effect.flip(
          api.retry(task, { failure, comment: 'Do not save' }),
        )
        assert.equal(stale._tag, 'ApiError')
        if (stale._tag === 'ApiError') {
          assert.equal(stale.status, 409)
          assert.equal(stale.error.code, 'stale_retry')
        }
        assert.deepEqual(yield* api.task(task), second)
      }),
    ),
)

it.effect('returns the new run and both ends of the retry change', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { task } = yield* createProjectAndTask
      const api = yield* client
      const attempt = yield* claimed
      yield* report(attempt, { state: 'failed', reason: 'setup_failed' })
      yield* TestClock.adjust(1)
      const { head: before, failure } = yield* api.task(task)
      assert.isDefined(failure)
      const reply = yield* api.retry(task, {
        failure,
        comment: `again ${token}`,
      })
      const events = yield* readThread(yield* Database, task, {
        after: before.cursor,
      })
      assert.deepEqual(
        events.map((e) => e.type),
        ['task.retried', 'comment.added', 'run.queued'],
      )
      assert.deepEqual(events[1]?.payload, { text: 'again ***' })
      assert.isDefined(events[0])
      assert.deepEqual(reply, {
        cursor: events[0].cursor,
        head: (yield* api.task(task)).head,
        run: yield* queuedRun(task),
        masking: { replacements: 1 },
      })
      assert.notEqual(reply.run, attempt.run)
    }),
  ),
)

it.effect('rearms a failed unblock without reporting a queued run', () =>
  withStore(({ owner }) =>
    Effect.gen(function* () {
      const { project } = yield* applyProcess(chain)
      const needed = yield* createTask(newTask(project, { start: 'triage' }))
      const { id } = yield* createTask(newTask(project, { needs: [needed.id] }))
      yield* succeed(needed.id, { ok: true, exit_code: 0 })
      yield* owner.query('revoke select on definitions from nigel_app')
      assert.isTrue(yield* workStep)
      for (let retry = 0; retry < 7; retry++) {
        yield* /* virtual timer: just before the next unblock */ TestClock.adjust(
          5000 * 2 ** retry - 1,
        )
        assert.isFalse(yield* workStep)
        yield* /* virtual timer: reach the unblock deadline */ TestClock.adjust(
          1,
        )
        assert.isTrue(yield* workStep)
      }
      yield* owner.query('grant select on definitions to nigel_app')
      const api = yield* client
      const { reason, failure } = yield* api.task(id)
      assert.equal(reason, 'engine_fault')
      assert.isDefined(failure)
      const reply = yield* api.retry(id, { failure, comment: 'resume' })
      const view = yield* api.task(id)
      assert.equal(view.state, 'blocked')
      const armed = (yield* readThread(yield* Database, id)).at(-2)
      assert.isDefined(armed)
      assert.equal(armed.type, 'background.armed')
      assert.deepEqual(reply, { cursor: armed.cursor, head: view.head })
      yield* workStep
      assert.equal((yield* api.task(id)).state, 'open')
    }),
  ),
)

it.effect(
  'retry cannot spend more time until the new limit exceeds active time',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const api = yield* client
        yield* api.raise(task, { durationMs: 1000 })
        yield* report(
          yield* claimed,
          { state: 'failed', reason: 'setup_failed' },
          1000,
        )
        yield* TestClock.adjust(1)
        const { failure } = yield* api.task(task)
        assert.isDefined(failure)
        assert.notProperty(yield* api.retry(task, { failure }), 'run')
        const before = yield* api.task(task)
        assert.equal(before.reason, 'budget_time')
        assert.notProperty(before, 'failure')
        assert.include(
          yield* Effect.flip(api.retry(task, { failure, comment: 'again' })),
          { status: 409 },
        )
        for (const durationMs of [999, 1000, 1000.5, Number.NaN]) {
          const refused = yield* Effect.flip(
            api.raise(task, { durationMs, comment: 'more' }),
          )
          assert.equal(refused._tag, 'ApiError')
          if (refused._tag === 'ApiError') {
            assert.equal(refused.status, 422)
            assert.include(refused.error, {
              field: 'duration_ms',
              code: 'invalid_input',
            })
          }
        }
        assert.include(
          yield* Effect.flip(
            api.raise(task, { durationMs: 1001, comment: ' ' }),
          ),
          { status: 422 },
        )
        assert.deepEqual((yield* api.task(task)).head, before.head)
        const reply = yield* api.raise(task, {
          durationMs: 1001,
          comment: `more ${token}`,
        })
        const view = yield* api.task(task)
        assert.equal(view.timeLimitMs, 1001)
        const events = yield* readThread(yield* Database, task, {
          after: before.head.cursor,
        })
        assert.deepEqual(
          events.map((e) => e.type),
          ['budget.raised', 'comment.added', 'run.queued'],
        )
        assert.deepEqual(events[1]?.payload, { text: 'more ***' })
        assert.equal(reply.cursor, events[0]?.cursor)
        assert.deepEqual(reply.head, view.head)
        assert.deepEqual(reply.masking, { replacements: 1 })
      }),
    ),
)

it.effect(
  'distinguishes database loss before commit from a lost commit acknowledgement',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const lost = Effect.fail(
          new NoAnswerError({ message: 'lost connection', cause: null }),
        )
        let writes = 0
        for (const stage of ['lookup', 'checkout', 'body']) {
          const api = yield* client.pipe(
            Effect.provideService(Database, {
              query: stage === 'lookup' ? () => lost : app.query,
              transaction: (body) =>
                stage === 'checkout' ? lost : body({ query: () => lost }),
            }),
          )
          const error = yield* Effect.flip(api.cancel(task))
          assert.include(error, { _tag: 'ApiError', status: 503 }, stage)
          if (error._tag === 'ApiError')
            assert.equal(error.error.code, 'unavailable')
        }
        const uncertain = yield* client.pipe(
          Effect.provideService(Database, {
            ...app,
            transaction: (body) => {
              writes++
              return app.transaction(body).pipe(Effect.andThen(lost))
            },
          }),
        )
        assert.equal(
          (yield* Effect.flip(uncertain.cancel(task)))._tag,
          'OutcomeUnknownError',
        )
        assert.equal(writes, 1)
        assert.equal((yield* (yield* client).task(task)).state, 'cancelled')
      }),
    ),
)

it.effect(
  'cancels a held attempt and returns the cancellation head before run.over',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const { run, attempt } = yield* claimed
        const port = yield* listener
        const api = apiClient(port, token)
        assert.isEmpty((yield* api.recovery(task)).executions)
        const invalid = yield* Effect.flip(
          api.cancel(task, { comment: 'stop\u0000' }),
        )
        assert.include(invalid, { _tag: 'ApiError', status: 422 })
        if (invalid._tag === 'ApiError')
          assert.include(invalid.error, {
            code: 'invalid_input',
            field: 'comment',
          })
        const reply = yield* api.cancel('issue-to-pr#1', {
          comment: `stop ${token}`,
        })
        const view = yield* api.task(task)
        assert.equal(view.state, 'cancelled')
        assert.deepEqual(reply, {
          cursor: view.head.cursor,
          head: view.head,
          masking: { replacements: 1 },
        })
        const events = yield* readThread(yield* Database, task)
        assert.equal(events.at(-1)?.type, 'task.cancelled')
        assert.deepInclude(events.at(-2), {
          type: 'comment.added',
          actor: alice,
          trust: 'person',
          payload: { text: 'stop ***' },
        })
        const outstanding = (yield* api.recovery(task)).executions
        assert.lengthOf(outstanding, 1)
        assert.deepInclude(outstanding[0], {
          run,
          attempt,
          terminationPending: true,
          cleanupPending: true,
          inspection: null,
          accepted: null,
        })
        const recovery = yield* Effect.promise(() =>
          invoke(['recovery', task], {
            env: { NIGEL_URL: `http://127.0.0.1:${port}`, NIGEL_TOKEN: token },
          }),
        )
        assert.include(
          recovery.stdout.join('\n'),
          'Execution may still be active.',
        )
        assert.notInclude(recovery.stdout.join('\n'), '--accept-risk')
        assert.isTrue((yield* confirmOver({ run, attempt, activeMs: 42 })).held)
        assert.isEmpty((yield* api.recovery(task)).executions)
        assert.notEqual((yield* api.task(task)).head.cursor, reply.cursor)
        assert.deepInclude(yield* api.verify(task, reply.head), { fits: true })
        const refused = yield* Effect.flip(api.cancel(task))
        assert.include(refused, { _tag: 'ApiError', status: 409 })
      }),
    ),
)
