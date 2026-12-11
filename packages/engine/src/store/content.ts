// Content that is stored once for its task under its digest (see the database
// in 0.1 in docs/design/implementation.md). A payload holds a reference in the
// place of a long text. `store` of a change gives the reference, and `append`
// writes the content with the row of the reference in one statement.
//
// Why a content belongs to one task: it is then read and written under the
// lock of that task alone. A change takes no lock of a row that another task
// can want, so it never waits for a change to another task, and two changes
// can never wait for each other.

import { createHash } from 'node:crypto'
import { Effect, Schema } from 'effect'
import { holdsZero } from '../definition/words.ts'
import type { DatabaseError, NoAnswerError, Statements } from './database.ts'
import { defaults } from './defaults.ts'
import { newSalt } from './hash.ts'
import { Name, storeInput } from './input.ts'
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

/**
 * The digest and the size of a text, salted when the options say so. A text
 * above the limit of a content is a fault of the caller: the code that takes
 * a text checks its size when the text is handed in.
 */
export const storedText = (
  text: string,
  options: StoreOptions = {},
): Effect.Effect<StoredText> =>
  Effect.gen(function* () {
    if (Buffer.byteLength(text, 'utf8') > defaults.content.bytes) {
      return yield* Effect.die(
        new Error(
          `a content is longer than ${defaults.content.bytes} bytes in UTF-8`,
        ),
      )
    }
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
 * written in one statement. A content that the task holds already is left as
 * it is.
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
           insert into contents (task, digest, size, text, salt)
           values ($1, $3, $4, $5, $6)
           on conflict (task, digest) do nothing
         )
         insert into event_contents (task, position, digest)
         values ($1, $2, $3)`,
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

/**
 * The first of `members` of a payload whose reference `store` did not give
 * in this change, or nothing.
 *
 * Why: the content of a reference is written with the row of the reference.
 * A reference that an earlier change or another task gave would get no row of
 * its own, and its text would go with the events that brought it.
 */
export function unstoredMember(
  payload: unknown,
  members: ReadonlyArray<string>,
  stored: ReadonlyMap<string, StoredText>,
): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const held: Readonly<Record<string, unknown>> = { ...payload }
  return members.find((member) => {
    const reference = held[member]
    // A payload that takes another shape, such as a link, lacks the member.
    if (typeof reference !== 'object' || reference === null) return false
    const { digest, size } = reference as Record<string, unknown>
    const text = typeof digest === 'string' ? stored.get(digest) : undefined
    return text === undefined || text.size !== size
  })
}

// The stored texts that a payload refers to, each once.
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
  return [...found.values()]
}

/**
 * The text of a content, read by a task that refers to it. A digest that no
 * event of that task refers to is a `NotFoundError`, also when another task
 * holds the same text.
 */
export const readContent = storeInput(
  Schema.Struct({ task: Name.task, content: Name.content }),
  (_on: Statements, task: string, digest: string) => ({
    task,
    content: digest,
  }),
  Effect.fnUntraced(function* (
    {
      task,
      content: digest,
    }: { readonly task: string; readonly content: string },
    on: Statements,
  ): Effect.fn.Return<string, NotFoundError | DatabaseError | NoAnswerError> {
    // Why no query for a text with a zero character: the database refuses
    // it, and it names no task and no content.
    const [row] =
      holdsZero(task) || holdsZero(digest)
        ? []
        : yield* on.query(
            `select text from contents
            where task = $1 and digest = $2
              and exists (select 1 from event_contents
                           where task = $1 and digest = $2)`,
            [task, digest],
          )
    if (row === undefined) return yield* noContent(task, digest)
    return String(row.text)
  }),
  // A text with a zero character names no task and no content, so no event
  // of the task refers to the content.
  (_fault, _on, task, digest) => noContent(task, digest),
)

const noContent = (task: string, digest: string) =>
  Effect.fail(
    new NotFoundError({
      what: 'content',
      id: digest,
      message: `no event of the task ${task} refers to the content ${digest}`,
    }),
  )

/**
 * The one step that deletes the contents of `digests` of a task that no event
 * of the task refers to. It gives their number and leaves a content that an
 * event still refers to. It runs in the change of that task, on its
 * connection.
 *
 * Why in the change of the task: every reference of the task is written under
 * the lock of the task, so no reference can come or go while the step looks.
 * The role of the control plane can delete no reference, and the database
 * refuses to delete a content that an event still refers to.
 */
export const deleteUnreferenced = Effect.fnUntraced(function* (
  tx: Statements,
  task: string,
  digests: ReadonlyArray<string>,
): Effect.fn.Return<number, DatabaseError | NoAnswerError> {
  const deleted = yield* tx.query(
    `delete from contents
      where task = $1 and digest = any($2::text[])
        and not exists (select 1 from event_contents r
                         where r.task = contents.task
                           and r.digest = contents.digest)
      returning digest`,
    [task, digests],
  )
  return deleted.length
})
