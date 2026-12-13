import { createHash } from 'node:crypto'
import { Effect, Schema, Stream } from 'effect'
import type { TaskFile } from '../definition/run-spec.ts'
import type { Sandbox } from '../sandbox/types.ts'
import { Blobs } from './blobs.ts'

class RestoreError extends Schema.TaggedError<RestoreError>()('RestoreError', {
  message: Schema.String,
}) {}

export function handoffConflict(files: ReadonlyArray<TaskFile>) {
  const selected = new Set(files.map(({ path }) => path))
  for (const path of selected) {
    for (
      let slash = path.indexOf('/');
      slash >= 0;
      slash = path.indexOf('/', slash + 1)
    ) {
      const parent = path.slice(0, slash)
      if (selected.has(parent))
        return `Cannot restore ${path}: ${parent} is also a selected file.`
    }
  }
  return undefined
}

export const restoreFiles = Effect.fn('runner.restoreFiles')(function* (
  sandbox: Sandbox,
  task: string,
  files: ReadonlyArray<TaskFile>,
) {
  const blobs = yield* Blobs
  const folder = yield* sandbox.prepareTaskFiles
  const total = files.reduce((sum, file) => sum + file.size, 0)
  if (total > folder.availableBytes)
    return yield* new RestoreError({
      message: `Need ${total} bytes, only ${folder.availableBytes} available.`,
    })
  for (const file of files) {
    yield* Effect.scoped(
      Effect.gen(function* () {
        const source = yield* blobs.read(task, file.digest)
        if (!source)
          return yield* new RestoreError({
            message: `${file.path}: missing object`,
          })
        const hash = createHash('sha256')
        const bytes = Stream.map(source, (part) => {
          hash.update(part)
          return part
        })
        yield* folder.writeTaskFile(file.path, bytes, file.size)
        if (hash.digest('hex') !== file.digest)
          return yield* new RestoreError({
            message: `${file.path}: digest mismatch`,
          })
      }).pipe(
        Effect.catchTag(
          'BlobError',
          (error) =>
            new RestoreError({
              message: `${file.path}: could not read object (${error.code ?? 'storage error'})`,
            }),
        ),
      ),
    )
  }
  return folder.path
})
