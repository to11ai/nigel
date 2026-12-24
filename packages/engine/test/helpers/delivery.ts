import { assert } from '@effect/vitest'
import { Clock, Deferred, Effect, Queue } from 'effect'
import { TestClock } from 'effect/testing'
import { inProcess } from '../../src/runner/api.ts'
import type { Batch } from '../../src/runs/append.ts'
import { Database } from '../../src/store/database.ts'
import { awaitTask, runWithFakes } from './execution.ts'
import { awaiting } from './receipts.ts'

type Options = NonNullable<Parameters<typeof runWithFakes>[1]>

export const blockNotice = Effect.fnUntraced(function* (run: string) {
  const form = yield* inProcess
  const blocked = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()
  return {
    blocked: awaiting(`blocked notice ${run}:1`, Deferred.await(blocked)),
    release: Deferred.succeed(release, undefined),
    append: Effect.fnUntraced(function* (batch: Batch) {
      if (
        batch.run === run &&
        batch.attempt === 1 &&
        batch.events.some((e) => e.type === 'harness.notice')
      ) {
        yield* Deferred.succeed(blocked, undefined)
        yield* Deferred.await(release)
      }
      return yield* form.append(batch)
    }),
  }
})

// Why observe the fake's answer before holding the reply: insertion and
// confirmation can fall on opposite sides of a turn end.
export const runDelivery = Effect.fnUntraced(function* (
  { id, run }: { id: string; run: string },
  steps: Parameters<typeof runWithFakes>[0],
  {
    adapter,
    hold,
    insertion,
    overrides,
    ...options
  }: Pick<
    Options,
    'adapter' | 'injectMidTurn' | 'backgroundList' | 'overrides'
  > & {
    insertion?:
      | {
          message: number
          insert: Deferred.Deferred<'insert' | 'reject' | 'cancel'>
        }
      | undefined
    hold?: (message: number) => Effect.Effect<void>
  } = {},
) {
  const db = yield* Database
  const form = yield* inProcess
  const prefix = `${run}:1:message:`
  const signals = new Map<string, Deferred.Deferred<void>>()
  const signal = (name: string) => {
    let ready = signals.get(name)
    if (!ready) {
      ready = Deferred.makeUnsafe<void>()
      signals.set(name, ready)
    }
    return ready
  }
  const notices = yield* Queue.unbounded<number>()
  const runner = yield* runWithFakes(steps, {
    ...options,
    harness: {
      delivery: (key) => {
        Deferred.doneUnsafe(signal(`offer ${key}`), Effect.void)
        return insertion && key === `${prefix}${insertion.message}`
          ? { insert: insertion.insert }
          : {}
      },
    },
    adapter: (fake) => {
      const base = adapter?.(fake) ?? fake
      return {
        ...base,
        capabilities: {
          ...base.capabilities,
          backgroundList: options.backgroundList ?? true,
        },
        start: (spec) =>
          Effect.map(base.start(spec), (session) => ({
            ...session,
            send: Effect.fnUntraced(function* (text, key) {
              const way = yield* Effect.onInterrupt(
                session.send(text, key),
                () => Deferred.succeed(signal(`withdraw ${key}`), undefined),
              )
              yield* Deferred.succeed(signal(`${way} ${key}`), undefined)
              if (hold && key.startsWith(prefix))
                yield* hold(Number(key.slice(prefix.length)))
              return way
            }),
          })),
      }
    },
    overrides: {
      ...overrides,
      append: Effect.fnUntraced(function* (batch) {
        const at = yield* Clock.currentTimeMillis
        const result = yield* (overrides?.append ?? form.append)(batch)
        if (result.stored && batch.run === run && batch.attempt === 1) {
          for (const event of batch.events) {
            if (event.type === 'harness.notice') yield* Queue.offer(notices, at)
            yield* Deferred.succeed(signal(event.type), undefined)
          }
        }
        return result
      }),
    },
  })
  const wait = (name: string) =>
    awaiting(`${name} for ${run}:1`, Deferred.await(signal(name)))
  const state = (name: 'waiting' | 'result' | 'queued' | 'over') =>
    awaiting(
      `${name} for ${run}:1`,
      awaitTask(id, (task) => {
        const current = task.runs[run]
        if (current?.attempt !== 1) return false
        if (name === 'over') return current.over
        if (name === 'result') return current.result != null
        return current.state === name
      }).pipe(Effect.provideService(Database, db)),
    )
  const beat = Effect.gen(function* () {
    const prior = runner.beats.at(-1)
    if (prior) yield* awaiting(`previous heartbeat ${run}:1`, prior.settled)
    yield* TestClock.adjust(1000)
    const next = runner.beats.at(-1)
    assert.isDefined(next)
    assert.isTrue(next !== prior, `new heartbeat ${run}:1`)
    assert.strictEqual(next.attempts[0]?.run, run)
    assert.strictEqual(next.attempts[0]?.attempt, 1)
    yield* awaiting(`heartbeat ${run}:1`, next.settled)
    return next
  })
  return {
    ...runner,
    beat,
    state,
    finished: Effect.tap(state('over'), (task) =>
      Effect.sync(() => assert.strictEqual(task.state, 'finished')),
    ),
    offered: (n: number) => wait(`offer ${prefix}${n}`),
    withdrawn: (n: number) => wait(`withdraw ${prefix}${n}`),
    received: (
      n: number,
      way: 'next_turn' | 'during_turn' | 'not_delivered' = 'next_turn',
    ) => wait(`${way} ${prefix}${n}`),
    appended: (event: 'tool.call' | 'session.compacted' | 'usage') =>
      wait(event),
    notice: awaiting(`notice append ${run}:1`, Queue.take(notices)),
  }
})
