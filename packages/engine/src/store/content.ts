// Content that is stored once under its digest (see the database in 0.1 in
// docs/design/implementation.md). A payload holds a reference in the place of
// a long text. `store` of a change gives the reference, and `append` writes
// the content with the row of the reference in one statement.

import { createHash } from 'node:crypto'
import { Effect, Schema } from 'effect'
import type { DatabaseError, Statements } from './database.ts'
import { newSalt } from './hash.ts'
import { NotFoundError } from './not-found.ts'

/** A reference to stored content: its digest and its size in UTF-8 bytes. */
export const ContentReference = Schema.Struct({
  digest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)).annotate({
    description:
      'The SHA-256 of the UTF-8 bytes of the text, or of a salt of 16 bytes followed by them, as 64 hex characters.',
  }),
  size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
    description: 'The number of the UTF-8 bytes of the text.',
  }),
})
export type ContentReference = typeof ContentReference.Type

/** A text that `store` gave a reference for, until an event refers to it. */
export interface StoredText extends ContentReference {
  readonly text: string
  /** The salt as 32 hex characters, for a salted content alone. */
  readonly salt?: string
}

export interface StoreOptions {
  /**
   * Makes a salt of 16 random bytes and gives as digest the SHA-256 of those
   * bytes followed by the text. The digest is then of no use for guessing the
   * text, and two calls with the same text give two contents.
   */
  readonly salted?: boolean
}

/** The digest and the size of a text, salted when the options say so. */
export const storedText = (
  text: string,
  options: StoreOptions = {},
): Effect.Effect<StoredText> =>
  Effect.gen(function* () {
    const salt = options.salted === true ? yield* newSalt : undefined
    const bytes = Buffer.from(text, 'utf8')
    const hash = createHash('sha256')
    if (salt !== undefined) hash.update(Buffer.from(salt, 'hex'))
    return {
      digest: hash.update(bytes).digest('hex'),
      size: bytes.length,
      text,
      ...(salt === undefined ? {} : { salt }),
    }
  })

/**
 * Writes, for the event at `position`, each content that its payload refers
 * to: every object in the payload with the digest and the size of a text that
 * `store` gave in this change. The content and the row of the reference are
 * written in one statement. Why: a content that is there takes the lock of
 * its row with an update that changes nothing, so a writer waits for a delete
 * step that holds the row, and then writes the content again.
 */
export const writeReferences = (
  tx: Statements,
  task: string,
  position: number,
  payload: unknown,
  stored: ReadonlyMap<string, StoredText>,
) =>
  Effect.forEach(
    referencedIn(payload, stored),
    (content) =>
      tx.query(
        `with content as (
           insert into contents (digest, size, text, salt)
           values ($3, $4, $5, $6)
           on conflict (digest) do update set size = excluded.size
           returning digest
         )
         insert into event_contents (task, position, digest)
         select $1, $2, digest from content`,
        [
          task,
          position,
          content.digest,
          content.size,
          content.text,
          content.salt ?? null,
        ],
      ),
    { discard: true },
  )

// The stored texts that a payload refers to, each once, in the order of
// their digests. Why that order: `deleteUnreferenced` locks content rows in
// it, so two transactions never take them in opposite orders.
function referencedIn(
  payload: unknown,
  stored: ReadonlyMap<string, StoredText>,
): ReadonlyArray<StoredText> {
  const found = new Map<string, StoredText>()
  const visit = (value: unknown): void => {
    if (typeof value !== 'object' || value === null) return
    const { digest, size } = value as Record<string, unknown>
    const text = typeof digest === 'string' ? stored.get(digest) : undefined
    if (text !== undefined && text.size === size) found.set(text.digest, text)
    // The items of a list, and the members of an object.
    for (const inner of Object.values(value)) visit(inner)
  }
  visit(payload)
  return [...found.values()].sort((a, b) =>
    a.digest < b.digest ? -1 : a.digest > b.digest ? 1 : 0,
  )
}

/**
 * The text of a content, read by a task that refers to it. A digest that no
 * event of that task refers to is a `NotFoundError`, also when another task
 * refers to it.
 */
export const readContent = Effect.fnUntraced(function* (
  on: Statements,
  task: string,
  digest: string,
): Effect.fn.Return<string, NotFoundError | DatabaseError> {
  const [row] = yield* on.query(
    `select text from contents
      where digest = $2
        and exists (select 1 from event_contents
                     where task = $1 and digest = $2)`,
    [task, digest],
  )
  if (row === undefined) {
    return yield* new NotFoundError({
      what: 'content',
      id: digest,
      message: `no event of the task ${task} refers to the content ${digest}`,
    })
  }
  return String(row.text)
})

/**
 * The one step that deletes the contents of `digests` that nothing refers to,
 * on the connection of a transaction. It gives their number and leaves a
 * content that an event still refers to.
 *
 * Why two statements: the first locks the rows of the contents, and only the
 * second looks for references, with a view of the database taken after the
 * locks were granted. A writer that comes second waits for the lock and then
 * writes the content again, and a step that comes second waits for the writer
 * and then finds its reference. The rows are locked in the order of their
 * digests, so two steps never wait for each other.
 */
export const deleteUnreferenced = Effect.fnUntraced(function* (
  tx: Statements,
  digests: ReadonlyArray<string>,
): Effect.fn.Return<number, DatabaseError> {
  yield* tx.query(
    `select digest from contents where digest = any($1::text[])
      order by digest for update`,
    [digests],
  )
  const deleted = yield* tx.query(
    `delete from contents
      where digest = any($1::text[])
        and not exists (select 1 from event_contents r
                         where r.digest = contents.digest)
      returning digest`,
    [digests],
  )
  return deleted.length
})
