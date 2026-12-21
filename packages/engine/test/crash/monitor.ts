import {
  Context,
  Deferred,
  Effect,
  Fiber,
  Semaphore,
  Sink,
  Stream,
} from 'effect'
import { Database } from '../../src/store/database.ts'

export const taskLock = /from tasks\b.*for update/is

const lock = Context.Reference<{ task?: string } | undefined>('test/taskLock', {
  defaultValue: () => undefined,
})

export function guarded<T extends object>(plugin: T): T {
  return new Proxy(plugin, {
    get(target, key) {
      const value = Reflect.get(target, key)
      function check() {
        const task = Fiber.getCurrent()?.getRef(lock)?.task
        if (task) throw new Error(`${String(key)} under lock of ${task}`)
      }
      function watch(result: unknown) {
        if (Effect.isEffect(result)) {
          const checked = Effect.andThen(Effect.sync(check), result)
          if (
            key === 'start' ||
            key === 'create' ||
            key === 'spawn' ||
            key === 'prepareTaskFiles'
          )
            return Effect.map(checked, (child) => {
              if (!child || typeof child !== 'object')
                throw new Error(`Missing ${key} result`)
              return guarded(child)
            })
          return checked
        }
        if (Stream.isStream(result))
          return Stream.suspend(() => {
            check()
            return result
          })
        if (Sink.isSink(result))
          return Sink.suspend(() => {
            check()
            return result
          })
        return result
      }
      if (typeof value !== 'function') return watch(value)
      return (...args: unknown[]) => {
        check()
        return watch(Reflect.apply(value, target, args))
      }
    },
  })
}

export const monitor = Effect.fnUntraced(function* (
  app: Database['Service'],
  dropAfter?: number,
) {
  const points: string[] = []
  const dropped = yield* Deferred.make<void>()
  // Why serialize: no other commit may escape between the selected commit
  // and interruption of the runner's scope.
  const connection = Semaphore.makeUnsafe(1)
  const db = Database.of({
    query: (sql, args) => db.transaction((tx) => tx.query(sql, args)),
    transaction: (body) =>
      connection.withPermit(
        Effect.gen(function* () {
          if (Deferred.isDoneUnsafe(dropped)) return yield* Effect.interrupt
          const events: string[] = []
          let first = ''
          const held: { task?: string } = {}
          const { result, wrote } = yield* app.transaction((tx) =>
            Effect.gen(function* () {
              const result = yield* body({
                query(sql, args) {
                  first ||= sql.trim().split(/\s+/).slice(0, 3).join(' ')
                  if (sql.startsWith('insert into events'))
                    events.push(String(args?.[4]))
                  if (taskLock.test(sql))
                    return Effect.tap(tx.query(sql, args), (rows) =>
                      Effect.sync(() => {
                        if (rows[0]) held.task = String(rows[0].id)
                      }),
                    )
                  return tx.query(sql, args)
                },
              }).pipe(Effect.provideService(lock, held))
              const [row] = yield* tx.query(
                'select pg_current_xact_id_if_assigned() is not null as wrote',
              )
              return { result, wrote: row?.wrote }
            }),
          )
          if (wrote) {
            points.push(events.join(', ') || first)
            if (points.length === dropAfter) {
              yield* Deferred.succeed(dropped, undefined)
              return yield* Effect.interrupt
            }
          }
          return result
        }),
      ),
  })
  return { db, points, dropped }
})
