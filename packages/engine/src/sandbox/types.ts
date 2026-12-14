import {
  type Duration,
  type Effect,
  Schema,
  type Scope,
  type Sink,
  type Stream,
} from 'effect'

export class SandboxError extends Schema.TaggedError<SandboxError>()(
  'SandboxError',
  {
    reason: Schema.Literals(['not_created', 'not_supported', 'ended']),
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export class SandboxFileError extends Schema.TaggedError<SandboxFileError>()(
  'SandboxFileError',
  {
    reason: Schema.Literals([
      'not_found',
      'not_a_file',
      'already_exists',
      'short_read',
      'too_large',
      'outside',
    ]),
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export interface SandboxProvider {
  readonly name: string
  readonly recoveryCoverage: 'complete' | 'group_only'
  readonly capabilities: {
    readonly suspend: boolean
    readonly snapshot: boolean
    readonly sharedSnapshots: boolean
    readonly fork: boolean
    readonly persistent: boolean
    readonly boundary: boolean
    readonly egressHosts: boolean
    readonly egressProxy: boolean
  }
  readonly warmPeriod?: Duration.Duration
  create(spec: {
    readonly id: string
    readonly image?: string
  }): Effect.Effect<Sandbox, SandboxError, Scope.Scope>
}

export interface Sandbox {
  readonly workspace: string
  readonly home: string
  readonly config: string
  readonly temp: string
  spawn(
    command: ReadonlyArray<string>,
    options: {
      readonly env: Readonly<Record<string, string>>
      readonly cwd?: string
    },
  ): Effect.Effect<Process, SandboxError | SandboxFileError, Scope.Scope>
  writeFile(
    path: string,
    data: Uint8Array,
  ): Effect.Effect<void, SandboxFileError | SandboxError>
  readFile(
    path: string,
    maxBytes: number,
  ): Effect.Effect<Uint8Array, SandboxFileError | SandboxError>
  readTaskFile<E = never>(
    path: string,
    maxBytes: number,
    beforeRead?: (size: number) => Effect.Effect<void, E>,
  ): Stream.Stream<Uint8Array, SandboxFileError | SandboxError | E>
  /** A fresh workspace folder and a writer relative to it. */
  readonly prepareTaskFiles: Effect.Effect<
    {
      readonly path: string
      readonly availableBytes: number
      readonly writeTaskFile: Sandbox['writeTaskFile']
    },
    SandboxFileError | SandboxError
  >
  writeTaskFile<E, R>(
    path: string,
    source: Stream.Stream<Uint8Array, E, R>,
    expectedBytes: number,
  ): Effect.Effect<void, E | SandboxFileError | SandboxError, R>
  exists(path: string): Effect.Effect<boolean, SandboxFileError | SandboxError>
  readonly ended: Effect.Effect<{
    readonly reason: 'destroyed' | 'out_of_memory' | 'out_of_disk' | 'killed'
    readonly detail?: string
  }>
}

export type ProcessEnd =
  | { readonly kind: 'exited'; readonly code: number }
  | { readonly kind: 'signaled'; readonly signal: string }
  | { readonly kind: 'not_started'; readonly detail: string }

export interface Process {
  /** The end of the stream feeding this sink ends the input. */
  readonly stdin: Sink.Sink<void, Uint8Array, never, SandboxError>
  readonly stdout: Stream.Stream<Uint8Array, SandboxError>
  readonly stderr: Stream.Stream<Uint8Array, SandboxError>
  readonly end: Effect.Effect<ProcessEnd, SandboxError | SandboxFileError>
}
