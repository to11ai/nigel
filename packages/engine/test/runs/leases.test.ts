import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { createTask } from '../../src/engine/create.ts'
import { foldTask } from '../../src/engine/fold.ts'
import { moveTask } from '../../src/engine/move.ts'
import { heartbeat } from '../../src/runs/heartbeat.ts'
import { Database } from '../../src/store/database.ts'
import { readThread } from '../../src/store/thread.ts'
import { applyProcess, chain, eventsOf, newTask } from '../helpers/engine.ts'
import { byHand } from '../helpers/fold.ts'
import { claimed, passing, report, submit } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'

// Two actions that start a task each: `lint` may run twice, `deploy` not.
const actions = `process:
  start: lint
  stages:
    lint:
      run: npm run lint
      environment: docker-node
      repeatable: true
    deploy:
      run: npm run deploy
      environment: docker-node
`

const rowOf = (run: string) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      `select state, attempt, holder, deadline, usage, over, active_ms,
              reported_ms, lost_attempts, reason
         from runs where id = $1`,
      [run],
    )
    return row
  })

const taskRowOf = (task: string) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      'select state, reason, active_ms, updated_at from tasks where id = $1',
      [task],
    )
    return row
  })

// The events of a thread from a position on, with who wrote them.
const writtenFrom = (task: string, from: number) =>
  Effect.gen(function* () {
    const events = yield* readThread(yield* Database, task)
    return events.slice(from).map(({ type, payload, actor, attempt }) => ({
      type,
      payload,
      actor,
      attempt,
    }))
  })

const countOf = (task: string) =>
  Effect.map(eventsOf(task), (events) => events.length)

const deadlineOf = (run: string) =>
  Effect.map(rowOf(run), (row) =>
    (row as { deadline: Date }).deadline.getTime(),
  )

describe('a heartbeat', () => {
  it.effect(
    'renews the lease of each live attempt and keeps its active time, without an event',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const first = yield* createTask(newTask(project))
          const second = yield* createTask(newTask(project))
          const a = yield* claimed
          const b = yield* claimed
          const before = [yield* countOf(first.id), yield* countOf(second.id)]
          const tasks = [
            yield* taskRowOf(first.id),
            yield* taskRowOf(second.id),
          ]
          yield* TestClock.adjust('50 seconds')
          const reply = yield* heartbeat({
            attempts: [
              { run: a.run, attempt: a.attempt, activeMs: 40_000 },
              { run: b.run, attempt: b.attempt, activeMs: 30_000 },
            ],
          })
          assert.deepStrictEqual(reply, [
            { run: a.run, attempt: 1, alive: true },
            { run: b.run, attempt: 1, alive: true },
          ])
          // The deadline is the time of the change plus one lease.
          assert.strictEqual(yield* deadlineOf(a.run), 110_000)
          assert.strictEqual(yield* deadlineOf(b.run), 110_000)
          assert.deepInclude(yield* rowOf(a.run), {
            reported_ms: '40000',
            active_ms: '0',
          })
          assert.deepInclude(yield* rowOf(b.run), { reported_ms: '30000' })
          assert.deepStrictEqual(
            [yield* countOf(first.id), yield* countOf(second.id)],
            before,
          )
          assert.deepStrictEqual(
            [yield* taskRowOf(first.id), yield* taskRowOf(second.id)],
            tasks,
          )
          // The first deadline has passed, and the check ends nothing.
          yield* passing('50 seconds')
          assert.deepInclude(yield* rowOf(a.run), {
            state: 'running',
            holder: 'runner-1',
          })
        }),
      ),
  )

  it.effect(
    'answers for each other attempt that it is not alive, with the reason of the fence',
    () =>
      withStore((database) =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          // Each task is claimed before the next one is created.
          const claimNew = Effect.flatMap(
            createTask(newTask(project)),
            () => claimed,
          )
          const ended = yield* claimNew
          const old = yield* claimNew
          const unwanted = yield* claimNew
          const kept = yield* claimNew
          // The lease of `old` runs out, the others are renewed on the way,
          // and the run of `old` is claimed again.
          for (let beat = 0; beat < 5; beat += 1) {
            yield* passing('15 seconds')
            yield* heartbeat({
              attempts: [ended, unwanted, kept].map(({ run, attempt }) => ({
                run,
                attempt,
                activeMs: 1000,
              })),
            })
          }
          const again = yield* claimed
          assert.deepInclude(again, { run: old.run, attempt: 2 })
          yield* moveTask({
            task: ended.task,
            stage: 'plan',
            writer: 'person',
            actor: alice,
          })
          yield* database.owner.query(
            `update tasks set stage = 'implement' where id = $1`,
            [unwanted.task],
          )
          yield* byHand(
            database.owner,
            unwanted.task,
            'the task is moved on by hand',
          )
          const reply = yield* heartbeat({
            attempts: [ended, old, unwanted, kept].map(({ run, attempt }) => ({
              run,
              attempt,
              activeMs: 2000,
            })),
          })
          assert.deepStrictEqual(reply, [
            { run: ended.run, attempt: 1, alive: false, why: 'ended' },
            { run: old.run, attempt: 1, alive: false, why: 'superseded' },
            { run: unwanted.run, attempt: 1, alive: false, why: 'unwanted' },
            { run: kept.run, attempt: 1, alive: true },
          ])
          assert.deepInclude(yield* rowOf(kept.run), { reported_ms: '2000' })
          assert.deepInclude(yield* rowOf(again.run), {
            attempt: 2,
            reported_ms: '0',
          })
        }),
      ),
  )

  it.effect(
    'keeps the largest active time of the attempt when an older heartbeat comes late',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id } = yield* createTask(newTask(project))
          const { run } = yield* claimed
          yield* heartbeat({
            attempts: [{ run, attempt: 1, activeMs: 45_000 }],
          })
          yield* heartbeat({
            attempts: [{ run, attempt: 1, activeMs: 30_000 }],
          })
          yield* passing('1 minute')
          const expired = (yield* eventsOf(id)).find(
            ({ type }) => type === 'run.lease_expired',
          )
          assert.deepInclude(expired?.payload, { active_ms: 45_000 })
        }),
      ),
  )

  it.effect(
    'renews a lease after its deadline while the engine has not ended the attempt',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          yield* createTask(newTask(project))
          const attempt = yield* claimed
          yield* TestClock.adjust('10 minutes')
          assert.deepStrictEqual(
            yield* heartbeat({
              attempts: [{ run: attempt.run, attempt: 1, activeMs: 1000 }],
            }),
            [{ run: attempt.run, attempt: 1, alive: true }],
          )
          yield* passing('5 seconds')
          assert.deepInclude(yield* rowOf(attempt.run), { state: 'running' })
        }),
      ),
  )

  it.effect(
    'refuses an active time that is no whole number, and a run that is not there, and renews nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          yield* createTask(newTask(project))
          const { run } = yield* claimed
          yield* TestClock.adjust('30 seconds')
          assert.deepInclude(
            yield* Effect.flip(
              heartbeat({
                attempts: [
                  { run, attempt: 1, activeMs: 1000 },
                  { run, attempt: 1, activeMs: -1 },
                ],
              }),
            ),
            { _tag: 'RunnerInputError', input: 'active_ms' },
          )
          assert.deepInclude(
            yield* Effect.flip(
              heartbeat({
                attempts: [
                  { run, attempt: 1, activeMs: 1000 },
                  {
                    run: 'run_01m904j938e4ysf3bc1z9s07zj',
                    attempt: 1,
                    activeMs: 1000,
                  },
                ],
              }),
            ),
            { _tag: 'NotFoundError', what: 'run' },
          )
          assert.deepInclude(
            yield* Effect.flip(
              heartbeat({ attempts: [{ run, attempt: 2, activeMs: 1000 }] }),
            ),
            { _tag: 'NotFoundError', what: 'attempt' },
          )
          assert.strictEqual(yield* deadlineOf(run), 60_000)
        }),
      ),
  )
})

describe('the check of the leases', () => {
  it.effect(
    'runs a lost agent run again once, then fails it with runner_lost',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id } = yield* createTask(newTask(project))
          const first = yield* claimed
          yield* heartbeat({
            attempts: [{ run: first.run, attempt: 1, activeMs: 20_000 }],
          })
          const from = yield* countOf(id)
          // The deadline lies one lease after the claim, at 60 s.
          yield* passing('55 seconds')
          assert.strictEqual(yield* countOf(id), from)
          yield* passing('5 seconds')
          const [expired, ...rest] = yield* writtenFrom(id, from)
          assert.deepStrictEqual(rest, [])
          // The event closes the stream chain of the attempt.
          const { stream_hash, ...payload } = (expired?.payload ??
            {}) as Record<string, unknown>
          assert.match(String(stream_hash), /^[0-9a-f]{64}$/)
          assert.deepStrictEqual(
            { ...expired, payload },
            {
              type: 'run.lease_expired',
              payload: {
                runner: 'runner-1',
                reason: 'deadline',
                outcome: 'queued',
                active_ms: 20_000,
                usage: { tokens: [] },
                stream_events: 0,
              },
              actor: { kind: 'engine', id: 'engine' },
              attempt: 1,
            },
          )
          assert.deepInclude(yield* rowOf(first.run), {
            state: 'queued',
            attempt: 1,
            holder: null,
            lost_attempts: 1,
            active_ms: '20000',
            over: false,
          })
          assert.deepInclude(yield* taskRowOf(id), {
            state: 'open',
            active_ms: '20000',
          })

          const second = yield* claimed
          assert.deepInclude(second, { run: first.run, attempt: 2 })
          assert.deepInclude(yield* rowOf(first.run), {
            reported_ms: '0',
            usage: { tokens: [] },
          })
          assert.deepInclude(
            yield* Effect.flip(
              report(first, { state: 'failed', reason: 'setup_failed' }),
            ),
            { _tag: 'AttemptRefusedError', why: 'superseded' },
          )
          yield* heartbeat({
            attempts: [{ run: second.run, attempt: 2, activeMs: 5000 }],
          })
          const next = yield* countOf(id)
          yield* passing('1 minute')
          const [lost, ended, ...after] = yield* writtenFrom(id, next)
          assert.deepInclude(lost, { type: 'run.lease_expired', attempt: 2 })
          assert.deepInclude(lost?.payload, {
            outcome: 'failed',
            active_ms: 5000,
          })
          // The event before it counted the time and the usage.
          assert.deepStrictEqual(ended, {
            type: 'run.ended',
            payload: { state: 'failed', reason: 'runner_lost', active_ms: 0 },
            actor: { kind: 'engine', id: 'engine' },
            attempt: 2,
          })
          assert.deepStrictEqual(
            after.map(({ type }) => type),
            ['task.needs_decision'],
          )
          assert.deepInclude(yield* rowOf(first.run), {
            state: 'failed',
            reason: 'runner_lost',
            holder: null,
            lost_attempts: 2,
            active_ms: '25000',
            over: true,
          })
          assert.deepInclude(yield* taskRowOf(id), {
            state: 'needs_decision',
            reason: 'run_failed:runner_lost',
            active_ms: '25000',
          })
        }),
      ),
  )

  it.effect(
    'runs a lost action again only when it declares repeatable: true',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(actions)
          const repeatable = yield* createTask(newTask(project))
          const once = yield* createTask(newTask(project, { start: 'deploy' }))
          yield* claimed
          yield* claimed
          yield* passing('1 minute')
          const outcomes = []
          for (const { id } of [repeatable, once]) {
            const events = yield* eventsOf(id)
            outcomes.push(
              events
                .filter(({ type }) =>
                  ['run.lease_expired', 'run.ended'].includes(type),
                )
                .map(({ type, payload }) => ({
                  type,
                  outcome:
                    (payload as { outcome?: string }).outcome ??
                    (payload as { reason?: string }).reason,
                })),
            )
          }
          assert.deepStrictEqual(outcomes, [
            [{ type: 'run.lease_expired', outcome: 'queued' }],
            [
              { type: 'run.lease_expired', outcome: 'failed' },
              { type: 'run.ended', outcome: 'outcome_unknown' },
            ],
          ])
          assert.deepInclude(yield* taskRowOf(once.id), {
            state: 'needs_decision',
            reason: 'run_failed:outcome_unknown',
          })
          assert.deepInclude(yield* claimed, {
            task: repeatable.id,
            attempt: 2,
          })
        }),
      ),
  )

  it.effect(
    'ends an agent run with the result that it kept, and counts no lost attempt',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id } = yield* createTask(newTask(project))
          const attempt = yield* claimed
          yield* submit(attempt, { plan: 'Add GET /health.' })
          yield* heartbeat({
            attempts: [{ run: attempt.run, attempt: 1, activeMs: 7000 }],
          })
          const from = yield* countOf(id)
          yield* passing('1 minute')
          const [expired, ended, ...after] = yield* writtenFrom(id, from)
          assert.deepInclude(expired, { type: 'run.lease_expired', attempt: 1 })
          assert.deepInclude(expired?.payload, {
            outcome: 'succeeded',
            active_ms: 7000,
          })
          assert.deepStrictEqual(ended, {
            type: 'run.ended',
            payload: {
              state: 'succeeded',
              result: { plan: 'Add GET /health.' },
              active_ms: 0,
            },
            actor: { kind: 'engine', id: 'engine' },
            attempt: 1,
          })
          // The walk judges the stage as after a report of the end.
          assert.deepStrictEqual(
            after.map(({ type }) => type),
            ['stage.passed', 'stage.entered', 'run.queued'],
          )
          assert.deepInclude(yield* rowOf(attempt.run), {
            state: 'succeeded',
            holder: null,
            lost_attempts: 0,
            active_ms: '7000',
            over: true,
          })
          assert.deepInclude(yield* taskRowOf(id), {
            state: 'open',
            active_ms: '7000',
          })
        }),
      ),
  )
})

describe('the fold after a lease ran out', () => {
  it.effect('gives the lost attempts, the holder and the state of a run', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const { id } = yield* createTask(newTask(project))
        const { run } = yield* claimed
        yield* heartbeat({ attempts: [{ run, attempt: 1, activeMs: 3000 }] })
        yield* passing('1 minute')
        const database = yield* Database
        assert.deepInclude((yield* foldTask(database, id)).runs[run], {
          state: 'queued',
          attempt: 1,
          holder: null,
          lostAttempts: 1,
          activeMs: 3000,
          over: false,
        })
        yield* claimed
        yield* passing('1 minute')
        assert.deepInclude((yield* foldTask(database, id)).runs[run], {
          state: 'failed',
          reason: 'runner_lost',
          attempt: 2,
          holder: null,
          lostAttempts: 2,
          activeMs: 3000,
          over: true,
        })
      }),
    ),
  )
})
