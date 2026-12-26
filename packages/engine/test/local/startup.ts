import { once } from 'node:events'
import { createServer } from 'node:net'
import { Effect, Stream } from 'effect'
import EmbeddedPostgres from 'embedded-postgres'
import { assert, onTestFinished, vi } from 'vitest'
import type { PostgresReason } from '../../../../scripts/checkpoint.ts'
import type { apiClient } from '../../src/api/client.ts'
import { freePort } from '../../src/local/postgres.ts'
import { Database, type Statements } from '../../src/store/database.ts'
import { currentTiming } from '../helpers/timing.ts'

let nextPort = 20_000

// Why: the system hands ports above 32767 to any listener that asks for none,
// so one from freePort can go before the API binds it or between restarts.
// Holding the neighbour keeps other test processes from choosing the same port.
export async function reservePort(): Promise<number> {
  const port = nextPort
  nextPort += 2
  const neighbour = createServer()
  try {
    await once(neighbour.listen(port + 1, '127.0.0.1'), 'listening')
    onTestFinished(() => neighbour[Symbol.asyncDispose]())
    return await freePort(port)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
    return reservePort()
  }
}

export async function stopChild(
  instance: unknown,
  pid: number,
  signal: 'SIGINT' | 'SIGKILL',
) {
  assert.instanceOf(instance, EmbeddedPostgres)
  const child = instance['process']
  assert.isDefined(child)
  assert.equal(child.pid, pid)
  const exited = once(child, 'exit')
  child.kill(signal)
  await exited
}

// Why a connection of its own: a lock held by the cancelled work would go with
// its rollback and free the blocked statement even if cancellation did nothing.
export async function holdLock(
  address: string,
  statement: string,
  signal: AbortSignal,
) {
  const held = Promise.withResolvers<Statements>()
  const release = new AbortController()
  const holding = Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* Database.connect(address)
      return yield* db.transaction((tx) =>
        Effect.gen(function* () {
          yield* tx.query(statement)
          held.resolve(tx)
          return yield* Effect.never
        }),
      )
    }).pipe(Effect.scoped),
    { signal: AbortSignal.any([signal, release.signal]) },
  ).catch(held.reject)
  return {
    tx: await held.promise,
    async [Symbol.asyncDispose]() {
      release.abort()
      await holding
    },
  }
}

export async function observeEvent(
  api: ReturnType<typeof apiClient>,
  task: string,
  type: string,
  signal: AbortSignal,
) {
  const deadline =
    /* external deadline: close a stalled HTTP event stream */ AbortSignal.timeout(
      3000,
    )
  const events = await Effect.runPromise(
    api.follow(task).pipe(
      Stream.takeUntil((event) => event.type === type),
      Stream.runCollect,
    ),
    { signal: AbortSignal.any([signal, deadline]) },
  )
  const event = events.at(-1)
  assert.equal(event?.type, type)
  return event
}

function category(message: string): PostgresReason | undefined {
  if (
    message.includes('could not bind') ||
    message.includes('Address already in use')
  )
    return 'bind'
  if (
    message.includes('invalid permissions') ||
    message.includes('Permission denied')
  )
    return 'permissions'
  if (message.includes('shared memory segment')) return 'shared-memory'
  if (message.includes('No space left on device')) return 'storage'
  if (message.includes('lock file') && message.includes('already exists'))
    return 'lock'
  if (
    message.includes('configuration file "') ||
    message.includes('configuration parameter')
  )
    return 'configuration'
}

// The library rejects without a cause on early close. Classify stderr while
// the child is running, before cleanup can remove the cluster.
function observe(method: 'initialise' | 'start') {
  const original = EmbeddedPostgres.prototype[method]
  return vi
    .spyOn(EmbeddedPostgres.prototype, method)
    .mockImplementation(async function (this: EmbeddedPostgres) {
      const timing = currentTiming.getStore()
      const options = this['options']
      const log = options.onLog
      let reason: PostgresReason | undefined
      options.onLog = (message) => {
        reason ??= category(message)
        log(message)
      }
      try {
        await original.call(this)
      } catch (error) {
        const phase = method === 'start' ? 'start' : 'initdb'
        if (timing)
          timing.postgres ??= {
            phase,
            reason: reason ?? (error === undefined ? 'early-close' : 'unknown'),
          }
        // Why replace library errors even outside timings: initdb includes
        // all of stderr and Vitest prints nested causes.
        if (error === undefined) throw error
        throw new Error(`PostgreSQL ${phase} failed.`)
      } finally {
        options.onLog = log
      }
    })
}

export function observeStartup() {
  const observers = new DisposableStack()
  observers.use(observe('initialise'))
  observers.use(observe('start'))
  return observers
}
