import {
  Clock,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Schema,
  Scope,
} from 'effect'
import type {
  HarnessAdapter,
  HarnessStartError,
  Session,
  SessionSpec,
} from '../harness/types.ts'
import type { Dispatch } from '../runs/admission.ts'
import type { Claim } from '../runs/claim.ts'
import type { AttemptRefusedError } from '../runs/errors.ts'
import {
  type Sandbox,
  SandboxError,
  type SandboxProvider,
} from '../sandbox/types.ts'
import { defaults } from '../store/defaults.ts'
import { recordDuration } from './timings.ts'

const fields = {
  plugin: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}
export class DuplicatePlugin extends Schema.TaggedError<DuplicatePlugin>()(
  'DuplicatePlugin',
  fields,
) {}
export class MissingPlugin extends Schema.TaggedError<MissingPlugin>()(
  'MissingPlugin',
  fields,
) {}

const byName = Effect.fnUntraced(function* <
  P extends { readonly name: string },
>(list: ReadonlyArray<P>) {
  const plugins = new Map<string, P>()
  for (const plugin of list) {
    if (plugins.has(plugin.name))
      return yield* new DuplicatePlugin({
        plugin: plugin.name,
        message: `Duplicate plug-in: ${plugin.name}`,
        cause: undefined,
      })
    plugins.set(plugin.name, plugin)
  }
  return (name: string) => {
    const plugin = plugins.get(name)
    return plugin
      ? Effect.succeed(plugin)
      : Effect.fail(
          new MissingPlugin({
            plugin: name,
            message: `Unknown plug-in: ${name}`,
            cause: undefined,
          }),
        )
  }
})

type Adapter = Omit<HarnessAdapter, 'start'> & {
  start(
    dispatch: Dispatch,
    spec: SessionSpec,
    onAbandoned?: Effect.Effect<void>,
  ): Effect.Effect<
    Managed<Session>,
    HarnessStartError | AttemptRefusedError,
    Scope.Scope
  >
}

export class HarnessAdapters extends Context.Service<
  HarnessAdapters,
  {
    readonly harnesses: Claim['harnesses']
    readonly subAgents: ReadonlyArray<string>
    get(name: string): Effect.Effect<Adapter, MissingPlugin>
  }
>()('@nigel/engine/runner/HarnessAdapters') {
  static readonly fromList = Effect.fnUntraced(function* (
    list: ReadonlyArray<HarnessAdapter>,
  ) {
    return HarnessAdapters.of({
      subAgents: list
        .filter((adapter) => adapter.capabilities.subAgents)
        .map(({ name }) => name),
      harnesses: Object.fromEntries(
        list.flatMap(({ name, versions }) =>
          versions?.length ? [[name, versions]] : [],
        ),
      ),
      get: yield* byName(
        list.map(
          (adapter): Adapter => ({
            ...adapter,
            ...(adapter.inspect && { inspect: adapter.inspect.bind(adapter) }),
            start: (dispatch, spec, onAbandoned) =>
              managed(
                'session_cleanup',
                (track) =>
                  dispatch('session', () =>
                    adapter.start({
                      ...spec,
                      sandbox: track(spec.sandbox),
                    }),
                  ),
                onAbandoned,
              ),
          }),
        ),
      ),
    })
  })
  static readonly layer = (list: ReadonlyArray<HarnessAdapter>) =>
    Layer.effect(HarnessAdapters, HarnessAdapters.fromList(list))
}

type Managed<A> = A & { readonly cleanedUp: Effect.Effect<boolean> }

const closeWithinLimit = Effect.fnUntraced(function* (
  scope: Scope.Closeable,
  exit: Exit.Exit<unknown, unknown>,
) {
  // Why detach: a scope close cannot be interrupted. Limit only the wait for it.
  const closing = yield* Effect.forkDetach(Scope.close(scope, exit))
  return yield* Effect.timeoutOption(
    Effect.interruptible(Fiber.await(closing)),
    defaults.plugins.cleanupMs,
  )
})

function trackProcesses(
  sandbox: Sandbox,
  processes: Scope.Scope,
  plugin: Scope.Scope,
  owner: Scope.Scope,
  done: Deferred.Deferred<boolean>,
): Sandbox {
  return {
    ...sandbox,
    spawn: Effect.fnUntraced(function* (command, options) {
      const child = yield* Scope.make()
      // Why share the wait: a second Scope.close returns before the first finishes.
      const first = yield* Deferred.make<Exit.Exit<unknown, unknown>>()
      const stop = yield* Effect.cached(
        Effect.gen(function* () {
          const result = yield* closeWithinLimit(
            child,
            yield* Deferred.await(first),
          )
          if (Option.isSome(result)) yield* result.value
          else yield* Deferred.succeed(done, false)
        }),
      )
      const close = (exit: Exit.Exit<unknown, unknown>) =>
        Effect.andThen(Deferred.succeed(first, exit), stop)
      yield* Scope.addFinalizerExit(processes, close)
      // Only an independent spawn scope can end a process before plug-in cleanup.
      const caller = yield* Effect.scope
      if (caller !== plugin && caller !== owner)
        yield* Scope.addFinalizerExit(caller, close)
      if (child.state._tag === 'Closed')
        return yield* new SandboxError({
          reason: 'ended',
          message: 'Process owner has ended.',
          cause: undefined,
        })
      // Why own the spawn itself: it can still be registering a stop when the
      // scope closes. Its late finalizers run in the spawning fiber.
      const spawning = yield* Effect.forkIn(
        Scope.provide(child)(sandbox.spawn(command, options)),
        child,
      )
      // The provider may need a process finalizer to return from spawn.
      // Close the scope that owns both, with the same bounded wait as cleanup.
      return yield* Fiber.join(spawning).pipe(
        Effect.onInterrupt(() => close(Exit.interrupt())),
      )
    }),
  }
}

const managed = Effect.fnUntraced(function* <A, E>(
  operation: 'session_cleanup' | 'sandbox_cleanup',
  open: (
    track: (sandbox: Sandbox) => Sandbox,
  ) => Effect.Effect<A, E, Scope.Scope>,
  onAbandoned?: Effect.Effect<void>,
) {
  const owner = yield* Effect.scope
  const plugin = yield* Scope.make()
  const processes = yield* Scope.make('parallel')
  const done = yield* Deferred.make<boolean>()
  yield* Effect.addFinalizer((exit) =>
    Effect.gen(function* () {
      const start = yield* Clock.monotonicTimeNanos
      const cleanup = yield* closeWithinLimit(plugin, exit)
      const stopped = yield* closeWithinLimit(processes, exit)
      const elapsed = (yield* Clock.monotonicTimeNanos) - start
      const withinLimit = Option.isSome(cleanup) && Option.isSome(stopped)
      yield* Deferred.succeed(done, withinLimit)
      // A failed or interrupted open leaves no handle to read cleanedUp from.
      const complete = yield* Deferred.await(done)
      if (onAbandoned && !complete) yield* onAbandoned
      yield* recordDuration(
        operation,
        !withinLimit
          ? 'timeout'
          : Exit.isFailure(cleanup.value) || Exit.isFailure(stopped.value)
            ? 'incomplete'
            : 'success',
        elapsed,
      )
      if (Option.isSome(cleanup)) yield* cleanup.value
      if (Option.isSome(stopped)) yield* stopped.value
    }),
  )
  const resource = yield* Scope.provide(plugin)(
    open((sandbox) => trackProcesses(sandbox, processes, plugin, owner, done)),
  )
  return { ...resource, cleanedUp: Deferred.await(done) }
})

// Gate the raw spawn inside its owning fiber, after both scopes have
// registered cleanup. The plug-in sees a closed attempt as an ended sandbox.
function admitted(sandbox: Sandbox, dispatch: Dispatch): Sandbox {
  return {
    ...sandbox,
    spawn: (command, options) =>
      dispatch('spawn', () => sandbox.spawn(command, options)).pipe(
        Effect.catchTag('AttemptRefusedError', (cause) =>
          Effect.fail(
            new SandboxError({
              reason: 'ended',
              message: cause.message,
              cause,
            }),
          ),
        ),
      ),
  }
}

type Provider = Omit<SandboxProvider, 'create'> & {
  create(
    dispatch: Dispatch,
    spec: Parameters<SandboxProvider['create']>[0],
    onAbandoned?: Effect.Effect<void>,
  ): Effect.Effect<
    Managed<Sandbox>,
    SandboxError | AttemptRefusedError,
    Scope.Scope
  >
}

export class SandboxProviders extends Context.Service<
  SandboxProviders,
  {
    readonly providers: Claim['providers']
    get(name: string): Effect.Effect<Provider, MissingPlugin>
  }
>()('@nigel/engine/runner/SandboxProviders') {
  static readonly fromList = Effect.fnUntraced(function* (
    list: ReadonlyArray<SandboxProvider>,
  ) {
    return SandboxProviders.of({
      providers: list.map((plugin) => plugin.name),
      get: yield* byName(
        list.map(
          (provider): Provider => ({
            ...provider,
            create: (dispatch, spec, onAbandoned) =>
              managed(
                'sandbox_cleanup',
                (track) =>
                  Effect.map(
                    dispatch('sandbox', () => provider.create(spec)),
                    (sandbox) => track(admitted(sandbox, dispatch)),
                  ),
                onAbandoned,
              ),
          }),
        ),
      ),
    })
  })
  static readonly layer = (list: ReadonlyArray<SandboxProvider>) =>
    Layer.effect(SandboxProviders, SandboxProviders.fromList(list))
}
