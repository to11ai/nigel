import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Context, Effect, Schema, Stream } from 'effect'
import { isId } from '../store/ids.ts'
import type { TranscriptAttempt } from '../store/transcripts.ts'

export class TranscriptError extends Schema.TaggedError<TranscriptError>()(
  'TranscriptError',
  {
    cause: Schema.Defect(),
  },
) {}

export class Transcripts extends Context.Service<
  Transcripts,
  {
    put(
      attempt: TranscriptAttempt,
      bytes: Stream.Stream<Uint8Array>,
    ): Effect.Effect<void, TranscriptError>
    delete(attempt: TranscriptAttempt): Effect.Effect<void, TranscriptError>
    list(): Effect.Effect<TranscriptAttempt[], TranscriptError>
  }
>()('@nigel/engine/runner/Transcripts') {}

function name({ run, attempt }: TranscriptAttempt) {
  if (!isId('run', run) || !Number.isSafeInteger(attempt) || attempt < 1)
    throw new TypeError('invalid transcript address')
  return `${run}.${attempt}.gz`
}

const io = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new TranscriptError({ cause }),
  })

export function localTranscripts(root: string) {
  const folder = io(() => mkdir(root, { recursive: true, mode: 0o700 }))
  return Transcripts.of({
    put: (attempt, bytes) =>
      Effect.uninterruptible(
        Effect.andThen(
          folder,
          io(() =>
            writeFile(
              join(root, name(attempt)),
              Stream.toAsyncIterable(bytes),
              { mode: 0o600, flag: 'wx' },
            ),
          ),
        ),
      ),
    delete: (attempt) =>
      Effect.uninterruptible(
        io(() => rm(join(root, name(attempt)), { force: true })),
      ),
    list: () =>
      Effect.andThen(
        folder,
        io(async () => {
          const entries = await readdir(root, { withFileTypes: true })
          return entries.flatMap((entry) => {
            const [, run, n] =
              /^([^.]+)\.([1-9]\d*)\.gz$/u.exec(entry.name) ?? []
            const attempt = Number(n)
            return entry.isFile() &&
              run &&
              isId('run', run) &&
              Number.isSafeInteger(attempt)
              ? [{ run, attempt }]
              : []
          })
        }),
      ),
  })
}

export function memoryTranscripts() {
  const objects = new Map<
    string,
    { attempt: TranscriptAttempt; bytes: Buffer }
  >()
  return {
    ...Transcripts.of({
      put: ({ run, attempt }, bytes) =>
        Effect.map(Stream.runCollect(bytes), (chunks) => {
          objects.set(name({ run, attempt }), {
            attempt: { run, attempt },
            bytes: Buffer.concat(chunks),
          })
        }),
      delete: (attempt) =>
        Effect.sync(() => {
          objects.delete(name(attempt))
        }),
      list: () =>
        Effect.sync(() =>
          Array.from(objects.values(), (entry) => entry.attempt),
        ),
    }),
    read: (attempt: TranscriptAttempt) => objects.get(name(attempt))?.bytes,
  }
}
