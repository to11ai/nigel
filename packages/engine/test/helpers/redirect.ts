import { assert } from '@effect/vitest'
import { Deferred, Effect, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { foldTask } from '../../src/engine/fold.ts'
import { inProcess, type RunnerForm } from '../../src/runner/api.ts'
import { Database } from '../../src/store/database.ts'
import { awaitTask, runWithFakes } from './execution.ts'
import { awaiting } from './receipts.ts'
import { mark } from './timing.ts'

type Options = Omit<
  NonNullable<Parameters<typeof runWithFakes>[1]>,
  'secondSend' | 'ackDelay'
>

export const runRedirect = Effect.fnUntraced(function* (
  run: string,
  steps: Parameters<typeof runWithFakes>[0],
  options: Options & {
    holdJoined?: Deferred.Deferred<void>
    delayReceipt?: number
    pendingPrompt?: boolean
  } = {},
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
  const form = { ...(yield* inProcess), ...options.overrides }
  // Why: a queued task can be visible before the reporting worker frees its place.
  const released = ({ run, attempt }: { run: string; attempt: number }) =>
    Effect.map(Effect.fiber, (worker) => {
      worker.addObserver(() => {
        Deferred.doneUnsafe(signal(`released ${run}:${attempt}`), Effect.void)
      })
    })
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
        giveBack: (input) => Effect.tap(form.giveBack(input), released(input)),
        pause: (input) => Effect.tap(form.pause(input), released(input)),
        heartbeat: (input) => {
          const reply = Deferred.makeUnsafe<Replies>()
          replies.push(reply)
          return Effect.tap(form.heartbeat(input), (value) =>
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
              let delay = options.delayReceipt
              return {
                ...session,
                send: Effect.fnUntraced(function* (text: string, key: string) {
                  const way = yield* session.send(text, key)
                  if (key.endsWith(':message:1') && !options.pendingPrompt)
                    assert.strictEqual(way, 'next_turn')
                  if (key === `${run}:1:message:2` && options.holdJoined) {
                    assert.strictEqual(way, 'during_turn')
                    yield* Deferred.succeed(signal(`joined ${key}`), undefined)
                    yield* Deferred.await(options.holdJoined)
                  }
                  if (key === `${run}:1:message:2` && delay) {
                    // Why: retrieving the original receipt must not restart its delay.
                    const ms = delay
                    delay = undefined
                    yield* /* virtual timer: delay the insertion receipt */ Effect.sleep(
                      ms,
                    )
                  }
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
  if (!options.pendingPrompt) yield* message('receipt', 1)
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
      const name = `released ${run}:${attempt - 1}`
      yield* awaiting(name, Deferred.await(signal(name)))
      assert.isFalse(runner.full())
      yield* TestClock.adjust(1000)
      yield* message('receipt', 1, attempt)
    }),
    interrupt: awaiting(`interrupt ${run}`, Queue.take(interrupts)),
    idle: awaiting(`idle ${run}`, Queue.take(idle)),
    activity: awaiting(`agent message ${run}`, Queue.take(messages)),
    joined: message('joined', 2),
    sent: (number: number) => message('send', number),
    receipt: (number: number) => message('receipt', number),
    turn: (number: number) => message('turn', number),
  }
})

export function finishedRedirect(id: string, run: string, attempt = 1) {
  return awaitTask(
    id,
    (t) => t.runs[run]?.attempt === attempt && t.state === 'finished',
  )
}

export const checkpoint = Effect.fnUntraced(function* (
  step: Parameters<typeof mark>[0],
  id: string,
) {
  const task = yield* foldTask(yield* Database, id)
  mark(step, task)
  return task
})
