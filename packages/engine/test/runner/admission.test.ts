import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Layer, Logger } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import { cancelTask, moveTask } from '../../src/engine/move.ts'
import { inProcess } from '../../src/runner/api.ts'
import { ToolServer } from '../../src/runner/tools.ts'
import { Admission } from '../../src/runs/admission.ts'
import { confirmOver } from '../../src/runs/confirm.ts'
import { outstandingExecutions } from '../../src/runs/executions.ts'
import { giveBack } from '../../src/runs/give-back.ts'
import { runnerGone } from '../../src/runs/leases.ts'
import { Database, NoAnswerError } from '../../src/store/database.ts'
import {
  claimOf,
  createProjectAndTask,
  eventsOf,
  newTask,
  queuedRun,
} from '../helpers/engine.ts'
import { runWithFakes } from '../helpers/execution.ts'
import { claim, claimed, submit, verifyStopped } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'

const by = { writer: 'person', actor: alice } as const

it.effect('verified recovery refuses group-only coverage before claiming', () =>
  withStore(() =>
    Effect.gen(function* () {
      yield* createProjectAndTask
      const failure = yield* Effect.flip(
        runWithFakes([], {
          provider: (fake) => ({ ...fake, recoveryCoverage: 'group_only' }),
        }),
      )
      assert.include(failure, {
        _tag: 'UnsupportedRecovery',
        provider: 'docker',
      })
      assert.isEmpty(yield* outstandingExecutions)
    }),
  ),
)

it.effect(
  'trusted-local warns before the first group-only claim and keeps a live hold',
  () =>
    withStore(() => {
      const warnings: string[] = []
      const listening = Logger.layer([
        Logger.make(({ logLevel, message }) => {
          if (logLevel === 'Warn') warnings.push(String(message))
        }),
      ])
      return Effect.gen(function* () {
        assert.deepStrictEqual(warnings, [
          'Trusted-local best effort: Detached work may survive outside managed process groups. Uncertain termination requires a person.',
        ])
        const { task } = yield* createProjectAndTask
        const first = yield* claimOf(task)
        yield* giveBack({ ...first, activeMs: 0, pending: 'termination' })
        const api = yield* inProcess
        const attempted = yield* Deferred.make<boolean>()
        const { stop, sandboxes } = yield* runWithFakes([], {
          provider: (fake) => ({ ...fake, recoveryCoverage: 'group_only' }),
          overrides: {
            claim: (input) =>
              Effect.tap(api.claim(input), (reply) =>
                Deferred.succeed(attempted, reply !== undefined),
              ),
          },
        })
        assert.isFalse(yield* Deferred.await(attempted))
        yield* stop
        assert.isEmpty(sandboxes)
      }).pipe(
        Effect.provide(Admission.trustedLocal.pipe(Layer.provide(listening))),
      )
    }),
)

it.effect.each(['snapshot', 'candidates'] as const)(
  'a stale %s read cannot admit work even after a fresh claim reopens dispatch',
  (read) =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { project } = yield* createProjectAndTask
        yield* createTask(newTask(project))
        yield* createTask(newTask(project))
        const ready = yield* Deferred.make<void>()
        const resume = yield* Deferred.make<void>()
        const first = read === 'candidates' ? yield* claimed : undefined
        const delayed = yield* Effect.forkChild(
          claim().pipe(
            Effect.provideService(Database, {
              ...app,
              query: (sql, args) =>
                Effect.tap(app.query(sql, args), () =>
                  Effect.andThen(
                    Deferred.succeed(ready, undefined),
                    Deferred.await(resume),
                  ),
                ),
            }),
          ),
        )
        yield* Deferred.await(ready)
        const held = first ?? (yield* claimed)
        yield* cancelTask({ task: held.task, ...by })
        yield* confirmOver({ ...held, activeMs: 0 })
        assert.isDefined(yield* claim())
        yield* Deferred.succeed(resume, undefined)
        assert.isUndefined(yield* Fiber.join(delayed))
        assert.isDefined(yield* claim())
      }),
    ),
)

it.effect(
  'two cancellations hold dispatch through the last lost commit reply',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { task, project } = yield* createProjectAndTask
        const a = yield* claimOf(task)
        const b = yield* claimOf((yield* createTask(newTask(project))).id)
        const next = yield* createTask(newTask(project))
        const cancel = Effect.fnUntraced(function* (held: typeof a) {
          const committed = yield* Deferred.make<void>()
          const reply = yield* Deferred.make<void>()
          const lost = new NoAnswerError({
            message: 'lost commit reply',
            cause: undefined,
          })
          const writer = yield* Effect.forkChild(
            cancelTask({ task: held.task, ...by }).pipe(
              Effect.provideService(Database, {
                ...app,
                transaction: (body) =>
                  Effect.andThen(
                    app.transaction(body),
                    Effect.gen(function* () {
                      yield* Deferred.succeed(committed, undefined)
                      yield* Deferred.await(reply)
                      return yield* lost
                    }),
                  ),
              }),
              Effect.flip,
            ),
          )
          yield* Deferred.await(committed)
          yield* confirmOver({ ...held, activeMs: 0 })
          return Effect.gen(function* () {
            yield* Deferred.succeed(reply, undefined)
            assert.strictEqual(yield* Fiber.join(writer), lost)
          })
        })
        const finishA = yield* cancel(a)
        const finishB = yield* cancel(b)
        assert.isEmpty(yield* outstandingExecutions)
        assert.isUndefined(yield* claim())
        yield* finishA
        assert.isUndefined(yield* claim())
        yield* finishB
        yield* claimOf(next.id)
      }),
    ),
)

it.effect('cleanup alone retires only the reporting attempt', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { task, project } = yield* createProjectAndTask
      const first = yield* claimOf(task)
      const other = yield* createTask(newTask(project))
      const second = yield* claimOf(other.id)
      const admission = yield* Admission
      const dispatch = ({ run, attempt }: typeof first) =>
        admission.forAttempt(run, attempt, () => {})('spawn', () => Effect.void)
      yield* giveBack({ ...first, activeMs: 0, pending: 'cleanup' })
      yield* dispatch(second)
      assert.isTrue(yield* Effect.isFailure(dispatch(first)))
      assert.strictEqual((yield* claimOf(task)).attempt, 2)
    }),
  ),
)

it.effect.each(['verified', 'trusted_local'] as const)(
  '%s records the guarantee and holds the dependent stage after loss',
  (policy) =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const first = yield* claimOf(task)
        yield* submit(first, { plan: 'Ready' })
        yield* runnerGone('runner-1')
        assert.notStrictEqual(yield* queuedRun(task), first.run)
        assert.isUndefined(yield* claim())
        assert.isUndefined(yield* claim().pipe(Effect.provide(Admission.layer)))
        const started = (yield* eventsOf(task)).find(
          (e) => e.type === 'run.started',
        )
        assert.deepInclude(started?.payload, {
          recovery:
            policy === 'verified'
              ? { policy }
              : {
                  policy,
                  risk: 'Detached work may survive outside managed process groups.',
                },
        })
        yield* verifyStopped(first)
        assert.strictEqual((yield* claimOf(task)).stage, 'implement')
      }).pipe(
        Effect.provide(
          policy === 'verified' ? Admission.layer : Admission.trustedLocal,
        ),
      ),
    ),
)

it.effect('a cancelled holder blocks a fresh action until confirmation', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { task, project } = yield* createProjectAndTask
      const first = yield* claimOf(task)
      yield* cancelTask({ task, ...by })
      const next = yield* createTask(newTask(project, { start: 'triage' }))
      assert.isUndefined(yield* claim())
      yield* confirmOver({ run: first.run, attempt: 1, activeMs: 0 })
      assert.strictEqual((yield* claimOf(next.id)).kind, 'action')
    }),
  ),
)

it.effect(
  'a failed refresh leaves the retry held for pending termination',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const { run } = yield* claimOf(task)
        yield* giveBack({
          run,
          attempt: 1,
          activeMs: 0,
          pending: 'termination',
        })
        const lost = new NoAnswerError({
          message: 'read failed',
          cause: undefined,
        })
        const failure = yield* claim().pipe(
          Effect.provideService(Database, {
            ...app,
            query: () => Effect.fail(lost),
          }),
          Effect.flip,
        )
        assert.strictEqual(failure, lost)
        assert.isUndefined(yield* claim())
      }),
    ),
)

it.effect.each([
  'before commit',
  'after commit',
  'after reclaim',
  'cancel',
  'move',
] as const)('a delayed claim reply cannot start work: %s', (when) =>
  withStore(({ app }) =>
    Effect.gen(function* () {
      const { task, project } = yield* createProjectAndTask
      const other = when === 'cancel' || when === 'move'
      if (other) {
        yield* claimOf(task)
        yield* createTask(newTask(project, { start: 'triage' }))
      }
      const api = yield* inProcess
      const selected = yield* Deferred.make<void>()
      const reply = yield* Deferred.make<void>()
      const dispatched = yield* Deferred.make<'started' | 'refused'>()
      const { stop } = yield* runWithFakes([], {
        overrides: {
          claim: (input) =>
            Effect.tap(api.claim(input), () =>
              Effect.andThen(
                Deferred.succeed(selected, undefined),
                Deferred.await(reply),
              ),
            ),
          confirm: (input) =>
            Effect.andThen(
              Deferred.succeed(dispatched, 'refused'),
              api.confirm(input),
            ),
        },
        provider: (fake) => ({
          ...fake,
          create: (spec) =>
            Effect.andThen(
              Deferred.succeed(dispatched, 'started'),
              fake.create(spec),
            ),
        }),
      })
      yield* Deferred.await(selected)
      const writing = yield* Deferred.make<void>()
      const commit = yield* Deferred.make<void>()
      const change =
        when === 'cancel'
          ? Effect.asVoid(cancelTask({ task, ...by }))
          : when === 'move'
            ? moveTask({ task, stage: 'triage', ...by })
            : runnerGone('runner-1')
      const loss = yield* Effect.forkChild(
        change.pipe(
          Effect.provideService(Database, {
            ...app,
            transaction: (body) =>
              app.transaction((tx) =>
                Effect.tap(body(tx), () =>
                  Effect.andThen(
                    Deferred.succeed(writing, undefined),
                    Deferred.await(commit),
                  ),
                ),
              ),
          }),
        ),
      )
      yield* Deferred.await(writing)
      if (when === 'after commit' || when === 'after reclaim') {
        yield* Deferred.succeed(commit, undefined)
        yield* Fiber.join(loss)
        if (when === 'after reclaim') {
          assert.isUndefined(yield* claim())
          yield* verifyStopped({ run: yield* queuedRun(task), attempt: 1 })
          assert.strictEqual((yield* claimOf(task)).attempt, 2)
        }
      }
      yield* Deferred.succeed(reply, undefined)
      const result = yield* Deferred.await(dispatched)
      yield* Deferred.succeed(commit, undefined)
      yield* Fiber.join(loss)
      yield* stop
      assert.strictEqual(result, 'refused')
    }),
  ),
)

it.effect.each(['commit', 'rollback'] as const)(
  'loss during spawn refuses the next command without ending the attempt after %s',
  (transition) =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const run = yield* queuedRun(task)
        const { starting } = yield* Admission
        const started = yield* Deferred.make<void>()
        const resume = yield* Deferred.make<void>()
        const reported = yield* Deferred.make<'end' | 'confirm'>()
        const api = yield* inProcess
        const { stop, sandboxes } = yield* runWithFakes([], {
          overrides: {
            end: (input) =>
              Effect.tap(api.end(input), () =>
                Deferred.succeed(reported, 'end'),
              ),
            confirm: (input) =>
              Effect.tap(api.confirm(input), () =>
                Deferred.succeed(reported, 'confirm'),
              ),
          },
          provider: (fake) => ({
            ...fake,
            create: (spec) =>
              Effect.map(fake.create(spec), (sandbox) => ({
                ...sandbox,
                spawn: Effect.fnUntraced(function* (command, options) {
                  yield* Deferred.succeed(started, undefined)
                  yield* Deferred.await(resume)
                  return yield* sandbox.spawn(command, options)
                }),
              })),
          }),
        })
        yield* Deferred.await(started)
        if (transition === 'commit') yield* runnerGone('runner-1')
        else {
          const lost = new NoAnswerError({
            message: 'connection lost',
            cause: undefined,
          })
          const error = yield* Effect.flip(
            runnerGone('runner-1').pipe(
              Effect.provideService(Database, {
                ...app,
                transaction: (body) =>
                  app.transaction((tx) =>
                    Effect.andThen(body(tx), Effect.fail(lost)),
                  ),
              }),
            ),
          )
          assert.strictEqual(error, lost)
        }
        assert.deepStrictEqual(yield* starting, [
          { run, attempt: 1, kind: 'spawn' },
        ])
        assert.deepInclude((yield* outstandingExecutions)[0], {
          task,
          attempt: 1,
          held: transition === 'rollback',
          terminationPending: true,
        })
        if (transition === 'commit') {
          yield* verifyStopped({ run, attempt: 1 })
          assert.isUndefined(yield* claim())
        }
        yield* Deferred.succeed(resume, undefined)
        const report = yield* Deferred.await(reported)
        yield* stop
        assert.strictEqual(report, 'confirm')
        assert.strictEqual(
          (yield* outstandingExecutions)[0]?.held,
          transition === 'rollback',
        )
        assert.deepStrictEqual(yield* starting, [])
        assert.lengthOf(sandboxes[0]?.commands ?? [], 1)
        if (transition === 'commit')
          assert.strictEqual((yield* claimOf(task)).attempt, 2)
      }),
    ),
)

it.effect(
  'loss while opening tools refuses the harness before its first heartbeat',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        yield* createProjectAndTask
        const api = yield* inProcess
        const confirmed = yield* Deferred.make<void>()
        const loss =
          yield* Effect.context<
            Effect.Services<ReturnType<typeof runnerGone>>
          >()
        const { stop, sessions } = yield* runWithFakes([], {
          server: {
            open: (call) =>
              Effect.andThen(
                Effect.orDie(
                  Effect.provideContext(runnerGone('runner-1'), loss),
                ),
                ToolServer.inProcess.open(call),
              ),
          },
          overrides: {
            confirm: (input) =>
              Effect.tap(api.confirm(input), () =>
                Deferred.succeed(confirmed, undefined),
              ),
          },
        })
        yield* Deferred.await(confirmed)
        yield* stop
        assert.lengthOf(sessions, 0)
      }),
    ),
)
