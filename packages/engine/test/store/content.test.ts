import { createHash } from 'node:crypto'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import {
  deleteUnreferenced,
  readContent,
  type StoreOptions,
} from '../../src/store/content.ts'
import { Database } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import { NotFoundError } from '../../src/store/not-found.ts'
import { type TaskContext, withTask } from '../../src/store/with-task.ts'
import { createProjectAndTask, newTask } from '../helpers/engine.ts'
import { alice, defectOf, withStore } from '../helpers/store.ts'

// A text of 8 characters and 12 bytes in UTF-8, and its SHA-256, worked out
// with `printf 'Grüße, €' | sha256sum`.
const text = 'Grüße, €'
const digest =
  '09e6d42a48427c7bc2c5b2dabfc70668f4e34e627bc0e52b544d7d3acfced28c'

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

// The rows in the order of their tasks, as `order by task` gives them. The
// ids of two tasks of one moment come in either order.
const byTask = <A extends { readonly task: string }>(rows: Array<A>) =>
  rows.sort((a, b) => a.task.localeCompare(b.task))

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
const unreference = (
  owner: Database['Service'],
  task: string,
  digest: string,
) =>
  owner.query('delete from event_contents where task = $1 and digest = $2', [
    task,
    digest,
  ])

// The step that deletes the contents that nothing refers to, in a change of
// the task of its own. It gives the number of the contents that it deleted.
const step = (task: string, digests: ReadonlyArray<string>) =>
  withTask(task, ({ tx }) => deleteUnreferenced(tx, task, digests))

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
          payload: { title: 'Plan', document },
          actor: alice,
        })
      }),
    { discard: true },
  )

// Stores a text and appends an artifact whose document it is, in a change of
// its own. It gives the reference.
const document = (task: string, body: string, options?: StoreOptions) =>
  withTask(task, ({ store, append }) =>
    Effect.gen(function* () {
      const document = yield* store(body, options)
      yield* append({
        type: 'artifact.added',
        payload: { title: 'Plan', document },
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
          const { task } = yield* createProjectAndTask
          const reference = yield* withTask(task, ({ store }) => store(text))
          assert.deepStrictEqual(reference, { digest, size: 12 })
          const empty = yield* withTask(task, ({ store }) => store(''))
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
        const { task } = yield* createProjectAndTask
        yield* withTask(task, ({ store }) => store('never referred to'))
        yield* withTask(task, ({ store, append }) =>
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
          { task, digest, size: 12, text, salt: null },
        ])
        assert.deepStrictEqual(yield* references(owner), [{ task, digest }])
      }),
    ),
  )

  // Why: an event whose reference has no row of its own would lose its
  // text when the events that brought the content are removed.
  it.effect.each([
    { what: 'an earlier change of the task gave', from: 'earlier' },
    { what: 'another task holds', from: 'other' },
    { what: 'nothing holds', from: 'nothing' },
    { what: 'has another size than the stored text', from: 'size' },
  ] as const)(
    'append refuses a reference that $what, with a defect that names the member',
    ({ from }) =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { project, task } = yield* createProjectAndTask
          const other = (yield* createTask(newTask(project))).id
          const earlier = yield* document(task, text)
          const elsewhere = yield* document(other, 'a plan of the other task')
          const message = yield* defectOf(
            withTask(task, ({ store, append }) =>
              Effect.gen(function* () {
                const stored = yield* store('a review')
                const reference = {
                  earlier,
                  other: elsewhere,
                  nothing: { digest: 'f'.repeat(64), size: 0 },
                  size: { ...stored, size: stored.size + 1 },
                }[from]
                yield* append({
                  type: 'artifact.added',
                  payload: { title: 'Plan', document: reference },
                  actor: alice,
                })
              }),
            ),
          )
          assert.include(message, 'artifact.added')
          assert.include(message, 'document')
          assert.deepStrictEqual(
            yield* references(owner),
            byTask([
              { task, digest },
              { task: other, digest: elsewhere.digest },
            ]),
          )
        }),
      ),
  )

  it.effect('takes a text of the limit, and refuses a longer one', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const limit = defaults.content.bytes
        const reference = yield* withTask(task, ({ store }) =>
          store('x'.repeat(limit)),
        )
        assert.strictEqual(reference.size, limit)
        for (const long of [
          'x'.repeat(limit + 1),
          // Half as many characters as the limit has bytes, and one more.
          'é'.repeat(limit / 2 + 1),
        ]) {
          const message = yield* defectOf(
            withTask(task, ({ store }) => store(long)),
          )
          assert.include(message, `${limit} bytes`)
        }
      }),
    ),
  )

  it.effect('keeps the same text in two events as one content', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        yield* document(task, text)
        yield* document(task, text)
        assert.deepStrictEqual(yield* contents(owner), [
          { task, digest, size: 12, text, salt: null },
        ])
        assert.deepStrictEqual(yield* references(owner), [
          { task, digest },
          { task, digest },
        ])
      }),
    ),
  )

  it.effect(
    'salts a content with 16 random bytes, at each call anew, when asked',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { task } = yield* createProjectAndTask
          const a = yield* document(task, text, { salted: true })
          const b = yield* document(task, text, { salted: true })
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
    withStore(() =>
      Effect.gen(function* () {
        const { project, task } = yield* createProjectAndTask
        const other = (yield* createTask(newTask(project))).id
        const reference = yield* document(task, text)
        const database = yield* Database
        assert.strictEqual(
          yield* readContent(database, task, reference.digest),
          text,
        )
        for (const [reader, digest] of [
          [other, reference.digest],
          [task, 'f'.repeat(64)],
        ] as const) {
          const error = yield* Effect.flip(
            readContent(database, reader, digest),
          )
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
          const { task } = yield* createProjectAndTask
          const gone = yield* document(task, 'a plan that loses its reference')
          const kept = yield* document(task, text)
          yield* unreference(owner, task, gone.digest)
          assert.strictEqual(yield* step(task, [gone.digest, kept.digest]), 1)
          assert.deepStrictEqual(yield* contents(owner), [
            { task, digest, size: 12, text, salt: null },
          ])
        }),
      ),
  )
  // Why: the hash of an event covers the digest in its payload and not the
  // row of the reference. A role that could delete that row could take the
  // text of an event away, and no check of the thread would show it.
  it.effect(
    'keeps its references, and itself while an event refers to it, from the role of the control plane',
    () =>
      withStore(({ owner, app }) =>
        Effect.gen(function* () {
          const { task } = yield* createProjectAndTask
          yield* document(task, text)
          for (const statement of [
            'delete from event_contents',
            `update event_contents set digest = '${'f'.repeat(64)}'`,
            'truncate event_contents',
            `update contents set text = 'another text'`,
            'truncate contents',
          ]) {
            const error = yield* Effect.flip(app.query(statement))
            // 42501 is insufficient_privilege.
            assert.strictEqual(error.code, '42501', statement)
          }
          const referred = yield* Effect.flip(app.query('delete from contents'))
          // 23503 is foreign_key_violation.
          assert.strictEqual(referred.code, '23503')
          assert.deepStrictEqual(yield* contents(owner), [
            { task, digest, size: 12, text, salt: null },
          ])
          assert.deepStrictEqual(yield* references(owner), [{ task, digest }])
        }),
      ),
  )

  // Why the database checks it: the hash of an event covers the digest in
  // its payload and not the stored text. A role that can delete a content
  // could otherwise write another text under the same digest.
  it.effect.each([
    {
      what: 'another text than its digest names',
      row: { digest, size: 12, text: 'another text', salt: null },
    },
    {
      what: 'another size than its text has',
      row: { digest, size: 8, text, salt: null },
    },
    {
      what: 'a salt that its digest does not hold',
      row: { digest, size: 12, text, salt: '00'.repeat(16) },
    },
  ])('cannot be written with $what, by either role', ({ row }) =>
    withStore(({ owner, app }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        for (const role of [owner, app]) {
          const error = yield* Effect.flip(
            role.query(
              `insert into contents (task, digest, size, text, salt)
               values ($1, $2, $3, $4, $5)`,
              [task, row.digest, row.size, row.text, row.salt],
            ),
          )
          assert.strictEqual(error.code, '23514')
        }
        assert.deepStrictEqual(yield* contents(owner), [])
      }),
    ),
  )
})

describe('a content of two tasks', () => {
  it.effect('is a content of each task, and the step deletes one alone', () =>
    withStore(({ owner }) =>
      Effect.gen(function* () {
        const { project, task } = yield* createProjectAndTask
        const other = (yield* createTask(newTask(project))).id
        yield* document(task, text)
        yield* document(other, text)
        assert.deepStrictEqual(
          yield* contents(owner),
          byTask([
            { task, digest, size: 12, text, salt: null },
            { task: other, digest, size: 12, text, salt: null },
          ]),
        )
        yield* unreference(owner, task, digest)
        assert.strictEqual(yield* step(task, [digest]), 1)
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
          const { project, task } = yield* createProjectAndTask
          const other = (yield* createTask(newTask(project))).id
          const appended = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const open = yield* Effect.forkChild(
            withTask(task, (context) =>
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
              [task, 'a plan'],
              [task, 'a review'],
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
          const { task } = yield* createProjectAndTask
          yield* document(task, text)
          yield* unreference(owner, task, digest)
          const database = yield* Database
          const stepped = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const stepping = yield* Effect.forkChild(
            withTask(task, ({ tx }) =>
              Effect.gen(function* () {
                const deleted = yield* deleteUnreferenced(tx, task, [digest])
                yield* Deferred.succeed(stepped, undefined)
                yield* Deferred.await(release)
                return deleted
              }),
            ),
          )
          yield* Deferred.await(stepped)
          const writer = yield* Effect.forkChild(document(task, text))
          yield* untilWaitingForLock(owner)
          yield* Deferred.succeed(release, undefined)
          assert.strictEqual(yield* Fiber.join(stepping), 1)
          yield* Fiber.join(writer)
          assert.deepStrictEqual(yield* contents(owner), [
            { task, digest, size: 12, text, salt: null },
          ])
          assert.deepStrictEqual(yield* references(owner), [{ task, digest }])
          assert.strictEqual(yield* readContent(database, task, digest), text)
        }),
      ),
  )

  it.effect(
    'do not cross when the writer comes first: the step waits and finds the reference',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { task } = yield* createProjectAndTask
          yield* document(task, text)
          yield* unreference(owner, task, digest)
          const database = yield* Database
          const appended = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const writer = yield* Effect.forkChild(
            withTask(task, (context) =>
              Effect.gen(function* () {
                yield* artifacts(context, [text])
                yield* Deferred.succeed(appended, undefined)
                yield* Deferred.await(release)
              }),
            ),
          )
          yield* Deferred.await(appended)
          const stepping = yield* Effect.forkChild(step(task, [digest]))
          yield* untilWaitingForLock(owner)
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(writer)
          assert.strictEqual(yield* Fiber.join(stepping), 0)
          assert.deepStrictEqual(yield* contents(owner), [
            { task, digest, size: 12, text, salt: null },
          ])
          assert.strictEqual(yield* readContent(database, task, digest), text)
        }),
      ),
  )
})
