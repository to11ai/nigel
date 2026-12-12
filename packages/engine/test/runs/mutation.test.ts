import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Fiber } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import { inProcess, RunnerApi } from '../../src/runner/api.ts'
import { maskerOf } from '../../src/runner/step.ts'
import { giveBack } from '../../src/runs/give-back.ts'
import {
  ControlledWrite,
  intendMutation,
  runMutation,
} from '../../src/runs/mutation.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import { createProjectAndTask, eventsOf, newTask } from '../helpers/engine.ts'
import { claimed, runner } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'

it.effect(
  'keeps success when the escaped receipt exceeds the event limit',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const { run, attempt } = yield* claimed
        let sends = 0
        yield* Effect.gen(function* () {
          assert.ok(yield* intendMutation({ run, attempt, text: 'note' }))
          assert.strictEqual(yield* runMutation({ task }), 'succeeded')
          assert.deepInclude((yield* eventsOf(task)).at(-1)?.payload, {
            state: 'succeeded',
            receipt: `***${'\n'.repeat(32765)}…`,
          })
          assert.strictEqual(yield* runMutation({ task }), 'succeeded')
          assert.strictEqual(sends, 1)
        }).pipe(
          Effect.provideService(ControlledWrite, {
            binding: 1,
            approval: {
              run,
              attempt,
              runner: runner.runner,
              recovery: 'manual',
            },
            masker: maskerOf(['private-value']),
            append: () =>
              Effect.sync(() => {
                sends++
                return `private-value${'\n'.repeat(1048576)}`
              }),
          }),
        )
      }),
    ),
)

it.effect(
  'commits the intention, then a distinct dispatch, then the masked reply',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const { run, attempt } = yield* claimed
        const requests: string[] = []
        const destination = ControlledWrite.of({
          binding: 1,
          approval: { run, attempt, runner: runner.runner, recovery: 'manual' },
          masker: maskerOf(['private-value']),
          append: ({ key, text }) =>
            Effect.sync(() => {
              requests.push(key)
              assert.strictEqual(text, 'note ***')
              return 'receipt private-value'
            }),
        })
        yield* Effect.gen(function* () {
          const id = yield* intendMutation({
            run,
            attempt,
            text: 'note private-value',
          })
          assert.ok(id)
          assert.isEmpty(requests)
          assert.strictEqual(yield* runMutation({ task }), 'succeeded')
          const history = (yield* eventsOf(task)).slice(-3)
          assert.deepStrictEqual(
            history.map((e) => e.type),
            ['mutation.intended', 'mutation.dispatched', 'mutation.settled'],
          )
          assert.deepInclude(history[0]?.payload, { id, text: 'note ***' })
          assert.deepInclude(history[2]?.payload, {
            id,
            state: 'succeeded',
            receipt: 'receipt ***',
          })
          assert.deepStrictEqual(requests, [id])
          assert.strictEqual(yield* runMutation({ task }), 'succeeded')
          assert.strictEqual(requests.length, 1)
        }).pipe(Effect.provideService(ControlledWrite, destination))
      }),
    ),
)

it.effect.each(['lost', 'crash'] as const)(
  'never repeats after a change followed by %s',
  (failure) =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { task, project } = yield* createProjectAndTask
        const { run, attempt } = yield* claimed
        const applied = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const requests: string[] = []
        const notes: string[] = []
        const destination = ControlledWrite.of({
          binding: 1,
          approval: { run, attempt, runner: runner.runner, recovery: 'manual' },
          masker: maskerOf([]),
          append: ({ key, text }) =>
            Effect.gen(function* () {
              requests.push(key)
              notes.push(text)
              yield* Deferred.succeed(applied, undefined)
              yield* Deferred.await(release)
              return yield* Effect.fail('lost' as const)
            }),
        })
        const input = { run, attempt, text: 'first note' }
        const id = yield* intendMutation(input).pipe(
          Effect.provideService(ControlledWrite, destination),
        )
        assert.ok(id)
        const worker = yield* Effect.forkChild(
          runMutation({ task }).pipe(
            Effect.provideService(ControlledWrite, destination),
          ),
        )
        yield* Deferred.await(applied)
        const dispatches = (yield* readThread(app, task)).filter(
          (e) => e.type === 'mutation.dispatched',
        )
        assert.lengthOf(dispatches, 1)
        assert.deepInclude(dispatches[0]?.payload, { id })
        assert.notDeepInclude(dispatches[0]?.payload, { dispatch: id })
        assert.strictEqual(
          yield* runMutation({ task }).pipe(
            Effect.provideService(ControlledWrite, destination),
          ),
          'unknown',
        )
        const other = yield* createTask(newTask(project))
        assert.strictEqual((yield* claimed).task, other.id)
        const api = RunnerApi.make(yield* inProcess)
        yield* api.giveBack({ run, attempt, activeMs: 1 })
        const replacement = yield* api.claim(runner)
        assert.ok(replacement)
        assert.strictEqual(replacement.run, run)
        assert.strictEqual(
          (yield* Effect.flip(
            intendMutation(input).pipe(
              Effect.provideService(ControlledWrite, destination),
            ),
          ))._tag,
          'AttemptRefusedError',
        )
        const restarted = {
          ...destination,
          approval: {
            run,
            attempt: replacement.attempt,
            runner: runner.runner,
            recovery: 'manual' as const,
          },
        }
        if (failure === 'crash') yield* Fiber.interrupt(worker)
        else {
          yield* Deferred.succeed(release, undefined)
          assert.strictEqual(yield* Fiber.join(worker), 'unknown')
        }
        yield* Effect.gen(function* () {
          assert.strictEqual(yield* runMutation({ task }), 'unknown')
          assert.isUndefined(
            yield* intendMutation({ ...input, attempt: replacement.attempt }),
          )
          assert.strictEqual(yield* runMutation({ task }), 'unknown')
        }).pipe(Effect.provideService(ControlledWrite, restarted))
        assert.deepStrictEqual(requests, [id])
        assert.deepStrictEqual(notes, ['first note'])
        assert.lengthOf(
          (yield* readThread(app, task)).filter(
            (e) => e.type === 'mutation.dispatched',
          ),
          1,
        )
      }),
    ),
)

it.effect.each(['revoked', 'ended', 'removed', 'rebound'] as const)(
  'withdraws pending work when %s',
  (why) =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const { run, attempt } = yield* claimed
        const destination = ControlledWrite.of({
          binding: 1,
          approval: { run, attempt, runner: runner.runner, recovery: 'manual' },
          masker: maskerOf([]),
          append: () => Effect.die('withdrawn work was sent'),
        })
        const input = { run, attempt, text: 'pending note' }
        assert.ok(
          yield* intendMutation(input).pipe(
            Effect.provideService(ControlledWrite, destination),
          ),
        )
        if (why === 'removed')
          yield* removePayload(
            task,
            (yield* readThread(app, task)).at(-1)?.cursor ?? '',
            'remove',
            alice,
          )
        if (why === 'ended') yield* giveBack({ run, attempt, activeMs: 0 })
        const current =
          why === 'rebound' ? { ...destination, binding: 2 } : destination
        assert.strictEqual(
          yield* runMutation({ task }).pipe(
            Effect.provideService(
              ControlledWrite,
              why === 'revoked'
                ? { ...destination, approval: undefined }
                : current,
            ),
          ),
          'cancelled',
        )
        assert.deepStrictEqual(
          (yield* eventsOf(task))
            .filter((e) => e.type.startsWith('mutation.'))
            .map((e) => e.type),
          ['mutation.intended', 'mutation.settled'],
        )
      }),
    ),
)

it.effect('refusal and rollback leave no work for another worker', () =>
  withStore(({ owner }) =>
    Effect.gen(function* () {
      const { task } = yield* createProjectAndTask
      const { run, attempt } = yield* claimed
      const input = { run, attempt, text: 'never sent' }
      const destination = ControlledWrite.of({
        binding: 1,
        approval: { run, attempt, runner: runner.runner, recovery: 'manual' },
        masker: maskerOf([]),
        append: () => Effect.die('sent without commit'),
      })
      assert.isUndefined(
        yield* intendMutation(input).pipe(
          Effect.provideService(ControlledWrite, {
            ...destination,
            approval: undefined,
          }),
        ),
      )
      yield* owner.query(`create function reject_write() returns trigger language plpgsql as $$
        begin raise exception 'roll back'; end $$`)
      const rejectCommit = owner.query(
        `create constraint trigger reject_write after insert on events
         deferrable initially deferred for each row execute function reject_write()`,
      )
      yield* rejectCommit
      yield* Effect.gen(function* () {
        assert.strictEqual(
          (yield* Effect.flip(intendMutation(input)))._tag,
          'DatabaseError',
        )
        assert.isUndefined(yield* runMutation({ task }))
        yield* owner.query('drop trigger reject_write on events')
        assert.ok(yield* intendMutation(input))
        yield* rejectCommit
        assert.strictEqual(
          (yield* Effect.flip(runMutation({ task })))._tag,
          'DatabaseError',
        )
        assert.strictEqual(
          (yield* eventsOf(task)).at(-1)?.type,
          'mutation.intended',
        )
        yield* owner.query('drop trigger reject_write on events')
        yield* owner.query(`create constraint trigger reject_write after insert on events
          deferrable initially deferred for each row when (new.type = 'mutation.settled')
          execute function reject_write()`)
        let changes = 0
        const answer = yield* Effect.flip(
          runMutation({ task }).pipe(
            Effect.provideService(ControlledWrite, {
              ...destination,
              append: () =>
                Effect.sync(() => {
                  changes++
                  return 'done'
                }),
            }),
          ),
        )
        assert.strictEqual(answer._tag, 'DatabaseError')
        assert.strictEqual(changes, 1)
        assert.strictEqual(yield* runMutation({ task }), 'unknown')
      }).pipe(Effect.provideService(ControlledWrite, destination))
    }),
  ),
)

// Each seed spells three calls, then a worker drains any pending write.
// The first offer wins, and only a later worker can have sent it.
it.effect.each(
  Array.from({ length: 8 }, (_, seed) => seed.toString(2).padStart(3, '0')),
)('replays offers (0) and worker starts (1) in order %s', (seed) =>
  withStore(() =>
    Effect.gen(function* () {
      const { task } = yield* createProjectAndTask
      const { run, attempt } = yield* claimed
      const notes: string[] = []
      yield* Effect.gen(function* () {
        const first = seed.indexOf('0')
        for (const [step, call] of [...seed, '1'].entries()) {
          if (call === '0') {
            const id = yield* intendMutation({
              run,
              attempt,
              text: String(step),
            })
            assert.strictEqual(id !== undefined, step === first)
          } else {
            assert.strictEqual(
              yield* runMutation({ task }),
              first >= 0 && first < step ? 'succeeded' : undefined,
            )
          }
        }
        assert.deepStrictEqual(notes, first < 0 ? [] : [String(first)])
      }).pipe(
        Effect.provideService(ControlledWrite, {
          binding: 1,
          approval: { run, attempt, runner: runner.runner, recovery: 'manual' },
          masker: maskerOf([]),
          append: ({ text }) =>
            Effect.sync(() => {
              notes.push(text)
              return 'confirmed'
            }),
        }),
      )
    }),
  ),
)
