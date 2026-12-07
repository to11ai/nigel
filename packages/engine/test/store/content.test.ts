import { createHash } from 'node:crypto'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Exit, Fiber } from 'effect'
import {
  deleteUnreferenced,
  readContent,
  type StoreOptions,
} from '../../src/store/content.ts'
import { Database } from '../../src/store/database.ts'
import { NotFoundError } from '../../src/store/not-found.ts'
import { type TaskContext, withTask } from '../../src/store/with-task.ts'
import { alice, ids, insertTask, withStore } from '../helpers/store.ts'

// A text of 8 characters and 12 bytes in UTF-8, and its SHA-256, worked out
// with `printf 'Grüße, €' | sha256sum`.
const text = 'Grüße, €'
const digest =
  '09e6d42a48427c7bc2c5b2dabfc70668f4e34e627bc0e52b544d7d3acfced28c'

// A second task of the same project.
const other = 'tsk_01m904g9m0fparxt416r4hcvvc'

// The rows of the two tables, read as the owner. Why the tables: that a
// content is stored once for its task is what was promised.
const contents = (owner: Database['Service']) =>
  owner.query(
    `select task, digest, size, text, salt from contents
      order by task, digest, text`,
  )

// The SHA-256 of the UTF-8 bytes of a text, worked out apart from the store.
const digestOf = (body: string) =>
  createHash('sha256').update(Buffer.from(body, 'utf8')).digest('hex')

const references = (owner: Database['Service']) =>
  owner.query(
    'select task, digest from event_contents order by task, position, digest',
  )

// Returns once a session of this database waits for a lock.
const untilWaitingForLock = (owner: Database['Service']) =>
  Effect.gen(function* () {
    for (;;) {
      const [row] = yield* owner.query(
        `select count(*)::int as n from pg_locks l
           join pg_stat_activity a using (pid)
          where not l.granted and a.datname = current_database()`,
      )
      if (Number(row?.n) > 0) return
      yield* Effect.yieldNow
    }
  })

// Takes every reference of the task to a content away by hand, as the owner,
// so that nothing refers to it any more.
const unreference = (owner: Database['Service'], digest: string) =>
  owner.query('delete from event_contents where task = $1 and digest = $2', [
    ids.task,
    digest,
  ])

// The step that deletes the contents that nothing refers to, in a change of
// the task of its own. It gives the number of the contents that it deleted.
const step = (digests: ReadonlyArray<string>) =>
  withTask(ids.task, ({ tx }) => deleteUnreferenced(tx, ids.task, digests))

// Appends one artifact for each text, in the order of the texts.
const artifacts = (
  { store, append }: TaskContext,
  texts: ReadonlyArray<string>,
) =>
  Effect.forEach(
    texts,
    (body) =>
      Effect.gen(function* () {
        const document = yield* store(body)
        yield* append({
          type: 'artifact.added',
          payload: { document },
          actor: alice,
        })
      }),
    { discard: true },
  )

// Stores a text and appends an artifact whose document it is, in a change of
// its own. It gives the reference.
const document = (
  body: string,
  options?: StoreOptions,
  task: string = ids.task,
) =>
  withTask(task, ({ store, append }) =>
    Effect.gen(function* () {
      const document = yield* store(body, options)
      yield* append({
        type: 'artifact.added',
        payload: { document },
        actor: alice,
      })
      return document
    }),
  )

describe('store', () => {
  it.effect(
    'gives the SHA-256 of the UTF-8 bytes of a text and their number',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const reference = yield* withTask(ids.task, ({ store }) =>
            store(text),
          )
          assert.deepStrictEqual(reference, { digest, size: 12 })
          const empty = yield* withTask(ids.task, ({ store }) => store(''))
          assert.deepStrictEqual(empty, {
            digest:
              'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
            size: 0,
          })
        }),
      ),
  )

  it.effect('writes nothing, and append writes what an event refers to', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        yield* withTask(ids.task, ({ store }) => store('never referred to'))
        yield* withTask(ids.task, ({ store, append }) =>
          Effect.gen(function* () {
            yield* store('stored, and not referred to')
            const document = yield* store(text)
            yield* append({
              type: 'artifact.added',
              payload: { title: 'Plan', document },
              actor: alice,
            })
          }),
        )
        assert.deepStrictEqual(yield* contents(owner), [
          { task: ids.task, digest, size: 12, text, salt: null },
        ])
        assert.deepStrictEqual(yield* references(owner), [
          { task: ids.task, digest },
        ])
      }),
    ),
  )

  it.effect('keeps the same text in two events as one content', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        yield* document(text)
        yield* document(text)
        assert.deepStrictEqual(yield* contents(owner), [
          { task: ids.task, digest, size: 12, text, salt: null },
        ])
        assert.deepStrictEqual(yield* references(owner), [
          { task: ids.task, digest },
          { task: ids.task, digest },
        ])
      }),
    ),
  )

  it.effect(
    'salts a content with 16 random bytes, at each call anew, when asked',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const a = yield* document(text, { salted: true })
          const b = yield* document(text, { salted: true })
          assert.notStrictEqual(a.digest, b.digest)
          assert.notInclude([a.digest, b.digest], digest)
          assert.deepStrictEqual([a.size, b.size], [12, 12])
          const rows = yield* contents(owner)
          assert.strictEqual(rows.length, 2)
          for (const row of rows) {
            const salt = String(row.salt)
            assert.match(salt, /^[0-9a-f]{32}$/)
            // The SHA-256 of the bytes of the salt followed by the text.
            assert.strictEqual(
              row.digest,
              createHash('sha256')
                .update(Buffer.from(salt, 'hex'))
                .update(Buffer.from(text, 'utf8'))
                .digest('hex'),
            )
          }
        }),
      ),
  )
})

describe('a content', () => {
  it.effect('is read by a task that refers to it, and by no other', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        yield* insertTask(owner, { id: other, number: 2 })
        const reference = yield* document(text)
        const database = yield* Database
        assert.strictEqual(
          yield* readContent(database, ids.task, reference.digest),
          text,
        )
        for (const [task, digest] of [
          [other, reference.digest],
          [ids.task, 'f'.repeat(64)],
        ] as const) {
          const error = yield* Effect.flip(readContent(database, task, digest))
          assert.instanceOf(error, NotFoundError)
          assert.strictEqual(error.what, 'content')
          assert.strictEqual(error.id, digest)
        }
      }),
    ),
  )

  it.effect(
    'is deleted by the step when nothing refers to it, and kept otherwise',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const gone = yield* document('a plan that loses its reference')
          const kept = yield* document(text)
          yield* unreference(owner, gone.digest)
          assert.strictEqual(yield* step([gone.digest, kept.digest]), 1)
          assert.deepStrictEqual(yield* contents(owner), [
            { task: ids.task, digest, size: 12, text, salt: null },
          ])
        }),
      ),
  )
})

describe('a content of two tasks', () => {
  it.effect('is a content of each task, and the step deletes one alone', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        yield* insertTask(owner, { id: other, number: 2 })
        yield* document(text)
        yield* document(text, undefined, other)
        assert.deepStrictEqual(yield* contents(owner), [
          { task: ids.task, digest, size: 12, text, salt: null },
          { task: other, digest, size: 12, text, salt: null },
        ])
        yield* unreference(owner, digest)
        assert.strictEqual(yield* step([digest]), 1)
        assert.deepStrictEqual(yield* contents(owner), [
          { task: other, digest, size: 12, text, salt: null },
        ])
        const database = yield* Database
        assert.strictEqual(yield* readContent(database, other, digest), text)
      }),
    ),
  )

  // Why: a change waits for the lock of its own task and for nothing else,
  // so two changes can never wait for each other.
  it.effect(
    'is written by a change that does not wait for an open change of the other task',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          yield* insertTask(owner, { id: other, number: 2 })
          const appended = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const open = yield* Effect.forkChild(
            withTask(ids.task, (context) =>
              Effect.gen(function* () {
                yield* artifacts(context, ['a plan', 'a review'])
                yield* Deferred.succeed(appended, undefined)
                yield* Deferred.await(release)
              }),
            ),
          )
          yield* Deferred.await(appended)
          // The same texts in the opposite order, while the first change is
          // open.
          yield* withTask(other, (context) =>
            artifacts(context, ['a review', 'a plan']),
          )
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(open)
          const rows = yield* contents(owner)
          assert.deepStrictEqual(
            rows.map((row) => [row.task, row.text]),
            [
              [ids.task, 'a plan'],
              [ids.task, 'a review'],
              [other, 'a plan'],
              [other, 'a review'],
            ].sort(
              ([a, x], [b, y]) =>
                String(a).localeCompare(String(b)) ||
                digestOf(String(x)).localeCompare(digestOf(String(y))),
            ),
          )
        }),
      ),
  )
})

// Why: both write under the lock of the task, so one waits for the other.
describe('a new reference and the delete step', () => {
  it.effect(
    'do not cross when the step comes first: the writer waits and writes the content again',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          yield* document(text)
          yield* unreference(owner, digest)
          const database = yield* Database
          const stepped = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const stepping = yield* Effect.forkChild(
            withTask(ids.task, ({ tx }) =>
              Effect.gen(function* () {
                const deleted = yield* deleteUnreferenced(tx, ids.task, [
                  digest,
                ])
                yield* Deferred.succeed(stepped, undefined)
                yield* Deferred.await(release)
                return deleted
              }),
            ),
          )
          yield* Deferred.await(stepped)
          const writer = yield* Effect.forkChild(document(text))
          yield* untilWaitingForLock(owner)
          yield* Deferred.succeed(release, undefined)
          assert.strictEqual(yield* Fiber.join(stepping), 1)
          yield* Fiber.join(writer)
          assert.deepStrictEqual(yield* contents(owner), [
            { task: ids.task, digest, size: 12, text, salt: null },
          ])
          assert.deepStrictEqual(yield* references(owner), [
            { task: ids.task, digest },
          ])
          assert.strictEqual(
            yield* readContent(database, ids.task, digest),
            text,
          )
        }),
      ),
  )

  it.effect(
    'do not cross when the writer comes first: the step waits and finds the reference',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          yield* document(text)
          yield* unreference(owner, digest)
          const database = yield* Database
          const appended = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const writer = yield* Effect.forkChild(
            withTask(ids.task, (context) =>
              Effect.gen(function* () {
                yield* artifacts(context, [text])
                yield* Deferred.succeed(appended, undefined)
                yield* Deferred.await(release)
              }),
            ),
          )
          yield* Deferred.await(appended)
          const stepping = yield* Effect.forkChild(step([digest]))
          yield* untilWaitingForLock(owner)
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(writer)
          assert.strictEqual(yield* Fiber.join(stepping), 0)
          assert.deepStrictEqual(yield* contents(owner), [
            { task: ids.task, digest, size: 12, text, salt: null },
          ])
          assert.strictEqual(
            yield* readContent(database, ids.task, digest),
            text,
          )
        }),
      ),
  )
})

describe('the content rows of an event', () => {
  it.effect(
    'are locked in the order of their digests, whatever order the payload holds',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          // Two texts, the one with the higher digest first in the payload.
          const [low, high] = ['one', 'two'].sort((a, b) =>
            createHash('sha256')
              .update(a)
              .digest('hex')
              .localeCompare(createHash('sha256').update(b).digest('hex')),
          ) as [string, string]
          const submit = withTask(ids.task, ({ store, append }) =>
            Effect.gen(function* () {
              const first = yield* store(high)
              const second = yield* store(low)
              yield* append({
                type: 'result.submitted',
                payload: { stage: 'build', result: { first, second } },
                actor: alice,
              })
              return { high: first.digest, low: second.digest }
            }),
          )
          const digests = yield* submit
          // A transaction holds the row of the lower digest.
          const locked = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const holder = yield* Effect.forkChild(
            owner.transaction((tx) =>
              tx
                .query('select 1 from contents where digest = $1 for update', [
                  digests.low,
                ])
                .pipe(
                  Effect.andThen(Deferred.succeed(locked, undefined)),
                  Effect.andThen(Deferred.await(release)),
                ),
            ),
          )
          yield* Deferred.await(locked)
          const writer = yield* Effect.forkChild(submit)
          yield* untilWaitingForLock(owner)
          // The writer waits for the lower digest and holds no higher one.
          const probe = yield* Effect.exit(
            owner.transaction((tx) =>
              tx.query(
                'select 1 from contents where digest = $1 for update nowait',
                [digests.high],
              ),
            ),
          )
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(holder)
          yield* Fiber.join(writer)
          assert.isTrue(Exit.isSuccess(probe))
        }),
      ),
  )
})
