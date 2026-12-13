import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { join } from 'node:path'
import { Cause, Context, Effect, Schema, type Scope, Stream } from 'effect'
import { isId } from '../store/ids.ts'

export class BlobError extends Schema.TaggedError<BlobError>()('BlobError', {
  message: Schema.String,
  code: Schema.optional(Schema.String),
  cause: Schema.Defect(),
}) {}

export const Blobs = Context.Service<BlobStore>('@nigel/engine/runner/Blobs')

export interface BlobStore {
  readonly checkSpace: (size: number) => Effect.Effect<void, BlobError>
  readonly put: <E, R>(
    task: string,
    bytes: Stream.Stream<Uint8Array, E, R>,
    promoted?: (digest: string) => void,
  ) => Effect.Effect<string, BlobError | E, R>
  readonly read: (
    task: string,
    digest: string,
  ) => Effect.Effect<
    Stream.Stream<Uint8Array, BlobError> | undefined,
    BlobError,
    Scope.Scope
  >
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
  const directory = (task: string) => {
    if (!isId('tsk', task)) throw new TypeError('invalid task')
    return join(root, task)
  }
  const path = (task: string, digest: string) => {
    if (!/^[a-f0-9]{64}$/u.test(digest)) {
      throw new TypeError('invalid file address')
    }
    return join(directory(task), digest)
  }
  return {
    checkSpace: (size) =>
      io(async () => {
        const { bavail, bsize } = await fs.statfs(root)
        if (bavail * bsize < size)
          throw Object.assign(new Error('Insufficient storage'), {
            code: 'ENOSPC',
          })
      }),
    put: (task, bytes, promoted) =>
      Effect.gen(function* () {
        const dir = yield* io(async () => {
          const dir = directory(task)
          await fs.mkdir(dir, { recursive: true, mode: 0o700 })
          return dir
        })
        const temp = join(dir, randomUUID())
        const file = yield* Effect.acquireRelease(
          io(() => fs.open(temp, 'wx', 0o600)),
          (file) =>
            Effect.promise(() =>
              file.close().finally(() => fs.rm(temp, { force: true })),
            ),
        )
        const hash = createHash('sha256')
        yield* Stream.runForEach(bytes, (chunk) =>
          io(async () => {
            hash.update(chunk)
            await file.writeFile(chunk)
          }),
        )
        yield* io(() => file.sync())
        const digest = hash.digest('hex')
        // Only a complete file can own the digest. Let a racing writer win
        // and wait for the link to settle before releasing the task permit.
        yield* io(() => fs.link(temp, join(dir, digest))).pipe(
          Effect.tap(() => Effect.sync(() => promoted?.(digest))),
          Effect.catchIf(
            (error) => error.code === 'EEXIST',
            () => Effect.void,
          ),
          Effect.uninterruptible,
        )
        return digest
      }).pipe(Effect.scoped),
    read: (task, digest) =>
      Effect.acquireRelease(
        io(() => fs.open(path(task, digest), 'r')),
        (file) => Effect.promise(() => file.close()),
      ).pipe(
        Effect.map((file) =>
          Stream.fromEffectRepeat(
            Effect.gen(function* () {
              const buffer = new Uint8Array(256 * 1024)
              const { bytesRead } = yield* io(() => file.read(buffer))
              if (bytesRead === 0) return yield* Cause.done()
              return buffer.subarray(0, bytesRead)
            }),
          ),
        ),
        Effect.catchIf(
          (error) => error.code === 'ENOENT',
          () => Effect.undefined,
        ),
      ),
    // A pending unlink must finish before a later publication can start.
    delete: (task, digest) =>
      Effect.uninterruptible(
        io(() => fs.rm(path(task, digest), { force: true })),
      ),
  }
}
