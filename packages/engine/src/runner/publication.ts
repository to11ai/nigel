import { Context, Effect, Result, Schema, Stream } from 'effect'
import { pathFault } from '../definition/file-path.ts'
import type { fileActions } from '../engine/background.ts'
import { artifactArguments } from '../engine/tools.ts'
import type { ToolCall } from '../runs/tool-call.ts'
import type { Sandbox } from '../sandbox/types.ts'
import { Database } from '../store/database.ts'
import { defaults } from '../store/defaults.ts'
import { newId } from '../store/ids.ts'
import { TransactionClock } from '../store/transaction-clock.ts'
import { RunnerApi } from './api.ts'
import { type BlobStore, Blobs } from './blobs.ts'
import { type Masker, maskerOf } from './step.ts'

export function scanFile({ pattern, longest }: Masker) {
  let tail = ''
  return (chunk: Uint8Array) => {
    if (!pattern) return false
    const text =
      tail +
      Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString(
        'latin1',
      )
    pattern.lastIndex = 0
    if (pattern.test(text)) return true
    tail = text.slice(Math.max(0, text.length - longest + 1))
    return false
  }
}

const readArguments = Schema.decodeUnknownResult(artifactArguments, {
  onExcessProperty: 'error',
})

export const FileActions = Context.Service<Effect.Success<typeof fileActions>>(
  '@nigel/engine/runner/FileActions',
)

// Keep the publication permit until creation commits or refuses the task.
export const beginUpload = Effect.fnUntraced(function* (
  blobs: BlobStore,
  actions: Effect.Success<typeof fileActions>,
) {
  const clock = yield* TransactionClock
  const db = yield* Database
  const uploadId = yield* db.transaction((tx) =>
    Effect.flatMap(clock.time(tx), (time) => newId('tsk', time)),
  )
  yield* Effect.addFinalizer(() => blobs.pruneEmpty(uploadId))
  const promoted = yield* actions.publish(uploadId, blobs.delete)
  return { uploadId, promoted }
})

export const publication = Effect.fnUntraced(function* (
  task: string,
  sandbox: Sandbox,
  values: Iterable<string>,
) {
  const blobs = yield* Blobs
  const api = yield* RunnerApi
  const actions = yield* FileActions
  const masker = maskerOf(values, true)
  const { fileBytes } = defaults.tools
  const publish = Effect.gen(function* () {
    const promoted = yield* actions.publish(task, blobs.delete)
    return Effect.fnUntraced(function* (path: string) {
      let size = 0
      const secret = scanFile(masker)
      const bytes = sandbox
        .readTaskFile(path, fileBytes, blobs.checkSpace)
        .pipe(
          Stream.tap((chunk) => {
            size += chunk.byteLength
            if (size > fileBytes) return Effect.fail('too_large' as const)
            if (secret(chunk)) return Effect.fail('secret' as const)
            return Effect.void
          }),
        )
      const digest = yield* blobs.put(task, bytes, promoted).pipe(
        Effect.mapError((error) => {
          if (typeof error === 'string') return error
          if (error._tag === 'BlobError') return 'storage' as const
          if (error._tag === 'SandboxError') return 'sandbox' as const
          if (error.reason === 'too_large') return 'too_large' as const
          if (error.reason === 'outside' || error.reason === 'not_a_file')
            return 'not_regular' as const
          return 'missing' as const
        }),
      )
      return { digest, size }
    })
  })
  const callTool = Effect.fnUntraced(function* (input: ToolCall) {
    if (input.tool !== 'add_artifact') return yield* api.callTool(input)
    // Let the engine report malformed arguments before a file error can hide them.
    const args = readArguments(input.arguments)
    if (Result.isFailure(args)) return yield* api.callTool(input)
    const { path, url } = args.success
    if (path === undefined || url !== undefined || pathFault(path))
      return yield* api.callTool(input)
    const store = yield* publish
    const file = yield* Effect.result(store(path))
    if (Result.isFailure(file))
      return {
        ok: false,
        fault: file.failure === 'too_large' ? 'limit' : 'arguments',
        message:
          file.failure === 'too_large'
            ? `One file holds at most ${fileBytes / 1024 ** 2} MB.`
            : `Could not attach the workspace file: ${file.failure}.`,
      } as const
    return yield* api.callTool({ ...input, file: file.success })
  }, Effect.scoped)
  const declared = Effect.fnUntraced(function* (paths: ReadonlyArray<string>) {
    const store = yield* publish
    const files = []
    const notices = new Set<string>()
    for (const path of paths) {
      const file = yield* Effect.result(store(path))
      if (Result.isSuccess(file)) files.push({ path, ...file.success })
      else if (file.failure === 'storage')
        notices.add('Storage failed while publishing declared files.')
      else if (file.failure === 'sandbox')
        notices.add('Sandbox failed while publishing declared files.')
      else files.push({ path, fault: file.failure })
    }
    return { files, notices }
  })
  return { callTool, declared }
})
