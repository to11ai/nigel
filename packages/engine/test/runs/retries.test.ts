import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { createTask } from '../../src/engine/create.ts'
import { foldTask } from '../../src/engine/fold.ts'
import { cancelTask } from '../../src/engine/move.ts'
import { giveBack } from '../../src/runs/give-back.ts'
import { Database } from '../../src/store/database.ts'
import { readThread } from '../../src/store/thread.ts'
import { applyProcess, chain, eventsOf, newTask } from '../helpers/engine.ts'
import { claim, claimed, report } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'

const rowOf = (run: string) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      `select state, attempt, holder, deadline, over, active_ms, reason,
              lost_attempts, give_backs, next_try
         from runs where id = $1`,
      [run],
    )
    return row
  })

const taskRowOf = (task: string) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      'select state, reason, active_ms from tasks where id = $1',
      [task],
    )
    return row
  })

// The events of a thread from a position on, with who wrote them and the
// payload without the members of the stream chain.
const writtenFrom = (task: string, from: number) =>
  Effect.gen(function* () {
    const events = yield* readThread(yield* Database, task)
    return events.slice(from).map(({ type, payload, actor, attempt }) => {
      const {
        stream_events: _,
        stream_hash: __,
        ...rest
      } = payload as Record<string, unknown>
      return { type, payload: rest, actor, attempt }
    })
  })

const countOf = (task: string) =>
  Effect.map(eventsOf(task), (events) => events.length)

describe('a give-back', () => {
  it.effect(
    'queues the run again with no holder, counts no lost attempt and counts the active time for the task',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id } = yield* createTask(newTask(project))
          const first = yield* claimed
          const from = yield* countOf(id)
          yield* giveBack({ run: first.run, attempt: 1, activeMs: 7000 })
          assert.deepStrictEqual(yield* writtenFrom(id, from), [
            {
              type: 'run.released',
              payload: {
                runner: 'runner-1',
                give_backs: 1,
                active_ms: 7000,
                usage: { tokens: [] },
              },
              actor: { kind: 'runner', id: 'runner-1' },
              attempt: 1,
            },
          ])
          assert.deepInclude(yield* rowOf(first.run), {
            state: 'queued',
            attempt: 1,
            holder: null,
            deadline: null,
            lost_attempts: 0,
            give_backs: 1,
            active_ms: '7000',
            over: false,
          })
          assert.deepInclude(yield* taskRowOf(id), {
            state: 'open',
            active_ms: '7000',
          })
          assert.deepInclude(
            (yield* foldTask(yield* Database, id)).runs[first.run],
            { state: 'queued', holder: null, giveBacks: 1, lostAttempts: 0 },
          )
          // The give-back ended the attempt: a repeat of it is refused.
          assert.deepInclude(
            yield* Effect.flip(
              giveBack({ run: first.run, attempt: 1, activeMs: 7000 }),
            ),
            { _tag: 'AttemptRefusedError', why: 'ended' },
          )
          assert.deepInclude(yield* claimed, { run: first.run, attempt: 2 })
        }),
      ),
  )

  it.effect(
    'fails the run with release_limit at the sixth give-back, and the task needs a decision',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id } = yield* createTask(newTask(project))
          for (let attempt = 1; attempt <= 5; attempt += 1) {
            const held = yield* claimed
            assert.strictEqual(held.attempt, attempt)
            yield* giveBack({ run: held.run, attempt, activeMs: 1000 })
          }
          const sixth = yield* claimed
          const from = yield* countOf(id)
          yield* giveBack({ run: sixth.run, attempt: 6, activeMs: 2000 })
          const [released, ended, ...after] = yield* writtenFrom(id, from)
          assert.deepStrictEqual(released, {
            type: 'run.released',
            payload: {
              runner: 'runner-1',
              give_backs: 6,
              active_ms: 2000,
              usage: { tokens: [] },
            },
            actor: { kind: 'runner', id: 'runner-1' },
            attempt: 6,
          })
          // The event before it counted the time and the usage.
          assert.deepStrictEqual(ended, {
            type: 'run.ended',
            payload: { state: 'failed', reason: 'release_limit', active_ms: 0 },
            actor: { kind: 'engine', id: 'engine' },
            attempt: 6,
          })
          assert.deepStrictEqual(
            after.map(({ type }) => type),
            ['task.needs_decision'],
          )
          assert.deepInclude(yield* rowOf(sixth.run), {
            state: 'failed',
            reason: 'release_limit',
            holder: null,
            give_backs: 6,
            lost_attempts: 0,
            active_ms: '7000',
            over: true,
          })
          assert.deepInclude(yield* taskRowOf(id), {
            state: 'needs_decision',
            reason: 'run_failed:release_limit',
            active_ms: '7000',
          })
        }),
      ),
  )

  it.effect(
    'refuses an attempt that a newer one superseded, and writes nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id } = yield* createTask(newTask(project))
          const first = yield* claimed
          yield* giveBack({ run: first.run, attempt: 1, activeMs: 0 })
          yield* claimed
          const from = yield* countOf(id)
          assert.deepInclude(
            yield* Effect.flip(
              giveBack({ run: first.run, attempt: 1, activeMs: 0 }),
            ),
            { _tag: 'AttemptRefusedError', why: 'superseded' },
          )
          assert.deepInclude(
            yield* Effect.flip(
              giveBack({ run: first.run, attempt: 2, activeMs: -1 }),
            ),
            { _tag: 'RunnerInputError', input: 'active_ms' },
          )
          assert.strictEqual(yield* countOf(id), from)
        }),
      ),
  )
})

// An action that does not declare `repeatable: true` and says with its exit
// code that it could not run.
const flaky = `process:
  start: deploy
  stages:
    deploy:
      run: npm run deploy
      environment: docker-node
      could_not_run: 75
`

describe('a run that could not run', () => {
  it.effect(
    'is queued again with a time for its next try, which a claim waits for',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id } = yield* createTask(newTask(project))
          const first = yield* claimed
          yield* TestClock.adjust('3 seconds')
          const from = yield* countOf(id)
          yield* report(
            first,
            { state: 'failed', reason: 'could_not_run' },
            2500,
          )
          assert.deepStrictEqual(yield* writtenFrom(id, from), [
            {
              type: 'run.retried',
              payload: {
                reason: 'could_not_run',
                next_try: '1970-01-01T00:00:13.000Z',
                active_ms: 2500,
                usage: { tokens: [] },
              },
              actor: { kind: 'runner', id: 'runner-1' },
              attempt: 1,
            },
          ])
          assert.deepInclude(yield* rowOf(first.run), {
            state: 'queued',
            attempt: 1,
            holder: null,
            deadline: null,
            lost_attempts: 0,
            give_backs: 0,
            active_ms: '2500',
            over: false,
            reason: null,
          })
          assert.strictEqual(
            (
              (yield* rowOf(first.run)) as { next_try: Date }
            ).next_try.getTime(),
            13_000,
          )
          assert.deepInclude(yield* taskRowOf(id), {
            state: 'open',
            active_ms: '2500',
          })
          const database = yield* Database
          assert.deepInclude((yield* foldTask(database, id)).runs[first.run], {
            state: 'queued',
            holder: null,
            nextTry: '1970-01-01T00:00:13.000Z',
            activeMs: 2500,
          })
          // The claim passes over the run until its time.
          yield* TestClock.adjust('9 seconds')
          assert.strictEqual(yield* claim(), undefined)
          yield* TestClock.adjust('1 second')
          assert.deepInclude(yield* claimed, { run: first.run, attempt: 2 })
          assert.deepInclude(yield* rowOf(first.run), {
            state: 'running',
            next_try: null,
          })
          assert.deepInclude((yield* foldTask(database, id)).runs[first.run], {
            state: 'running',
            nextTry: null,
            activeMs: 2500,
          })
        }),
      ),
  )

  it.effect(
    'waits twice the pause before, 5 min at most, and fails with its reason after 30 min',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(flaky)
          const { id } = yield* createTask(newTask(project))
          const pauses: Array<number> = []
          // The test clock starts at 0 and moves only here.
          let now = 0
          let held = yield* claimed
          for (;;) {
            const from = yield* countOf(id)
            yield* report(held, {
              state: 'failed',
              reason: 'reported_could_not_run',
            })
            const [event] = yield* writtenFrom(id, from)
            if (event?.type !== 'run.retried') break
            const pause = (yield* nextTryOf(held.run)) - now
            pauses.push(pause / 1000)
            yield* TestClock.adjust(pause)
            now += pause
            held = yield* claimed
          }
          assert.deepStrictEqual(
            pauses,
            [10, 20, 40, 80, 160, 300, 300, 300, 300, 300],
          )
          // The eleventh end comes 1810 s after the first, the same run in
          // the same entry, with no lost attempt and no give-back.
          assert.strictEqual(now, 1_810_000)
          assert.strictEqual(held.attempt, 11)
          const events = yield* eventsOf(id)
          assert.deepStrictEqual(
            events.slice(-2).map(({ type, payload }) => ({
              type,
              reason: (payload as { reason?: string }).reason,
            })),
            [
              { type: 'run.ended', reason: 'reported_could_not_run' },
              {
                type: 'task.needs_decision',
                reason: 'run_failed:reported_could_not_run',
              },
            ],
          )
          assert.deepStrictEqual(
            (yield* readThread(yield* Database, id))
              .filter(({ type }) => type === 'run.queued')
              .map(({ run }) => run),
            [held.run],
          )
          assert.deepInclude(yield* rowOf(held.run), {
            state: 'failed',
            reason: 'reported_could_not_run',
            lost_attempts: 0,
            give_backs: 0,
            over: true,
          })
          assert.deepInclude(yield* taskRowOf(id), {
            state: 'needs_decision',
            reason: 'run_failed:reported_could_not_run',
          })
        }),
      ),
  )

  it.effect('tries no other reason again', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const { id } = yield* createTask(newTask(project))
        const first = yield* claimed
        const from = yield* countOf(id)
        yield* report(first, { state: 'failed', reason: 'setup_failed' })
        assert.deepStrictEqual(
          (yield* writtenFrom(id, from)).map(({ type }) => type),
          ['run.ended', 'task.needs_decision'],
        )
        assert.deepInclude(yield* rowOf(first.run), {
          state: 'failed',
          reason: 'setup_failed',
          next_try: null,
        })
      }),
    ),
  )
})

const nextTryOf = (run: string) =>
  Effect.map(rowOf(run), (row) =>
    (row as { next_try: Date }).next_try.getTime(),
  )

describe('the fold after a run that was queued again', () => {
  it.effect(
    'gives a run that a give-back or a retry queued again as over when its task is cancelled',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          // The retried run waits for its next try, so the second claim
          // takes the run of the second task.
          const retried = yield* createTask(newTask(project))
          const tried = yield* claimed
          yield* report(tried, { state: 'failed', reason: 'could_not_run' })
          const given = yield* createTask(newTask(project))
          const held = yield* claimed
          yield* giveBack({ run: held.run, attempt: 1, activeMs: 0 })
          const database = yield* Database
          for (const [task, run] of [
            [given.id, held.run],
            [retried.id, tried.run],
          ] as const) {
            yield* cancelTask({ task, writer: 'person', actor: alice })
            assert.deepInclude(yield* rowOf(run), {
              state: 'cancelled',
              over: true,
            })
            assert.deepInclude((yield* foldTask(database, task)).runs[run], {
              state: 'cancelled',
              attempt: 1,
              holder: null,
              over: true,
            })
          }
        }),
      ),
  )
})
