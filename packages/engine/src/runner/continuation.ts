import { createHash } from 'node:crypto'
import { Effect, Stream } from 'effect'
import type { RunSpec, TaskFile } from '../definition/run-spec.ts'
import { holdsZero } from '../definition/words.ts'
import { type Assignment, type Claim, claimRun } from '../runs/claim.ts'
import { Database } from '../store/database.ts'
import { readFileVersions } from '../store/thread.ts'
import { inProcess } from './api.ts'
import type { BlobStore } from './blobs.ts'
import { handoffConflict } from './restore.ts'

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

interface RecoveryPolicy {
  readonly contract: Continuation
  readonly producers: ReadonlySet<string>
  readonly authorized: boolean
  readonly versions: ReadonlyArray<string>
}

/** In-process runner form. Only an explicit ordinary entry bypasses recovery.
 * The lookup reads local policy synchronously, including at admission. */
export const recoveryClaims = Effect.fnUntraced(function* (
  blobs: BlobStore,
  lookup: (assignment: Assignment) => RecoveryPolicy | 'ordinary' | undefined,
) {
  const context =
    yield* Effect.context<Effect.Services<ReturnType<typeof claimRun>>>()
  const recover = Effect.fnUntraced(function* (assignment: Assignment) {
    const policy = lookup(assignment)
    if (policy === 'ordinary') return undefined
    if (!policy) return 'blocked' as const
    const { contract, producers } = policy
    if (!policy.authorized || contract.mode !== 'automatic')
      return 'blocked' as const
    const reads = [...producers]
    const required = [...contract.required]
    const submitted = new Map<string, string>()
    for (const name of required) {
      const cursor = contract.submitted.get(name)
      if (cursor === undefined) return 'blocked' as const
      submitted.set(name, cursor)
    }
    const checked = yield* checkContinuation(
      assignment.task,
      { mode: 'automatic', required, submitted },
      producers,
      blobs,
    ).pipe(
      Effect.catchTags({
        CursorError: () => Effect.succeed(undefined),
        UnstorableTextError: () => Effect.succeed(undefined),
      }),
    )
    if (checked?.outcome !== 'automatic') return 'blocked' as const
    const pinned = new Set(submitted.values())
    return {
      pinned,
      reads,
      permits(spec: RunSpec) {
        const current = lookup(assignment)
        if (
          current === 'ordinary' ||
          !current?.authorized ||
          current.contract.mode !== 'automatic'
        )
          return false
        const latest = current.contract
        if (
          latest.required.length !== required.length ||
          !required.every(
            (name, index) =>
              latest.required[index] === name &&
              latest.submitted.get(name) === submitted.get(name),
          ) ||
          !reads.every((stage) => current.producers.has(stage)) ||
          spec.kind !== 'agent' ||
          spec.delegation ||
          spec.timeLimitMs <= 0 ||
          !spec.harness.versions?.length ||
          !spec.harness.versions.every((v) => current.versions.includes(v)) ||
          handoffConflict(spec.files)
        )
          return false
        const available = new Set(
          spec.catalogue
            .filter((file) => file.available)
            .map((file) => file.cursor),
        )
        return [...pinned].every((cursor) => available.has(cursor))
      },
    }
  })
  return {
    ...(yield* inProcess),
    claim: (input: Claim) =>
      Effect.provideContext(claimRun(input, { recover }), context),
  }
})
