import { createHash } from 'node:crypto'
import { Effect } from 'effect'
import type { BlobStore } from '../../src/runner/blobs.ts'

export function memoryBlobs(): BlobStore {
  const files = new Map<string, Uint8Array>()
  return {
    put: (task, bytes) =>
      Effect.sync(() => {
        const digest = createHash('sha256').update(bytes).digest('hex')
        files.set(`${task}/${digest}`, new Uint8Array(bytes))
        return digest
      }),
    read: (task, digest) =>
      Effect.sync(() => files.get(`${task}/${digest}`)?.slice()),
    delete: (task, digest) =>
      Effect.sync(() => {
        files.delete(`${task}/${digest}`)
      }),
  }
}
