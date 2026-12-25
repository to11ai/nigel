import { randomBytes } from 'node:crypto'
import { type AddressInfo, connect, createServer, type Socket } from 'node:net'
import { Context, Effect } from 'effect'
import { inject, vi } from 'vitest'
import { Database, DatabaseError } from '../../src/store/database.ts'
import { migrate, readMigrations } from '../../src/store/migrate.ts'
import { driftOf, forget } from './fold.ts'
import { timed } from './timing.ts'

export interface TestDatabaseService {
  readonly name: string
  /** Logs in as the owner role, `nigel_owner`. */
  readonly owner: Database['Service']
  /** Logs in as the role of the control plane, `nigel_app`. */
  readonly app: Database['Service']
}

/**
 * A fresh database with a random name, on which the migrations that ship have
 * run with the owner role. It is dropped, with its connections, when the
 * scope of the test closes.
 */
export const testDatabase = Effect.suspend(() => testDatabaseUpTo())

/**
 * A fresh database as `testDatabase` makes it, on which only the migrations
 * up to the one of that name have run, for a test of an upgrade. The rest
 * runs with `migrate(yield* readMigrations)`.
 */
export const testDatabaseUpTo = (last?: string) =>
  Effect.gen(function* () {
    // The name is hex behind a fixed prefix, so it needs no quoting.
    const name = `t_${randomBytes(6).toString('hex')}`
    // Why the connections come before the database: the scope closes in the
    // reverse order, so the forced drop runs first and ends a statement that
    // still hangs, which closing the connections would wait for. The
    // connections open only with their first statement.
    const owner = deadlockIsDefect(
      yield* Database.connect(inDatabase('databaseOwnerAddress', name)),
    )
    const app = deadlockIsDefect(
      yield* Database.connect(inDatabase('databaseAppAddress', name)),
    )
    const template = last === undefined ? inject('databaseTemplate') : null
    yield* Effect.acquireRelease(
      onServer(
        `create database ${name}${template ? ` template ${template}` : ''}`,
      ),
      () => {
        const drop = onServer(`drop database ${name} with (force)`)
        // Why signal first: a forced drop that finds open connections waits
        // in 100 ms steps. Let them exit while the drop connects.
        if (!template) return drop.pipe(Effect.orDie, timed('drop'))
        return onServer(
          'select pg_terminate_backend(pid) from pg_stat_activity where datname = $1',
          [name],
        ).pipe(
          Effect.orDie,
          Effect.ensuring(drop.pipe(Effect.orDie)),
          timed('drop'),
        )
      },
    )
    if (!template) {
      const migrations = (yield* readMigrations).filter(
        (migration) => last === undefined || migration.name <= last,
      )
      yield* migrate(migrations).pipe(Effect.provideService(Database, owner))
    }
    // Before the drop, every task of the database is folded and compared with
    // its rows: the thread gives the state again. Why only after all the
    // migrations: the fold reads columns that the latest ones add.
    if (last === undefined) {
      yield* Effect.addFinalizer(() =>
        driftOf(owner).pipe(
          Effect.flatMap((drift) =>
            drift.length === 0
              ? Effect.void
              : Effect.die(
                  new Error(
                    `the fold of the thread does not give the rows of a task:\n${drift.join('\n')}`,
                  ),
                ),
          ),
          Effect.ensuring(Effect.sync(() => forget(name))),
          Effect.orDie,
          timed('fold'),
        ),
      )
    }
    return { name, owner, app } satisfies TestDatabaseService
  }).pipe(timed('setup'))

// Why: a change waits for the lock of its own task alone, so two changes can
// never wait for each other. A deadlock that the server reports (40P01) is
// therefore a fault of the engine. In a test it is a defect, so no test can
// expect it or pass over it.
const deadlockIsDefect = (database: Database['Service']) =>
  Database.of({
    listen: database.listen,
    query: (text, parameters) =>
      dieOnDeadlock(database.query(text, parameters)),
    transaction: (body) =>
      dieOnDeadlock(
        database.transaction((tx) =>
          body({
            query: (text, parameters) =>
              dieOnDeadlock(tx.query(text, parameters)),
          }),
        ),
      ),
  })

const dieOnDeadlock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catchIf(
    effect,
    (error) => error instanceof DatabaseError && error.code === '40P01',
    (error) => Effect.die(error),
  )

export class TestDatabase extends Context.Service<
  TestDatabase,
  TestDatabaseService
>()('@nigel/engine/test/TestDatabase') {}

// Why callers fork the lock holder with forkScoped: a failed wait must release
// the lock before closing the database, or cleanup hangs and hides the failure.
export const blockedSessions = <E>(
  query: Effect.Effect<readonly unknown[], E>,
  count = 1,
) =>
  Effect.promise((signal) =>
    /* external poll: PostgreSQL sends no notification when a session queues for a lock */ vi.waitUntil(
      async () => (await Effect.runPromise(query, { signal })).length >= count,
      { timeout: 3000, interval: 10 },
    ),
  )

export const blockedOnLock = (owner: Database['Service'], count = 1) =>
  blockedSessions(
    owner.query(
      `select distinct pid from pg_locks join pg_stat_activity using (pid)
       where not granted and datname = current_database()`,
    ),
    count,
  )

/** Runs a statement as the owner role in the database `postgres`. */
export const onServer = (text: string, parameters?: ReadonlyArray<unknown>) =>
  Database.connect(inject('databaseOwnerAddress')).pipe(
    Effect.flatMap((server) => server.query(text, parameters)),
    Effect.scoped,
  )

/**
 * A proxy in front of the test server for the role of the control plane in
 * the database `name`. It forwards each connection until `end` is called.
 * `end` ends every connection through it, and afterwards the proxy ends each
 * new connection at once. `address` names the database through the proxy.
 */
export const endingProxy = (name: string) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const target = new URL(inDatabase('databaseAppAddress', name))
      const sockets = new Set<Socket>()
      let ended = false
      const server = createServer((client) => {
        sockets.add(client)
        client.on('error', () => {})
        if (ended) {
          client.destroy()
          return
        }
        // PostgreSQL listens on 5432 when the address names no port.
        const upstream = connect(Number(target.port || 5432), target.hostname)
        sockets.add(upstream)
        client.pipe(upstream)
        upstream.pipe(client)
        client.on('error', () => upstream.destroy())
        upstream.on('error', () => client.destroy())
      })
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
      const address = new URL(target)
      address.hostname = '127.0.0.1'
      address.port = String((server.address() as AddressInfo).port)
      const end = () => {
        ended = true
        for (const socket of sockets) socket.destroy()
      }
      return {
        address: address.href,
        end: Effect.sync(end),
        close: () => {
          end()
          server.close()
        },
      }
    }),
    (proxy) => Effect.sync(() => proxy.close()),
  )

function inDatabase(
  address: 'databaseOwnerAddress' | 'databaseAppAddress',
  name: string,
): string {
  const url = new URL(inject(address))
  url.pathname = `/${name}`
  return url.href
}
