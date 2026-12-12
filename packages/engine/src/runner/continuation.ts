import { createHash } from 'node:crypto'
import { Effect, Stream } from 'effect'
import type { TaskFile } from '../definition/run-spec.ts'
import { holdsZero } from '../definition/words.ts'
import { Database } from '../store/database.ts'
import { readFileVersions } from '../store/thread.ts'
import type { BlobStore } from './blobs.ts'

export type Continuation =
  | { readonly mode: 'observation_only' }
  | {
      readonly mode: 'automatic' | 'assisted'
      /** The factory names the inputs. The operation binds them to attachment cursors. */
      readonly required: ReadonlyArray<string>
      readonly submitted: ReadonlyMap<string, string>
    }

interface Problem {
  readonly input: string
  readonly reason: 'missing' | 'removed' | 'inaccessible' | 'changed'
}

const checkBytes = Effect.fnUntraced(
  function* (task: string, file: TaskFile, blobs: BlobStore) {
    const bytes = yield* blobs.read(task, file.digest)
    if (bytes === undefined) return 'missing' as const
    const hash = createHash('sha256')
    let size = 0
    yield* Stream.runForEach(bytes, (chunk) =>
      Effect.sync(() => {
        hash.update(chunk)
        size += chunk.byteLength
      }),
    )
    if (size !== file.size || hash.digest('hex') !== file.digest)
      return 'changed' as const
  },
  Effect.scoped,
  Effect.catchTag('BlobError', () => Effect.succeed('inaccessible' as const)),
)

export const checkContinuation = Effect.fnUntraced(function* (
  task: string,
  contract: Continuation,
  producers: ReadonlySet<string>,
  blobs: BlobStore,
) {
  const problems: Problem[] = []
  if (contract.mode === 'observation_only')
    return { outcome: contract.mode, problems } as const
  const bindings = contract.required.map((input) => ({
    input,
    cursor: contract.submitted.get(input),
  }))
  const cursors = bindings.flatMap(({ cursor }) =>
    cursor === undefined || holdsZero(cursor) ? [] : [cursor],
  )
  const read = readFileVersions(yield* Database, task, cursors)
  const files = yield* read
  const faults = new Map<string, Problem['reason']>()
  for (const [cursor, file] of files) {
    if (file === 'removed') continue
    if (!producers.has(file.stage)) {
      faults.set(cursor, 'inaccessible')
      continue
    }
    const reason = yield* checkBytes(task, file, blobs)
    if (reason !== undefined) faults.set(cursor, reason)
  }
  // Why read again: an open stream can outlive removal of its attachment.
  const current = yield* read
  for (const { input, cursor } of bindings) {
    if (cursor === undefined || !files.has(cursor) || !current.has(cursor)) {
      problems.push({ input, reason: 'missing' })
      continue
    }
    const reason =
      current.get(cursor) === 'removed' ? 'removed' : faults.get(cursor)
    if (reason !== undefined) problems.push({ input, reason })
  }
  return {
    outcome:
      problems.length && contract.mode === 'automatic'
        ? 'refused'
        : contract.mode,
    problems,
  } as const
})
