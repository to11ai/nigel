import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Effect, Schema } from 'effect'
import { isId } from '../store/ids.ts'

export class BlobError extends Schema.TaggedError<BlobError>()('BlobError', {
  message: Schema.String,
  code: Schema.optional(Schema.String),
  cause: Schema.Defect(),
}) {}

export interface BlobStore {
  readonly put: (
    task: string,
    bytes: Uint8Array,
  ) => Effect.Effect<string, BlobError>
  readonly read: (
    task: string,
    digest: string,
  ) => Effect.Effect<Uint8Array | undefined, BlobError>
  readonly delete: (
    task: string,
    digest: string,
  ) => Effect.Effect<void, BlobError>
}

const io = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new BlobError({
        message: String(cause),
        cause,
        code: (cause as NodeJS.ErrnoException).code,
      }),
  })

/** The root is a private directory of the control plane, outside the sandbox. */
export function localBlobs(root: string): BlobStore {
  const path = (task: string, digest: string) => {
    if (!isId('tsk', task) || !/^[a-f0-9]{64}$/u.test(digest)) {
      throw new TypeError('invalid file address')
    }
    return join(root, task, digest)
  }
  return {
    // The rename must settle before an interrupt releases the permit.
    put: (task, bytes) =>
      Effect.uninterruptible(
        io(async () => {
          const data = new Uint8Array(bytes)
          const digest = createHash('sha256').update(data).digest('hex')
          const target = path(task, digest)
          await mkdir(join(root, task), { recursive: true, mode: 0o700 })
          // A reader of the digest must never see a partial write.
          const temp = `${target}.${randomUUID()}`
          try {
            await writeFile(temp, data, { flag: 'wx', mode: 0o600 })
            await rename(temp, target)
          } finally {
            await rm(temp, { force: true })
          }
          return digest
        }),
      ),
    read: (task, digest) =>
      io(() => readFile(path(task, digest))).pipe(
        Effect.catch((error) =>
          error.code === 'ENOENT' ? Effect.undefined : Effect.fail(error),
        ),
      ),
    // A pending unlink must finish before a later publication can start.
    delete: (task, digest) =>
      Effect.uninterruptible(io(() => rm(path(task, digest), { force: true }))),
  }
}
