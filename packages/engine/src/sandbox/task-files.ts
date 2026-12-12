import { Effect, Stream } from 'effect'
import { pathFault } from '../definition/file-path.ts'
import { SandboxFileError } from './types.ts'

export const checkTransfer = Effect.fnUntraced(function* (
  path: string,
  bytes: number,
) {
  const problem = pathFault(path)
  if (problem)
    return yield* new SandboxFileError({
      reason: 'outside',
      message: problem.message,
      cause: undefined,
    })
  if (!Number.isSafeInteger(bytes) || bytes < 0)
    return yield* new SandboxFileError({
      reason: 'too_large',
      message: `${path}: invalid byte count`,
      cause: undefined,
    })
})

export function transfer<E, R, F>(
  path: string,
  source: Stream.Stream<Uint8Array, E, R>,
  expected: number,
  write: (part: Uint8Array, offset: number) => Effect.Effect<void, F>,
) {
  return Effect.gen(function* () {
    let offset = 0
    yield* Stream.runForEach(
      source,
      (part): Effect.Effect<void, F | SandboxFileError> => {
        const start = offset
        offset += part.length
        if (offset > expected)
          return Effect.fail(
            new SandboxFileError({
              reason: 'too_large',
              message: `${path}: expected at most ${expected} bytes`,
              cause: undefined,
            }),
          )
        return write(part, start)
      },
    )
    if (offset < expected)
      return yield* new SandboxFileError({
        reason: 'short_read',
        message: `${path}: received ${offset} of ${expected} bytes`,
        cause: undefined,
      })
  })
}
