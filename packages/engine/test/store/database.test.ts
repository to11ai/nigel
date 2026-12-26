import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { type AddressInfo, connect, createServer, type Socket } from 'node:net'
import { dirname, join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Cause, Deferred, Effect, Exit, Fiber, Option } from 'effect'
import { inject, vi } from 'vitest'
import {
  Database,
  DatabaseError,
  lostConnection,
  NoAnswerError,
} from '../../src/store/database.ts'
import {
  blockedSessions,
  endingProxy,
  onServer,
  testDatabase,
  testDatabaseUpTo,
} from '../helpers/database.ts'
import { createProjectAndTask } from '../helpers/engine.ts'
import { defectOf, withStore } from '../helpers/store.ts'

// Asks the server, and not the helper.
const databaseExists = (name: string) =>
  onServer('select 1 from pg_database where datname = $1', [name]).pipe(
    Effect.map((rows) => rows.length === 1),
  )

/**
 * A proxy in front of the test server. It forwards each connection until
 * `silence` is called, and afterwards takes a new connection and never
 * answers it.
 */
const silencingProxy = Effect.acquireRelease(
  Effect.promise(async () => {
    const target = new URL(inject('databaseOwnerAddress'))
    const sockets = new Set<Socket>()
    let silent = false
    const server = createServer((client) => {
      sockets.add(client)
      if (silent) return
      // PostgreSQL listens on 5432 when the address names no port.
      const upstream = connect(Number(target.port || 5432), target.hostname)
      sockets.add(upstream)
      client.pipe(upstream)
      upstream.pipe(client)
      client.on('error', () => upstream.destroy())
      upstream.on('error', () => client.destroy())
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    return {
      port: (server.address() as AddressInfo).port,
      silence: () => {
        silent = true
      },
      close: () => {
        for (const socket of sockets) socket.destroy()
        server.close()
      },
    }
  }),
  (proxy) => Effect.sync(() => proxy.close()),
)

describe('the database service', () => {
  it.effect('is provided by its layer', () =>
    Effect.gen(function* () {
      const database = yield* Database
      assert.deepStrictEqual(
        yield* database.query('select current_user as role'),
        [{ role: 'nigel_owner' }],
      )
    }).pipe(Effect.provide(Database.layer(inject('databaseOwnerAddress')))),
  )
})

describe('a test database', () => {
  it.effect('answers a statement', () =>
    Effect.gen(function* () {
      const { app } = yield* testDatabase
      const rows = yield* app.query('select 1 as one')
      assert.deepStrictEqual(rows, [{ one: 1 }])
    }),
  )

  it.effect('is separate from another test database', () =>
    Effect.gen(function* () {
      const a = yield* testDatabase
      const b = yield* testDatabase
      yield* a.owner.query('create table only_in_a (x int)')
      const rows = yield* b.owner.query(
        `select to_regclass('only_in_a') as found`,
      )
      assert.deepStrictEqual(rows, [{ found: null }])
    }),
  )

  it.effect('has one connection for each role, both in the database', () =>
    Effect.gen(function* () {
      const { name, owner, app } = yield* testDatabase
      const who = 'select current_user as role, current_database() as database'
      assert.deepStrictEqual(yield* owner.query(who), [
        { role: 'nigel_owner', database: name },
      ])
      assert.deepStrictEqual(yield* app.query(who), [
        { role: 'nigel_app', database: name },
      ])
      assert.match(name, /^t_[0-9a-f]{12}$/)
    }),
  )

  it.effect('refuses to let the role of the control plane create a table', () =>
    Effect.gen(function* () {
      const { app } = yield* testDatabase
      const error = yield* Effect.flip(
        app.query('create table not_allowed (x int)'),
      )
      assert.instanceOf(error, DatabaseError)
      assert.strictEqual(error._tag, 'DatabaseError')
      // 42501 is insufficient_privilege.
      assert.strictEqual(error.code, '42501')
    }),
  )

  it.effect('names the constraint that a statement broke', () =>
    Effect.gen(function* () {
      const { owner } = yield* testDatabase
      yield* owner.query('create table pair (id int primary key)')
      yield* owner.query('insert into pair values (1)')
      const error = yield* Effect.flip(
        owner.query('insert into pair values (1)'),
      )
      assert.instanceOf(error, DatabaseError)
      // 23505 is unique_violation.
      assert.strictEqual(error.code, '23505')
      assert.strictEqual(error.constraint, 'pair_pkey')
      // A fault without a constraint names none.
      const other = yield* Effect.flip(owner.query('select 1 / 0'))
      assert.instanceOf(other, DatabaseError)
      assert.strictEqual(other.constraint, undefined)
    }),
  )
})

// A server that NIGEL_TEST_DATABASE_URL names decides its own logins.
describe.skipIf(Boolean(process.env.NIGEL_TEST_DATABASE_URL))(
  'the test server',
  () => {
    const template = inject('databaseTemplate')
    if (template) {
      it.effect('copies the migrated schema from a closed template', () =>
        Effect.gen(function* () {
          const a = yield* testDatabase
          const b = yield* testDatabase
          // Why compare OIDs: a copy preserves the table identity, while a
          // second migration of an empty database allocates a different one.
          const catalog = `select 'migrations'::regclass::oid as relation`
          assert.deepStrictEqual(
            yield* a.owner.query(catalog),
            yield* b.owner.query(catalog),
          )
          assert.deepStrictEqual(
            yield* onServer(
              'select datallowconn from pg_database where datname = $1',
              [template],
            ),
            [{ datallowconn: false }],
          )
        }),
      )
    }

    // Why the short time: the server looks for a deadlock only after it,
    // and a test shall not wait a second to show one.
    it.effect('looks for a deadlock after 50 ms', () =>
      Effect.gen(function* () {
        const { owner } = yield* testDatabase
        assert.deepStrictEqual(yield* owner.query('show deadlock_timeout'), [
          { deadlock_timeout: '50ms' },
        ])
      }),
    )

    // embedded-postgres starts a server with the user `postgres` and the
    // password `password` unless it is told otherwise.
    //
    // No case has an empty password. The driver, like libpq, sends no empty
    // password: when the server asks for a password, it ends the login on its
    // own side, so the server never answers. It also leaves the connection
    // open, and the server then waits for it until `authentication_timeout`,
    // which holds up every `create database` of the run. A server that lets
    // a login in without a password lets in the cases below as well.
    it.effect.each([
      { user: 'postgres', password: 'password' },
      { user: 'postgres', password: 'postgres' },
      { user: 'nigel_owner', password: 'password' },
      { user: 'nigel_app', password: 'password' },
    ])(
      'refuses the login $user with the password "$password"',
      ({ user, password }) =>
        Effect.gen(function* () {
          const url = new URL(inject('databaseOwnerAddress'))
          url.username = user
          url.password = password
          const error = yield* Database.connect(url.href).pipe(
            Effect.flatMap((database) => database.query('select 1')),
            Effect.flip,
            Effect.scoped,
          )
          assert.instanceOf(error, DatabaseError)
          // 28P01 is invalid_password: the server answered and refused the
          // login.
          assert.strictEqual(error.code, '28P01', error.message)
        }),
    )
  },
)

describe('a statement that got no answer', () => {
  it.effect(
    'fails with NoAnswerError when the connection could not be opened',
    () =>
      Effect.gen(function* () {
        // A port on which nothing listens: the one of a server that closed.
        const port = yield* Effect.promise(async () => {
          const server = createServer()
          await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
          const { port } = server.address() as AddressInfo
          await new Promise((done) => server.close(done))
          return port
        })
        const address = new URL(inject('databaseAppAddress'))
        address.hostname = '127.0.0.1'
        address.port = String(port)
        const error = yield* Database.connect(address.href).pipe(
          Effect.flatMap((database) => database.query('select 1')),
          Effect.flip,
          Effect.scoped,
        )
        assert.instanceOf(error, NoAnswerError)
        assert.strictEqual(error.code, 'ECONNREFUSED')
      }),
  )

  it.effect(
    'fails with NoAnswerError when the connection ended and cannot be opened again',
    () =>
      Effect.gen(function* () {
        const { name } = yield* testDatabase
        const proxy = yield* endingProxy(name)
        const database = yield* Database.connect(proxy.address)
        yield* database.query('select 1')
        yield* proxy.end
        const error = yield* Effect.flip(database.query('select 1'))
        assert.instanceOf(error, NoAnswerError)
      }),
  )

  it.effect(
    'fails with NoAnswerError when the server ends the connection in a transaction, which then wrote nothing',
    () =>
      Effect.gen(function* () {
        const { owner } = yield* testDatabase
        yield* owner.query('create table kept (x int)')
        const error = yield* Effect.flip(
          owner.transaction((tx) =>
            Effect.gen(function* () {
              yield* tx.query('insert into kept values (1)')
              yield* tx.query('select pg_terminate_backend(pg_backend_pid())')
            }),
          ),
        )
        assert.instanceOf(error, NoAnswerError)
        // 57P01 is admin_shutdown: the server ended the session.
        assert.strictEqual(error.code, '57P01')
        assert.deepStrictEqual(
          yield* owner.query('select count(*)::int as rows from kept'),
          [{ rows: 0 }],
        )
      }),
  )

  it('is told by texts that the installed driver still makes', () => {
    const pg = createRequire(import.meta.url).resolve('pg')
    const files: Record<string, string> = {
      'pg/lib/client.js': join(dirname(pg), 'client.js'),
      'pg-pool/index.js': createRequire(pg).resolve('pg-pool'),
    }
    for (const [file, messages] of Object.entries(lostConnection.messages)) {
      const source = readFileSync(files[file] ?? '', 'utf8')
      for (const message of messages) {
        assert.include(source, `new Error('${message}'`, file)
      }
    }
  })

  it.effect('is not a fault that the server answers', () =>
    Effect.gen(function* () {
      const { app } = yield* testDatabase
      const error = yield* Effect.flip(app.query('select 1 / 0'))
      assert.instanceOf(error, DatabaseError)
      // 08P01 is protocol_violation, which the server also answers with a
      // statement given more parameters than it takes, and the session stays
      // open.
      const unbound = yield* Effect.flip(app.query('select 1', [1]))
      assert.instanceOf(unbound, DatabaseError)
      assert.strictEqual(unbound.code, '08P01')
      assert.deepStrictEqual(yield* app.query('select 1 as one'), [{ one: 1 }])
    }),
  )
})

describe('a test database that a test takes', () => {
  it.effect('is dropped when the test ends', () =>
    Effect.gen(function* () {
      const name = yield* Effect.scoped(
        Effect.gen(function* () {
          const { name } = yield* testDatabase
          assert.isTrue(yield* databaseExists(name))
          return name
        }),
      )
      assert.isFalse(yield* databaseExists(name))
    }),
  )

  it.effect('drops an interrupted migration before the next setup', () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<string>()
      const connect = Database.connect
      using _connect = vi
        .spyOn(Database, 'connect')
        .mockImplementationOnce((address) =>
          Effect.map(connect(address), (owner) => ({
            ...owner,
            transaction: (body) =>
              owner.transaction((tx) =>
                body({
                  ...tx,
                  query: (sql, params) =>
                    tx
                      .query(sql, params)
                      .pipe(
                        Effect.tap(() =>
                          sql.startsWith('insert into migrations')
                            ? Effect.andThen(
                                Deferred.succeed(
                                  entered,
                                  new URL(address).pathname.slice(1),
                                ),
                                Effect.never,
                              )
                            : Effect.void,
                        ),
                      ),
                }),
              ),
          })),
        )
      const setup = yield* Effect.forkChild(
        Effect.scoped(testDatabaseUpTo('0001_migrations.sql')),
      )
      const name = yield* Deferred.await(entered)
      assert.isTrue(yield* databaseExists(name))
      yield* Fiber.interrupt(setup)
      assert.isFalse(yield* databaseExists(name))
    }),
  )

  it.effect(
    'detects drift in the final fold and still drops the database',
    () =>
      Effect.gen(function* () {
        let name = ''
        const defect = yield* defectOf(
          Effect.scoped(
            withStore((database) =>
              Effect.gen(function* () {
                name = database.name
                const { task } = yield* createProjectAndTask
                yield* database.owner.query(
                  'update tasks set active_ms = 123 where id = $1',
                  [task],
                )
              }),
            ),
          ),
        )
        assert.include(defect, 'the fold of the thread')
        assert.include(defect, 'activeMs')
        assert.isFalse(yield* databaseExists(name))
      }),
  )
})

describe('a deadlock', () => {
  // Why: a change waits for the lock of its own task alone, so two changes
  // can never wait for each other. A deadlock that the server reports is a
  // fault of the engine, and no test can expect it or pass over it.
  it.effect('is a defect in a test', () =>
    Effect.gen(function* () {
      const { owner } = yield* testDatabase
      yield* owner.query('create table pair (id int primary key)')
      yield* owner.query('insert into pair values (1), (2)')
      const lockRow = (
        tx: Parameters<Parameters<typeof owner.transaction>[0]>[0],
        id: number,
      ) => tx.query('select id from pair where id = $1 for update', [id])
      const first = yield* Deferred.make<void>()
      const second = yield* Deferred.make<void>()
      const one = yield* Effect.forkChild(
        owner.transaction((tx) =>
          Effect.gen(function* () {
            yield* lockRow(tx, 1)
            yield* Deferred.succeed(first, undefined)
            yield* Deferred.await(second)
            yield* lockRow(tx, 2)
          }),
        ),
      )
      const two = yield* Effect.forkChild(
        owner.transaction((tx) =>
          Effect.gen(function* () {
            yield* Deferred.await(first)
            yield* lockRow(tx, 2)
            yield* Deferred.succeed(second, undefined)
            yield* lockRow(tx, 1)
          }),
        ),
      )
      const exits = [yield* Fiber.await(one), yield* Fiber.await(two)]
      // The server ends one of the two, and the other one commits.
      const died = exits.filter(
        (exit) => Exit.isFailure(exit) && Cause.hasDies(exit.cause),
      )
      assert.strictEqual(exits.filter(Exit.isSuccess).length, 1)
      assert.strictEqual(died.length, 1)
      const [exit] = died
      assert.isTrue(exit !== undefined && Exit.isFailure(exit))
      if (exit !== undefined && Exit.isFailure(exit)) {
        const defect = Cause.squash(exit.cause)
        assert.instanceOf(defect, DatabaseError)
        assert.strictEqual(defect.code, '40P01')
      }
    }),
  )
})

describe('a transaction', () => {
  it.effect('that fails leaves nothing behind', () =>
    Effect.gen(function* () {
      const { owner } = yield* testDatabase
      const error = yield* Effect.flip(
        owner.transaction((tx) =>
          Effect.gen(function* () {
            yield* tx.query('create table left_behind (x int)')
            yield* tx.query('insert into left_behind values ($1)', [1])
            return yield* Effect.fail('the body fails' as const)
          }),
        ),
      )
      assert.strictEqual(error, 'the body fails')
      const rows = yield* owner.query(
        `select to_regclass('left_behind') as found`,
      )
      assert.deepStrictEqual(rows, [{ found: null }])
    }),
  )

  it.effect('that succeeds commits', () =>
    Effect.gen(function* () {
      const { owner } = yield* testDatabase
      const result = yield* owner.transaction((tx) =>
        Effect.gen(function* () {
          yield* tx.query('create table kept (x int)')
          yield* tx.query('insert into kept values ($1)', [1])
          return 'done'
        }),
      )
      assert.strictEqual(result, 'done')
      assert.deepStrictEqual(yield* owner.query('select x from kept'), [
        { x: 1 },
      ])
    }),
  )

  it.effect('that is interrupted leaves nothing behind', () =>
    Effect.gen(function* () {
      const { owner } = yield* testDatabase
      const started = yield* Deferred.make<void>()
      const fiber = yield* Effect.forkChild(
        owner.transaction((tx) =>
          Effect.gen(function* () {
            yield* tx.query('create table left_behind (x int)')
            yield* Deferred.succeed(started, undefined)
            return yield* Effect.never
          }),
        ),
      )
      yield* Deferred.await(started)
      yield* Fiber.interrupt(fiber)
      const rows = yield* owner.query(
        `select to_regclass('left_behind') as found`,
      )
      assert.deepStrictEqual(rows, [{ found: null }])
    }),
  )

  // Live time: the test waits on the server, which the test clock does not
  // move.
  it.live('that is interrupted while it waits for a lock ends at once', () =>
    Effect.gen(function* () {
      const { owner } = yield* testDatabase
      yield* owner.query('create table held (x int)')
      const locked = yield* Deferred.make<void>()
      const holder = yield* Effect.forkScoped(
        owner.transaction((tx) =>
          Effect.gen(function* () {
            yield* tx.query('lock table held')
            yield* Deferred.succeed(locked, undefined)
            return yield* Effect.never
          }),
        ),
      )
      yield* Deferred.await(locked)
      const waiter = yield* Effect.forkChild(
        owner.transaction((tx) => tx.query('lock table held')),
      )
      // Only the locks on the table of this test count: a server that
      // NIGEL_TEST_DATABASE_URL names can have other sessions that wait.
      const waiting = owner.query(
        `select 1 from pg_locks
          where not granted and relation = 'held'::regclass
            and database = (select oid from pg_database
                             where datname = current_database())`,
      )
      yield* blockedSessions(waiting)

      const interrupting = yield* Effect.forkChild(Fiber.interrupt(waiter))
      const ended = yield* Fiber.await(interrupting).pipe(
        /* external deadline: cancellation must finish with PostgreSQL still blocked */ Effect.timeoutOption(
          '2 seconds',
        ),
      )
      // The holder lets go in any case, so that a failure here ends too.
      yield* Fiber.interrupt(holder)
      assert.isTrue(
        Option.isSome(ended),
        'the interrupt waited until the lock was free',
      )
      assert.deepStrictEqual(yield* waiting, [])
    }),
  )

  // Live time: the test waits on the network, which the test clock does not
  // move.
  it.live('that is interrupted when no new connection gets through ends', () =>
    Effect.gen(function* () {
      const { name } = yield* testDatabase
      const proxy = yield* silencingProxy
      const url = new URL(inject('databaseOwnerAddress'))
      // The proxy listens on the loopback address, also when the test
      // server lies on another host.
      url.hostname = '127.0.0.1'
      url.port = String(proxy.port)
      url.pathname = `/${name}`
      const database = yield* Database.connect(url.href)

      const started = yield* Deferred.make<void>()
      const fiber = yield* Effect.forkChild(
        database.transaction((tx) =>
          Effect.gen(function* () {
            yield* tx.query('select 1')
            yield* Deferred.succeed(started, undefined)
            return yield* Effect.never
          }),
        ),
      )
      yield* Deferred.await(started)
      // From here on a new connection is taken and never answered.
      proxy.silence()

      yield* Fiber.interrupt(fiber)
    }),
  )

  // Live time: the test waits on the pool, which the test clock does not
  // move. The pool holds 10 connections, the default of pg.
  it.live('that is interrupted while it waits for a connection ends', () =>
    Effect.gen(function* () {
      const { owner } = yield* testDatabase
      // Ten transactions hold every connection of the pool.
      const holding = yield* Deferred.make<void>()
      let held = 0
      const holders = yield* Effect.forkChild(
        Effect.forEach(
          Array.from({ length: 10 }),
          () =>
            owner.transaction(() =>
              Effect.gen(function* () {
                held += 1
                if (held === 10) yield* Deferred.succeed(holding, undefined)
                return yield* Effect.never
              }),
            ),
          { concurrency: 'unbounded' },
        ),
      )
      yield* Deferred.await(holding)
      // Why eager: run through checkout to the first suspension with all ten clients held.
      const waiter = yield* Effect.forkChild(
        owner.transaction((tx) => tx.query('select 1')),
        { startImmediately: true },
      )

      const interrupting = yield* Effect.forkChild(Fiber.interrupt(waiter))
      const ended = yield* Fiber.await(interrupting).pipe(
        /* external deadline: cancellation must finish with PostgreSQL still blocked */ Effect.timeoutOption(
          '2 seconds',
        ),
      )
      yield* Fiber.interrupt(holders)
      assert.isTrue(Option.isSome(ended), 'the interrupt waited for the pool')
      // The connection that the waiter would have got goes back to the pool.
      assert.deepStrictEqual(yield* owner.query('select 1 as one'), [
        { one: 1 },
      ])
    }),
  )

  it.live('that is interrupted while the pool is full ends at once', () =>
    Effect.gen(function* () {
      const { name, owner } = yield* testDatabase
      yield* owner.query('create table held (x int)')
      const locked = yield* Deferred.make<void>()
      const holder = yield* Effect.forkScoped(
        owner.transaction((tx) =>
          Effect.gen(function* () {
            yield* tx.query('lock table held')
            yield* Deferred.succeed(locked, undefined)
            return yield* Effect.never
          }),
        ),
      )
      yield* Deferred.await(locked)
      // Every other connection of the pool waits for the lock of the holder.
      const waiters = yield* Effect.forkChild(
        Effect.forEach(
          Array.from({ length: 12 }),
          () => owner.transaction((tx) => tx.query('lock table held')),
          { concurrency: 'unbounded' },
        ),
      )
      // The nine other connections of the pool wait; the rest wait for one.
      // The server is asked over a connection of its own, as the pool is full.
      const waiting = onServer(
        `select 1 from pg_locks
          where not granted
            and database = (select oid from pg_database where datname = $1)`,
        [name],
      )
      yield* blockedSessions(waiting, 9)

      const interrupting = yield* Effect.forkChild(Fiber.interrupt(holder))
      const ended = yield* Fiber.await(interrupting).pipe(
        /* external deadline: cancellation must finish with PostgreSQL still blocked */ Effect.timeoutOption(
          '2 seconds',
        ),
      )
      assert.isTrue(Option.isSome(ended), 'the interrupt waited for the pool')
      yield* Fiber.join(waiters)
    }),
  )
})
