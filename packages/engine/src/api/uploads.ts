import { Cause, Effect, Stream } from 'effect'
import { validDestinations } from '../definition/file-path.ts'
import type { fileActions } from '../engine/background.ts'
import type { BlobStore } from '../runner/blobs.ts'
import { scanFile } from '../runner/publication.ts'
import { Database } from '../store/database.ts'
import { defaults } from '../store/defaults.ts'
import { newId } from '../store/ids.ts'
import { TransactionClock } from '../store/transaction-clock.ts'
import { type ContentCheck, ContentError } from './content.ts'
import type { Upload } from './contract.ts'

const invalid = () =>
  new ContentError({
    status: 422,
    code: 'invalid_input',
    field: 'files',
    message: 'Invalid input files.',
  })

// A network chunk can cross any number of file boundaries. Keep only its unused suffix.
export function uploadReader(reader: ReadableStreamDefaultReader<Uint8Array>) {
  let rest: Uint8Array = new Uint8Array()
  const take = async (limit: number) => {
    while (!rest.length) {
      const next = await reader.read()
      if (next.done) return
      rest = next.value
    }
    const bytes = rest.subarray(0, limit)
    rest = rest.subarray(bytes.length)
    return bytes
  }
  const exact = async (size: number) => {
    const out = Buffer.alloc(size)
    let offset = 0
    while (offset < size) {
      const bytes = await take(size - offset)
      if (!bytes) throw invalid()
      out.set(bytes, offset)
      offset += bytes.length
    }
    return out
  }
  return {
    metadata: async () => {
      const size = (await exact(4)).readUInt32BE()
      if (size > defaults.controlBytes.task) return
      return exact(size)
    },
    receive: Effect.fnUntraced(function* (
      files: typeof Upload.Type.files,
      blobs: BlobStore,
      actions: Effect.Success<typeof fileActions>,
      content: ContentCheck['Service'],
    ) {
      if (!validDestinations(files)) return yield* invalid()
      const masker = yield* content.binary
      const clock = yield* TransactionClock
      const db = yield* Database
      const uploadId = yield* db.transaction((tx) =>
        Effect.flatMap(clock.time(tx), (time) => newId('tsk', time)),
      )
      yield* Effect.addFinalizer(() => blobs.pruneEmpty(uploadId))
      const promoted = yield* actions.publish(uploadId, blobs.delete)
      const entries = []
      const held = new Set<string>()
      let total = 0
      for (const { path, size } of files) {
        yield* blobs.checkSpace(size)
        let left = size
        const secret = scanFile(masker)
        const bytes = Stream.fromEffectRepeat(
          Effect.gen(function* () {
            if (!left) return yield* Cause.done()
            const chunk = yield* Effect.tryPromise({
              try: () => take(left),
              catch: invalid,
            })
            if (!chunk) return yield* invalid()
            if (secret(chunk))
              return yield* new ContentError({
                status: 422,
                code: 'secret_in_input',
                field: 'files',
                message: 'Remove secrets from input files.',
              })
            left -= chunk.length
            return chunk
          }),
        )
        const digest = yield* blobs.put(uploadId, bytes, promoted)
        if (!held.has(digest)) total += size
        if (total > defaults.tools.taskFileBytes) return yield* invalid()
        held.add(digest)
        entries.push({ path, size, digest })
      }
      if (yield* Effect.tryPromise({ try: () => take(1), catch: invalid }))
        return yield* invalid()
      return { uploadId, entries }
    }),
  }
}
