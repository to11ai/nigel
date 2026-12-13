import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  type Schema,
  Scope,
  Sink,
  Stream,
} from 'effect'
import { defaults } from '../store/defaults.ts'
import { checkTransfer, transfer } from './task-files.ts'
import {
  type ProcessEnd,
  type Sandbox,
  SandboxError,
  SandboxFileError,
  type SandboxProvider,
} from './types.ts'

export interface Command {
  readonly command: ReadonlyArray<string>
  readonly env: Readonly<Record<string, string>>
  readonly cwd: string
}

type Output = string | ReadonlyArray<string | Uint8Array>

export type CommandAnswer = {
  readonly end?: ProcessEnd
  readonly output?: readonly (readonly [path: string, text: string])[]
  readonly stdout?: Output
  readonly stderr?: Output
  readonly takes?: Duration.Input
} & (
  | {
      readonly result?: Schema.Json
      readonly link?: never
      readonly file?: never
    }
  | { readonly link: string; readonly result?: never; readonly file?: never }
  | {
      readonly file: Uint8Array | 'missing' | 'directory'
      readonly result?: never
      readonly link?: never
    }
)

const encoder = new TextEncoder()

// A file and a directory cannot occupy the same path. Leave the first
// write in place so collection reports the conflicting declaration.
export function writeOutput(
  sandbox: Pick<Sandbox, 'writeFile'>,
  path: string,
  text: string,
) {
  return sandbox
    .writeFile(path, encoder.encode(text))
    .pipe(
      Effect.catchTag('SandboxFileError', (error) =>
        error.reason === 'not_a_file' ? Effect.void : Effect.fail(error),
      ),
    )
}

function output(reads: Output = []) {
  const pieces = typeof reads === 'string' ? [reads] : reads
  return Stream.fromIterable(
    pieces.map((piece) =>
      typeof piece === 'string' ? encoder.encode(piece) : piece,
    ),
    { chunkSize: 1 },
  )
}

export interface RecordedSandbox {
  readonly id: string
  readonly image?: string
  readonly commands: ReadonlyArray<
    Command & { readonly input: ReadonlyArray<Uint8Array> }
  >
  readonly files: ReadonlyMap<string, Uint8Array>
  readonly links: ReadonlyMap<string, string>
  readonly ended: boolean
}

interface FakeOptions {
  readonly name: string
  readonly cleanup?: Effect.Effect<void>
  readonly warmPeriod?: Duration.Input
  readonly answer?: (command: Command) => CommandAnswer
}

function fileError(reason: SandboxFileError['reason'], path: string) {
  const detail = {
    outside: 'Path outside the sandbox',
    not_found: 'File not found',
    already_exists: 'Handoff destination already exists',
    short_read: 'File ended early',
    not_a_file: 'Not a regular file or a parent is not a folder',
    too_large: 'File exceeds the byte limit',
  }
  return new SandboxFileError({
    reason,
    message: `${detail[reason]}: ${path}`,
    cause: undefined,
  })
}

interface FakeFile {
  size: number
  chunks: Uint8Array[]
}

function contents(file: FakeFile) {
  const data = new Uint8Array(file.size)
  let offset = 0
  for (const chunk of file.chunks) {
    data.set(chunk, offset)
    offset += chunk.length
  }
  return data
}

// Inspecting the record should join only the chunks of the files requested.
function recordedFiles(
  storage: Map<string, FakeFile>,
): RecordedSandbox['files'] {
  function* entries(): MapIterator<[string, Uint8Array]> {
    for (const [name, file] of storage) yield [name, contents(file)]
  }
  return {
    get size() {
      return storage.size
    },
    has: (name) => storage.has(name),
    get(name) {
      const file = storage.get(name)
      return file && contents(file)
    },
    keys: () => storage.keys(),
    *values(): MapIterator<Uint8Array> {
      for (const file of storage.values()) yield contents(file)
    },
    entries,
    [Symbol.iterator]: entries,
    forEach(callback, thisArg) {
      for (const [name, data] of this) callback.call(thisArg, data, name, this)
    },
  }
}

function fakeFiles(
  entry: {
    id: string
    ended: boolean
    links: Map<string, string>
  },
  files: Map<string, FakeFile>,
) {
  const { links } = entry
  const root = `/fake/${entry.id}`
  const paths = {
    workspace: `${root}/workspace`,
    home: `${root}/home`,
    config: `${root}/config`,
    temp: `${root}/temp`,
  }
  const roots = Object.values(paths)
  const folders = new Set(roots)

  const active = Effect.gen(function* () {
    if (entry.ended) {
      return yield* new SandboxError({
        reason: 'ended',
        message: `Sandbox ${entry.id} has ended.`,
        cause: undefined,
      })
    }
  })

  // Why walk before simplifying: a link followed by `..` still names a link.
  const locate = Effect.fnUntraced(function* (path: string) {
    yield* active
    const absolute = path.startsWith('/') ? path : `${paths.workspace}/${path}`
    const base = roots.find(
      (dir) => absolute === dir || absolute.startsWith(`${dir}/`),
    )
    if (!base || path.includes('\0')) return yield* fileError('outside', path)
    const parents: string[] = []
    let name = base
    let missing = false
    for (const part of absolute.slice(base.length).split('/')) {
      if (part === '') continue
      if (!missing && (files.has(name) || links.has(name))) {
        return yield* fileError('not_a_file', path)
      }
      if (part === '.') continue
      if (part === '..') {
        const parent = parents.pop()
        if (!parent) return yield* fileError('outside', path)
        // Keep checking the boundary even after a missing step.
        if (!folders.has(name)) missing = true
        name = parent
      } else {
        parents.push(name)
        name += `/${part}`
      }
    }
    return missing ? undefined : { name, parents }
  })

  const exists = Effect.fnUntraced(function* (path: string) {
    const location = yield* locate(path)
    if (!location) return false
    const { name } = location
    if (folders.has(name)) return true
    return !path.endsWith('/') && (files.has(name) || links.has(name))
  })

  const regular = Effect.fnUntraced(function* (path: string) {
    const location = yield* locate(path)
    if (/(?:^|\/)\.{0,2}$/.test(path))
      return yield* fileError('not_a_file', path)
    if (!location) return yield* fileError('not_found', path)
    if (folders.has(location.name) || links.has(location.name)) {
      return yield* fileError('not_a_file', path)
    }
    return location
  })
  const openFile = Effect.fnUntraced(function* (
    path: string,
    maxBytes: number,
  ) {
    const { name } = yield* regular(path)
    const data = files.get(name)
    if (!data) return yield* fileError('not_found', path)
    if (data.size > maxBytes) return yield* fileError('too_large', path)
    return data
  })
  const readFile: Sandbox['readFile'] = (path, maxBytes) =>
    Effect.map(openFile(path, maxBytes), contents)
  const destination = Effect.fnUntraced(function* (path: string) {
    const { name, parents } = yield* regular(path)
    for (const folder of parents) folders.add(folder)
    return name
  })
  const writeFile = Effect.fnUntraced(function* (
    path: string,
    data: Uint8Array,
  ) {
    const name = yield* destination(path)
    files.set(name, { size: data.length, chunks: [new Uint8Array(data)] })
  })
  const readTaskFile: Sandbox['readTaskFile'] = (path, maxBytes, beforeRead) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* checkTransfer(path, maxBytes)
        const file = yield* openFile(path, maxBytes)
        if (beforeRead) yield* beforeRead(file.size)
        function* parts() {
          for (const data of file.chunks) {
            for (let i = 0; i < data.length; i += defaults.fileChunkBytes)
              yield data.slice(i, i + defaults.fileChunkBytes)
          }
        }
        return Stream.fromIterable(parts(), { chunkSize: 1 }).pipe(
          Stream.tap(() => active),
          Stream.concat(Stream.fromEffectDrain(active)),
        )
      }),
    )
  const writer =
    (folder: string): Sandbox['writeTaskFile'] =>
    (relative, source, expectedBytes) =>
      Effect.gen(function* () {
        yield* checkTransfer(relative, expectedBytes)
        const path = folder + relative
        yield* regular(path)
        const chunks: Uint8Array[] = []
        let current = new Uint8Array(0)
        yield* transfer(path, source, expectedBytes, (part, offset) =>
          Effect.gen(function* () {
            yield* active
            const size = defaults.fileChunkBytes
            let start = 0
            while (start < part.length) {
              const index = (offset + start) % size
              if (!index) {
                current = new Uint8Array(
                  Math.min(size, expectedBytes - offset - start),
                )
                chunks.push(current)
              }
              const end = Math.min(start + size - index, part.length)
              current.set(part.subarray(start, end), index)
              start = end
            }
          }),
        )
        const name = yield* destination(path)
        if (folder && files.has(name))
          return yield* fileError('already_exists', relative)
        files.set(name, { size: expectedBytes, chunks })
      })
  const writeResult = Effect.fnUntraced(function* (
    path: string,
    answer: CommandAnswer,
  ) {
    if (answer.link !== undefined) {
      const name = yield* destination(path)
      files.delete(name)
      links.set(name, answer.link)
    } else if (answer.result !== undefined) {
      yield* writeFile(path, encoder.encode(JSON.stringify(answer.result)))
    } else if (answer.file instanceof Uint8Array) {
      yield* writeFile(path, answer.file)
    } else if (answer.file !== undefined) {
      const name = yield* destination(path)
      files.delete(name)
      if (answer.file === 'directory') folders.add(name)
    }
  })
  const directory = Effect.fnUntraced(function* (path: string) {
    const location = yield* locate(path)
    if (!location) return yield* fileError('not_found', path)
    const { name } = location
    if (!folders.has(name)) {
      return yield* fileError(
        files.has(name) || links.has(name) ? 'not_a_file' : 'not_found',
        path,
      )
    }
    return name
  })
  return {
    publicFiles: {
      ...paths,
      exists,
      readFile,
      writeFile,
      readTaskFile,
      writeTaskFile: writer(''),
      prepareTaskFiles: Effect.gen(function* () {
        yield* active
        let index = 0
        let path: string
        do path = `${paths.workspace}/.nigel-files-${index++}`
        while (yield* exists(path))
        folders.add(path)
        return {
          path,
          availableBytes: Infinity,
          writeTaskFile: writer(`${path}/`),
        }
      }),
    },
    directory,
    writeResult,
  }
}

export const fakeSandboxProvider = Effect.fnUntraced(function* (
  options: FakeOptions,
): Effect.fn.Return<
  SandboxProvider & { readonly record: ReadonlyArray<RecordedSandbox> }
> {
  const clock = yield* Clock.Clock
  const record: RecordedSandbox[] = []
  const active = new Set<string>()

  const create: SandboxProvider['create'] = Effect.fnUntraced(function* ({
    id,
    image,
  }) {
    const ended = yield* Deferred.make<void>()
    const storage = new Map<string, FakeFile>()
    const links = new Map<string, string>()
    const commands: Array<RecordedSandbox['commands'][number]> = []
    const entry = {
      id,
      image,
      links,
      commands,
      ended: false,
      files: recordedFiles(storage),
    }
    yield* Effect.acquireRelease(
      Effect.gen(function* () {
        if (!/^[a-zA-Z0-9_-]+$/.test(id) || active.has(id)) {
          return yield* new SandboxError({
            reason: 'not_created',
            message: `Sandbox id ${id} is invalid or already in use.`,
            cause: undefined,
          })
        }
        active.add(id)
        record.push(entry)
      }),
      () =>
        Effect.gen(function* () {
          entry.ended = true
          active.delete(id)
          yield* Deferred.succeed(ended, undefined)
        }),
    )

    // Why a child scope: a stalled provider must leave commands for the service to end.
    const scope = yield* Effect.scope
    const commandsScope = options.cleanup ? yield* Scope.fork(scope) : scope
    if (options.cleanup) yield* Scope.addFinalizer(scope, options.cleanup)
    const { publicFiles, directory, writeResult } = fakeFiles(entry, storage)
    const spawn: Sandbox['spawn'] = Effect.fnUntraced(function* (
      command,
      { env, cwd },
    ) {
      const folder = yield* directory(cwd ?? publicFiles.workspace)
      const request = { command: [...command], env: { ...env }, cwd: folder }
      const input: Uint8Array[] = []
      commands.push({ ...request, input })
      const answer = options.answer?.(request) ?? {}
      let closed = answer.end?.kind === 'not_started'
      const run = Effect.gen(function* () {
        if (answer.takes !== undefined) {
          yield* Effect.sleep(answer.takes).pipe(
            Effect.provideService(Clock.Clock, clock),
          )
          closed = true
        }
        if (answer.end?.kind !== 'not_started') {
          for (const [name, text] of answer.output ?? [])
            yield* writeOutput(publicFiles, name, text)
          const path = request.env.NIGEL_RESULT_FILE
          if (path !== undefined)
            yield* writeResult(
              path.startsWith('/') ? path : `${folder}/${path}`,
              answer,
            )
        }
        return answer.end ?? { kind: 'exited' as const, code: 0 }
      })
      // The sandbox owns every command, even one started in a separate scope.
      const fiber = yield* Effect.acquireRelease(
        Effect.forkIn(run, commandsScope, { startImmediately: true }),
        (running) => {
          closed = true
          return Fiber.interrupt(running)
        },
      )
      const end = Effect.gen(function* () {
        const exit = yield* Fiber.await(fiber)
        // Why wait for observation: an untimed command finishes inside spawn.
        closed = true
        if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
          return { kind: 'signaled' as const, signal: 'SIGKILL' }
        }
        return yield* exit
      })
      const write = Effect.fnUntraced(function* (chunk: Uint8Array) {
        // Why check the scope: command interruption precedes the sandbox release.
        if (closed || scope.state._tag === 'Closed') {
          return yield* new SandboxError({
            reason: 'ended',
            message: 'The input of the command has ended.',
            cause: undefined,
          })
        }
        input.push(new Uint8Array(chunk))
      })
      const stdin = Sink.forEach(write).pipe(
        Sink.ensuring(
          Effect.sync(() => {
            closed = true
          }),
        ),
      )
      return {
        stdin,
        stdout: output(answer.stdout),
        stderr: output(answer.stderr),
        end,
      }
    })
    const sandbox: Sandbox = {
      ...publicFiles,
      ended: Effect.as(Deferred.await(ended), { reason: 'destroyed' as const }),
      spawn,
    }
    return sandbox
  })

  return {
    name: options.name,
    recoveryCoverage: 'complete' as const,
    capabilities: {
      suspend: false,
      snapshot: false,
      sharedSnapshots: false,
      fork: false,
      persistent: false,
      boundary: false,
      egressHosts: false,
      egressProxy: false,
    },
    warmPeriod:
      options.warmPeriod === undefined
        ? undefined
        : Duration.fromInputUnsafe(options.warmPeriod),
    record,
    create,
  }
})
