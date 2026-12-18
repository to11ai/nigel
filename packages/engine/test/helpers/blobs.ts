import { createHash } from 'node:crypto'
import { Effect, Stream } from 'effect'
import type { BlobStore } from '../../src/runner/blobs.ts'

export function memoryBlobs(): BlobStore {
  const files = new Map<string, Uint8Array>()
  return {
    pruneEmpty: () => Effect.void,
    recover: () => Effect.void,
    checkSpace: () => Effect.void,
    put: (task, source, promoted) =>
      Effect.gen(function* () {
        const bytes = Buffer.concat(yield* Stream.runCollect(source))
        const digest = createHash('sha256').update(bytes).digest('hex')
        if (!files.has(`${task}/${digest}`)) promoted?.(digest)
        files.set(`${task}/${digest}`, new Uint8Array(bytes))
        return digest
      }),
    read: (task, digest) =>
      Effect.sync(() => {
        const bytes = files.get(`${task}/${digest}`)
        return bytes && Stream.succeed(bytes.slice())
      }),
    delete: (task, digest) =>
      Effect.sync(() => {
        files.delete(`${task}/${digest}`)
      }),
  }
}
