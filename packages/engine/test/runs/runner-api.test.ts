import { assert, describe, it } from '@effect/vitest'
import { Effect, Logger } from 'effect'
import { TestClock } from 'effect/testing'
import { createTask } from '../../src/engine/create.ts'
import { foldTask } from '../../src/engine/fold.ts'
import { cancelTask, moveTask } from '../../src/engine/move.ts'
import { confirmOver } from '../../src/runs/confirm.ts'
import { Database } from '../../src/store/database.ts'
import { readThread } from '../../src/store/thread.ts'
import {
  applyProcess,
  chain,
  eventsOf,
  newTask,
  queuedRun,
} from '../helpers/engine.ts'
import { byHand } from '../helpers/fold.ts'
import { claim, claimed, report } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'

// An action whose result has a schema, and an agent stage after it.
const checked = `process:
  start: check
  stages:
    check:
      run: npm test
      environment: docker-node
      result:
        type: object
        required: [coverage]
        properties:
          coverage: { type: number }
    plan:
      needs: check
      agent: planner
      prompt: Write a short plan.
`

const rowOf = (run: string) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      `select state, attempt, holder, deadline, usage, over, active_ms, reason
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

// The events of a thread from a position on, with who wrote them.
const writtenFrom = (task: string, from: number) =>
  Effect.gen(function* () {
    const events = yield* readThread(yield* Database, task)
    return events
      .slice(from)
      .map(({ type, payload, actor, trust, attempt }) => ({
        type,
        payload,
        actor,
        trust,
        attempt,
      }))
  })

const countOf = (task: string) =>
  Effect.map(eventsOf(task), (events) => events.length)

const move = (task: string, stage: string) =>
  moveTask({ task, stage, writer: 'person', actor: alice })

describe('a claim', () => {
  it.effect(
    'takes the run of the oldest task, whenever its run was queued',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const older = yield* createTask(newTask(project))
          yield* TestClock.adjust('1 second')
          const newer = yield* createTask(newTask(project))
          yield* TestClock.adjust('1 second')
          // The run of the older task is queued after that of the newer one.
          yield* move(older.id, 'plan')
          const first = yield* claimed
          assert.strictEqual(first.task, older.id)
          assert.strictEqual(first.run, yield* queuedRun(older.id))
          assert.strictEqual((yield* claimed).task, newer.id)
          assert.isUndefined(yield* claim())
        }),
      ),
  )

  it.effect('passes over a run whose provider the runner lacks', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const { id } = yield* createTask(newTask(project))
        const before = yield* countOf(id)
        assert.isUndefined(yield* claim({ providers: ['local'] }))
        assert.strictEqual(yield* countOf(id), before)
        assert.strictEqual((yield* claimed).task, id)
      }),
    ),
  )

  it.effect('gives one run to two runners that claim at once', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const { id } = yield* createTask(newTask(project))
        const replies = yield* Effect.all(
          [claim(), claim({ runner: 'runner-2' })],
          { concurrency: 'unbounded' },
        )
        assert.strictEqual(
          replies.filter((reply) => reply !== undefined).length,
          1,
        )
        const started = (yield* eventsOf(id)).filter(
          ({ type }) => type === 'run.started',
        )
        assert.strictEqual(started.length, 1)
      }),
    ),
  )

  it.effect(
    'starts an attempt with a lease, appends run.started and answers what the runner needs',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id } = yield* createTask(newTask(project))
          const run = yield* queuedRun(id)
          const from = yield* countOf(id)
          yield* TestClock.adjust('5 seconds')
          // The spec has tests of its own.
          const { spec: _, ...reply } = yield* claimed
          assert.deepStrictEqual(reply, {
            run,
            attempt: 1,
            leaseMs: 60_000,
            heartbeatMs: 15_000,
            task: id,
            project,
            stage: 'plan',
            kind: 'agent',
          })
          const [started, spec, ...more] = yield* writtenFrom(id, from)
          assert.deepStrictEqual(started, {
            type: 'run.started',
            payload: { runner: 'runner-1', recovery: { policy: 'verified' } },
            actor: { kind: 'runner', id: 'runner-1' },
            trust: 'external',
            attempt: 1,
          })
          assert.deepInclude(spec, {
            type: 'run.spec',
            actor: { kind: 'engine', id: 'engine' },
            trust: 'external',
            attempt: 1,
          })
          assert.deepStrictEqual(more, [])
          const row = yield* rowOf(run)
          assert.deepInclude(row, {
            state: 'running',
            attempt: 1,
            holder: 'runner-1',
            usage: { tokens: [] },
            over: false,
          })
          // The deadline is the time of the change plus one lease.
          assert.strictEqual(
            (row as { deadline: Date }).deadline.getTime(),
            65_000,
          )
        }),
      ),
  )

  it.effect(
    'passes over a run that its task no longer wants, and writes nothing',
    () =>
      withStore((database) =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id } = yield* createTask(newTask(project))
          // A queued run whose task left its stage is a second line: the
          // change that leaves an entry ends its queued run.
          yield* database.owner.query(
            `update tasks set state = 'blocked' where id = $1`,
            [id],
          )
          yield* byHand(database.owner, id, 'the task is blocked by hand')
          const before = yield* countOf(id)
          assert.isUndefined(yield* claim())
          assert.strictEqual(yield* countOf(id), before)
          assert.deepInclude(yield* rowOf(yield* queuedRun(id)), {
            state: 'queued',
            attempt: null,
          })
        }),
      ),
  )

  it.effect(
    'passes over a run whose change fails, reports it and takes the next run',
    () =>
      withStore((database) =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const older = yield* createTask(newTask(project))
          yield* TestClock.adjust('1 second')
          const newer = yield* createTask(newTask(project))
          const run = yield* queuedRun(older.id)
          // Why by hand: a run without the key of its entry is a fault of
          // the engine, and no change of the engine makes one.
          const [kept] = yield* database.owner.query(
            'select key from runs where id = $1',
            [run],
          )
          yield* database.owner.query(
            'update runs set key = null where id = $1',
            [run],
          )
          yield* byHand(database.owner, older.id, 'the run loses its key')
          const before = yield* countOf(older.id)
          const reported: Array<unknown> = []
          const listening = Logger.layer([
            Logger.make(({ logLevel, message }) => {
              reported.push({ logLevel, message })
            }),
          ])
          const reply = yield* claim().pipe(Effect.provide(listening))
          assert.strictEqual(reply?.task, newer.id)
          assert.deepStrictEqual(reported, [
            {
              logLevel: 'Error',
              message: [
                'a claim passed over a run whose change failed',
                { run, task: older.id, fault: 'Error' },
              ],
            },
          ])
          // Nothing was written for the run, and it stays queued.
          assert.strictEqual(yield* countOf(older.id), before)
          assert.deepInclude(yield* rowOf(run), {
            state: 'queued',
            attempt: null,
          })
          assert.isUndefined(yield* claim().pipe(Effect.provide(listening)))
          // Once the fault is gone, the next claim takes the run.
          yield* database.owner.query(
            'update runs set key = $2 where id = $1',
            [run, kept?.key],
          )
          assert.strictEqual((yield* claimed).run, run)
        }),
      ),
  )

  it.effect('takes the run of a task that waits at the stage of the run', () =>
    withStore((database) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        // Why by hand: a task waits only at a gate, and a gate starts no run.
        yield* database.owner.query(
          `update tasks set state = 'waiting' where id = $1`,
          [id],
        )
        yield* byHand(database.owner, id, 'the task waits by hand')
        assert.deepInclude(yield* claim(), { run, attempt: 1, task: id })
      }),
    ),
  )
})

describe('the fence of an attempt', () => {
  it.effect(
    'refuses the end of an attempt after a move and after a cancel',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          for (const change of [
            (task: string) =>
              cancelTask({ task, writer: 'person', actor: alice }),
            (task: string) => move(task, 'plan'),
          ]) {
            const { id } = yield* createTask(newTask(project))
            const attempt = yield* claimed
            yield* change(id)
            const before = yield* countOf(id)
            const refused = yield* Effect.flip(
              report(attempt, { state: 'failed', reason: 'setup_failed' }),
            )
            assert.deepInclude(refused, {
              _tag: 'AttemptRefusedError',
              why: 'ended',
            })
            assert.strictEqual(yield* countOf(id), before)
            yield* confirmOver({ ...attempt, activeMs: 0 })
          }
        }),
      ),
  )

  it.effect('refuses an attempt when a newer one holds the run', () =>
    withStore((database) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const { id } = yield* createTask(newTask(project))
        const first = yield* claimed
        // The run is queued again by hand, as a lost attempt will queue it.
        yield* database.owner.query(
          `update runs set state = 'queued', holder = null,
                  stream_open = false where id = $1`,
          [first.run],
        )
        yield* byHand(database.owner, id, 'the run is queued again by hand')
        const second = yield* claimed
        assert.strictEqual(second.attempt, 2)
        const before = yield* countOf(id)
        assert.deepInclude(
          yield* Effect.flip(
            report(first, { state: 'failed', reason: 'setup_failed' }),
          ),
          { _tag: 'AttemptRefusedError', why: 'superseded' },
        )
        assert.strictEqual(yield* countOf(id), before)
      }),
    ),
  )

  it.effect('refuses an attempt whose task no longer wants the run', () =>
    withStore((database) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const { id } = yield* createTask(newTask(project))
        const attempt = yield* claimed
        yield* database.owner.query(
          `update tasks set stage = 'implement' where id = $1`,
          [id],
        )
        yield* byHand(database.owner, id, 'the task is moved on by hand')
        const before = yield* countOf(id)
        assert.deepInclude(
          yield* Effect.flip(
            report(attempt, { state: 'failed', reason: 'setup_failed' }),
          ),
          { _tag: 'AttemptRefusedError', why: 'unwanted' },
        )
        assert.strictEqual(yield* countOf(id), before)
      }),
    ),
  )

  it.effect('takes the end of an attempt whose task waits', () =>
    withStore((database) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const { id } = yield* createTask(newTask(project))
        const attempt = yield* claimed
        // Why by hand: a task waits only at a gate, and a gate starts no run.
        yield* database.owner.query(
          `update tasks set state = 'waiting' where id = $1`,
          [id],
        )
        yield* byHand(database.owner, id, 'the task waits by hand')
        yield* report(attempt, { state: 'failed', reason: 'setup_failed' })
        assert.deepInclude(yield* rowOf(attempt.run), {
          state: 'failed',
          reason: 'setup_failed',
        })
        assert.deepInclude((yield* eventsOf(id)).at(-1), { type: 'run.ended' })
      }),
    ),
  )

  it.effect('takes an end that comes long after the deadline', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const { id } = yield* createTask(newTask(project))
        const attempt = yield* claimed
        yield* TestClock.adjust('1 hour')
        yield* report(attempt, { state: 'failed', reason: 'setup_failed' })
        assert.deepInclude(yield* taskRowOf(id), {
          state: 'needs_decision',
          reason: 'run_failed:setup_failed',
        })
      }),
    ),
  )

  it.effect(
    'refuses a run that is not there and an attempt that never started',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          yield* createTask(newTask(project))
          const attempt = yield* claimed
          assert.deepInclude(
            yield* Effect.flip(
              report(
                { run: 'run_01m904j938e4ysf3bc1z9s07zj', attempt: 1 },
                { state: 'failed', reason: 'setup_failed' },
              ),
            ),
            { _tag: 'NotFoundError', what: 'run' },
          )
          assert.deepInclude(
            yield* Effect.flip(
              report(
                { run: attempt.run, attempt: 2 },
                { state: 'failed', reason: 'setup_failed' },
              ),
            ),
            { _tag: 'NotFoundError', what: 'attempt' },
          )
        }),
      ),
  )
})

describe('the end of an attempt', () => {
  it.effect(
    'ends an action with its result, counts its active time and takes the task on',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(checked)
          const { id } = yield* createTask(newTask(project))
          const attempt = yield* claimed
          const from = yield* countOf(id)
          yield* report(
            attempt,
            {
              state: 'succeeded',
              result: { ok: true, exit_code: 0, file: { coverage: 0.9 } },
            },
            2500,
          )
          const [ended, ...rest] = yield* writtenFrom(id, from)
          assert.deepStrictEqual(ended, {
            type: 'run.ended',
            payload: {
              state: 'succeeded',
              result: { coverage: 0.9, ok: true, exit_code: 0 },
              active_ms: 2500,
              usage: { tokens: [] },
              stream_events: 0,
              stream_hash: (ended as { payload: { stream_hash: string } })
                .payload.stream_hash,
            },
            actor: { kind: 'runner', id: 'runner-1' },
            trust: 'external',
            attempt: 1,
          })
          assert.deepStrictEqual(
            rest.map(({ type }) => type),
            ['stage.passed', 'stage.entered', 'run.queued'],
          )
          assert.deepInclude(yield* rowOf(attempt.run), {
            state: 'succeeded',
            holder: null,
            over: true,
            active_ms: '2500',
          })
          assert.deepInclude(yield* taskRowOf(id), { active_ms: '2500' })
        }),
      ),
  )

  it.effect.each([
    {
      what: 'that does not fit its schema',
      file: { coverage: 'high' },
      errors: [{ path: '/coverage', message: 'must be number' }],
    },
    {
      what: 'that is larger than 256 KB',
      file: { coverage: 1, log: 'x'.repeat(256 * 1024) },
      errors: [
        {
          path: '/',
          message:
            'the result is larger than 256 KB; put a long text into a file that the command pushes',
        },
      ],
    },
    {
      what: 'that holds a number that is not the same in every language',
      file: { coverage: 2 ** 53 },
      errors: [
        {
          path: '/coverage',
          message:
            'the number is not the same in every language; write it as text',
        },
      ],
    },
    {
      what: 'that is no object',
      file: [1],
      errors: [{ path: '/', message: 'the result file holds no JSON object' }],
    },
  ])(
    'refuses an action result $what and fails the run with result_invalid',
    ({ file, errors }) =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(checked)
          const { id } = yield* createTask(newTask(project))
          const attempt = yield* claimed
          const from = yield* countOf(id)
          yield* report(attempt, {
            state: 'succeeded',
            result: { ok: true, exit_code: 0, file },
          })
          const written = yield* writtenFrom(id, from)
          assert.deepStrictEqual(written[0], {
            type: 'result.rejected',
            payload: { errors },
            actor: { kind: 'runner', id: 'runner-1' },
            trust: 'external',
            attempt: 1,
          })
          assert.deepInclude(written[1]?.payload, {
            state: 'failed',
            reason: 'result_invalid',
          })
          assert.deepInclude(yield* taskRowOf(id), {
            state: 'needs_decision',
            reason: 'run_failed:result_invalid',
          })
        }),
      ),
  )

  // A result of n levels: the result itself, then n - 1 maps inside it.
  const nested = (levels: number) => {
    let inner: unknown = {}
    for (let level = 2; level < levels; level += 1) inner = { a: inner }
    return { coverage: 1, a: inner }
  }

  it.effect(
    'takes a result that run.ended can hold one level deeper, and refuses one level more',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(checked)
          const deepest = 63
          // The older task is claimed first.
          const refused = yield* createTask(newTask(project))
          yield* TestClock.adjust('1 second')
          const kept = yield* createTask(newTask(project))
          const deep = yield* claimed
          const from = yield* countOf(refused.id)
          yield* report(deep, {
            state: 'succeeded',
            result: { ok: true, exit_code: 0, file: nested(deepest + 1) },
          })
          yield* report(yield* claimed, {
            state: 'succeeded',
            result: { ok: true, exit_code: 0, file: nested(deepest) },
          })
          const end = (yield* eventsOf(kept.id)).find(
            ({ type }) => type === 'run.ended',
          )
          assert.deepInclude(end?.payload, { state: 'succeeded' })
          const [rejected, ended] = yield* writtenFrom(refused.id, from)
          assert.strictEqual(rejected?.type, 'result.rejected')
          assert.deepInclude(ended?.payload, {
            state: 'failed',
            reason: 'result_invalid',
          })
        }),
      ),
  )

  it.effect('takes a result of exactly 256 KB, and refuses one byte more', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(checked)
        // The canonical form of the result without its log.
        const frame = '{"coverage":1,"exit_code":0,"log":"","ok":true}'.length
        const file = (bytes: number) => ({
          coverage: 1,
          log: 'x'.repeat(bytes - frame),
        })
        const refused = yield* createTask(newTask(project))
        yield* TestClock.adjust('1 second')
        const kept = yield* createTask(newTask(project))
        for (const bytes of [256 * 1024 + 1, 256 * 1024]) {
          yield* report(yield* claimed, {
            state: 'succeeded',
            result: { ok: true, exit_code: 0, file: file(bytes) },
          })
        }
        const reasons = []
        for (const { id } of [refused, kept]) {
          const end = (yield* eventsOf(id)).find(
            ({ type }) => type === 'run.ended',
          )?.payload as { readonly state: string; readonly reason?: string }
          reasons.push(end.reason ?? end.state)
        }
        assert.deepStrictEqual(reasons, ['result_invalid', 'succeeded'])
      }),
    ),
  )

  it.effect('does not check the file of a failed command', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(checked)
        const { id } = yield* createTask(newTask(project))
        const attempt = yield* claimed
        const from = yield* countOf(id)
        yield* report(attempt, {
          state: 'succeeded',
          result: { ok: false, exit_code: 1, file: { coverage: 'none' } },
        })
        const [ended] = yield* writtenFrom(id, from)
        assert.deepInclude(ended?.payload, {
          state: 'succeeded',
          result: { coverage: 'none', ok: false, exit_code: 1 },
        })
      }),
    ),
  )

  it.effect('fails a run with the reason that the runner reports', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const { id } = yield* createTask(newTask(project))
        const attempt = yield* claimed
        const from = yield* countOf(id)
        yield* report(attempt, { state: 'failed', reason: 'setup_failed' }, 700)
        const [ended] = yield* writtenFrom(id, from)
        assert.deepInclude(ended, {
          type: 'run.ended',
          trust: 'agent',
        })
        assert.deepInclude(ended?.payload, {
          state: 'failed',
          reason: 'setup_failed',
          active_ms: 700,
          usage: { tokens: [] },
        })
        assert.deepInclude(yield* taskRowOf(id), {
          state: 'needs_decision',
          reason: 'run_failed:setup_failed',
          active_ms: '700',
        })
      }),
    ),
  )

  it.effect(
    'refuses a reason that is not in the list, and writes nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id } = yield* createTask(newTask(project))
          const attempt = yield* claimed
          const before = yield* countOf(id)
          for (const reason of ['crashed', 'run_failed', 'Setup_failed']) {
            assert.deepInclude(
              yield* Effect.flip(report(attempt, { state: 'failed', reason })),
              { _tag: 'RunnerInputError', input: 'reason' },
            )
          }
          assert.strictEqual(yield* countOf(id), before)
          assert.deepInclude(yield* rowOf(attempt.run), { state: 'running' })
        }),
      ),
  )

  it.effect(
    'refuses an active time that is no whole number of milliseconds',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id } = yield* createTask(newTask(project))
          const attempt = yield* claimed
          const before = yield* countOf(id)
          for (const activeMs of [-1, 1.5]) {
            assert.deepInclude(
              yield* Effect.flip(
                report(
                  attempt,
                  { state: 'failed', reason: 'setup_failed' },
                  activeMs,
                ),
              ),
              { _tag: 'RunnerInputError', input: 'active_ms' },
            )
          }
          assert.strictEqual(yield* countOf(id), before)
        }),
      ),
  )

  it.effect('fails an agent run that kept no result with no_result', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const { id } = yield* createTask(newTask(project))
        const attempt = yield* claimed
        const from = yield* countOf(id)
        yield* report(attempt, { state: 'succeeded' })
        const [ended] = yield* writtenFrom(id, from)
        assert.deepInclude(ended, { type: 'run.ended', trust: 'agent' })
        assert.deepInclude(ended?.payload, {
          state: 'failed',
          reason: 'no_result',
        })
        assert.deepInclude(yield* taskRowOf(id), {
          reason: 'run_failed:no_result',
        })
      }),
    ),
  )

  it.effect(
    'refuses an action that succeeded without its result, and an agent run with one',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(checked)
          const { id } = yield* createTask(newTask(project))
          const action = yield* claimed
          const before = yield* countOf(id)
          assert.deepInclude(
            yield* Effect.flip(report(action, { state: 'succeeded' })),
            { _tag: 'RunnerInputError', input: 'result' },
          )
          assert.strictEqual(yield* countOf(id), before)
          yield* report(action, {
            state: 'succeeded',
            result: { ok: true, exit_code: 0, file: { coverage: 1 } },
          })
          const agent = yield* claimed
          assert.strictEqual(agent.kind, 'agent')
          assert.deepInclude(
            yield* Effect.flip(
              report(agent, {
                state: 'succeeded',
                result: { ok: true, exit_code: 0 },
              }),
            ),
            { _tag: 'RunnerInputError', input: 'result' },
          )
        }),
      ),
  )

  it.effect(
    'refuses a malformed file or two reports for one path without ending the attempt',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id } = yield* createTask(newTask(project))
          const attempt = yield* claimed
          const before = yield* countOf(id)
          const file = { path: 'out/a', digest: 'a'.repeat(64), size: 1 }
          for (const files of [
            [{ ...file, digest: 'bad' }],
            [{ ...file, size: -1 }],
            [{ ...file, size: 1.5 }],
            [file, { path: file.path, fault: 'secret' }],
            [{ ...file, fault: 'missing', digest: '\0' }],
            [{ ...file, fault: 'secret' }],
          ] as const) {
            assert.deepInclude(
              yield* Effect.flip(
                report(attempt, { state: 'succeeded', files }),
              ),
              { _tag: 'RunnerInputError', input: 'outcome' },
            )
          }
          assert.strictEqual(yield* countOf(id), before)
        }),
      ),
  )

  it.effect('refuses a second end of the same attempt', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const { id } = yield* createTask(newTask(project))
        const attempt = yield* claimed
        yield* report(attempt, { state: 'failed', reason: 'setup_failed' })
        const before = yield* countOf(id)
        assert.deepInclude(
          yield* Effect.flip(
            report(attempt, { state: 'failed', reason: 'setup_failed' }),
          ),
          { _tag: 'AttemptRefusedError', why: 'ended' },
        )
        assert.strictEqual(yield* countOf(id), before)
      }),
    ),
  )
})

describe('the fold of a run', () => {
  it.effect('gives the attempt, the holder and the usage of each run', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const { id } = yield* createTask(newTask(project))
        const attempt = yield* claimed
        const database = yield* Database
        const running = (yield* foldTask(database, id)).runs[attempt.run]
        assert.deepInclude(running, {
          state: 'running',
          attempt: 1,
          holder: 'runner-1',
          usage: { tokens: [] },
        })
        const other = yield* createTask(newTask(project))
        const next = yield* claimed
        assert.strictEqual(next.task, other.id)
        yield* move(id, 'plan')
        // The runner still holds an attempt that a change ended.
        assert.deepInclude((yield* foldTask(database, id)).runs[attempt.run], {
          state: 'cancelled',
          holder: 'runner-1',
          over: false,
        })
        assert.isUndefined(yield* claim())
        yield* report(next, { state: 'failed', reason: 'setup_failed' })
        assert.deepInclude(
          (yield* foldTask(database, other.id)).runs[next.run],
          {
            state: 'failed',
            attempt: 1,
            holder: null,
            over: true,
          },
        )
        // The runner of the attempt that the move ended confirms it.
        yield* confirmOver({ run: attempt.run, attempt: 1, activeMs: 2000 })
        assert.deepInclude((yield* foldTask(database, id)).runs[attempt.run], {
          state: 'cancelled',
          holder: null,
          over: true,
          activeMs: 2000,
        })
      }),
    ),
  )
})
