import { assert } from '@effect/vitest'
import { Deferred, Effect, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { foldTask } from '../../src/engine/fold.ts'
import { inProcess, type RunnerForm } from '../../src/runner/api.ts'
import { Database } from '../../src/store/database.ts'
import { awaitTask, runWithFakes } from './execution.ts'
import { awaiting } from './receipts.ts'
import { mark } from './timing.ts'

type Options = NonNullable<Parameters<typeof runWithFakes>[1]>

export const runRedirect = Effect.fnUntraced(function* (
  run: string,
  steps: Parameters<typeof runWithFakes>[0],
  options: Options & { holdJoined?: Deferred.Deferred<void> } = {},
) {
  const signals = new Map<string, Deferred.Deferred<void>>()
  function signal(name: string) {
    let ready = signals.get(name)
    if (!ready) {
      ready = Deferred.makeUnsafe<void>()
      signals.set(name, ready)
    }
    return ready
  }
  const message = (phase: string, number: number, attempt = 1) => {
    const name = `${phase} ${run}:${attempt}:message:${number}`
    return awaiting(name, Deferred.await(signal(name)))
  }
  const interrupts = yield* Queue.unbounded<void>()
  const idle = yield* Queue.unbounded<void>()
  const messages = yield* Queue.unbounded<void>()
  const heartbeat = options.overrides?.heartbeat ?? (yield* inProcess).heartbeat
  type Replies = Effect.Success<ReturnType<RunnerForm['heartbeat']>>
  const replies: Deferred.Deferred<Replies>[] = []
  const runner = yield* runWithFakes(
    (turn, text, entry, menu) => {
      Deferred.doneUnsafe(signal(`turn ${entry.keys.at(-1)}`), Effect.void)
      return typeof steps === 'function'
        ? steps(turn, text, entry, menu)
        : steps
    },
    {
      places: 1,
      ...options,
      harness: {
        ...options.harness,
        delivery: (key, text, entry) => {
          Deferred.doneUnsafe(signal(`send ${key}`), Effect.void)
          return options.harness?.delivery?.(key, text, entry) ?? {}
        },
      },
      overrides: {
        ...options.overrides,
        heartbeat: (input) => {
          const reply = Deferred.makeUnsafe<Replies>()
          replies.push(reply)
          return Effect.tap(heartbeat(input), (value) =>
            Deferred.succeed(reply, value),
          )
        },
      },
      adapter: (fake) => {
        const base = options.adapter?.(fake) ?? fake
        return {
          ...base,
          capabilities: {
            ...base.capabilities,
            backgroundList: options.backgroundList ?? true,
          },
          start: (spec) =>
            Effect.map(base.start(spec), (session) => {
              let sends = 0
              return {
                ...session,
                send: Effect.fnUntraced(function* (text: string, key: string) {
                  // Why count calls: retrieving a withdrawn send reuses its key.
                  const second = ++sends === 2
                  if (second && options.secondSend)
                    return yield* options.secondSend
                  const way = yield* session.send(text, key)
                  if (key === `${run}:1:message:2` && options.holdJoined) {
                    assert.strictEqual(way, 'during_turn')
                    yield* Deferred.succeed(signal(`joined ${key}`), undefined)
                    yield* Deferred.await(options.holdJoined)
                  }
                  if (second && options.ackDelay)
                    yield* /* virtual timer: delay the second insertion receipt */ Effect.sleep(
                      options.ackDelay,
                    )
                  yield* Deferred.succeed(signal(`receipt ${key}`), undefined)
                  return way
                }),
                interrupt: () =>
                  Effect.andThen(
                    Queue.offer(interrupts, undefined),
                    session.interrupt(),
                  ),
                events: Stream.tap(session.events, (event) => {
                  if (event.type === 'turn_end')
                    return Queue.offer(idle, undefined)
                  if (event.type === 'message')
                    return Queue.offer(messages, undefined)
                  return Effect.void
                }),
              }
            }),
        }
      },
    },
  )
  const beat = Effect.gen(function* () {
    yield* runner.beats.at(-1)?.settled ?? Effect.void
    const next = replies.length
    yield* TestClock.adjust(1000)
    const reply = replies[next]
    assert.isDefined(reply)
    const [answer] = yield* awaiting(`heartbeat ${run}`, Deferred.await(reply))
    assert.isTrue(answer?.alive)
    assert.strictEqual(answer.run, run)
    return answer
  })
  return {
    ...runner,
    beat,
    reclaim: Effect.fnUntraced(function* (id: string, attempt = 2) {
      yield* awaitTask(
        id,
        (t) =>
          t.runs[run]?.attempt === attempt - 1 &&
          t.runs[run]?.state === 'queued',
      )
      yield* TestClock.adjust(1000)
      yield* message('turn', 1, attempt)
    }),
    interrupt: awaiting(`interrupt ${run}`, Queue.take(interrupts)),
    idle: awaiting(`idle ${run}`, Queue.take(idle)),
    activity: awaiting(`agent message ${run}`, Queue.take(messages)),
    joined: message('joined', 2),
    sent: (number: number) => message('send', number),
    receipt: (number: number) => message('receipt', number),
    turn: (number: number, attempt = 1) => message('turn', number, attempt),
  }
})

export const checkpoint = Effect.fnUntraced(function* (
  step: Parameters<typeof mark>[0],
  id: string,
) {
  const task = yield* foldTask(yield* Database, id)
  mark(step, task)
  return task
})
