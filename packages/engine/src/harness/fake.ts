import { type Cause, Effect, Exit, Fiber, Queue, Scope, Stream } from 'effect'
import type {
  HarnessAdapter,
  HarnessEvent,
  Session,
  SessionSpec,
} from './types.ts'

export interface SessionRecord {
  readonly env: Readonly<Record<string, string>>
  readonly config: string
  readonly messages: ReadonlyArray<string>
  readonly keys: ReadonlyArray<string>
  readonly ended: boolean
}

export type Step =
  | { readonly type: 'say'; readonly text: string }
  | { readonly type: 'call'; readonly name: string; readonly args: unknown }
  | (Omit<Extract<HarnessEvent, { type: 'tool_call' }>, 'status'> & {
      readonly startOnly?: boolean
    })

const encoder = new TextEncoder()

export const fakeHarnessAdapter = Effect.fn('fakeHarnessAdapter')(
  function* (options: {
    readonly name?: string
    readonly cleanup?: Effect.Effect<void>
    readonly versions?: ReadonlyArray<string>
    readonly script: (
      turn: number,
      message: string,
      session: SessionRecord,
    ) => ReadonlyArray<Step>
  }) {
    const record: SessionRecord[] = []
    const start = Effect.fn('fake.start')(function* (spec: SessionSpec) {
      const scope = yield* Effect.scope
      const events = yield* Queue.unbounded<HarnessEvent, Cause.Done>()
      const raw = yield* Queue.unbounded<Uint8Array, Cause.Done>()
      const messages: string[] = []
      const keys: string[] = []
      const entry = {
        env: spec.env,
        config: spec.sandbox.config,
        messages,
        keys,
        ended: false,
      }
      record.push(entry)
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          entry.ended = true
          Queue.endUnsafe(events)
          Queue.endUnsafe(raw)
        }),
      )
      if (options.cleanup) yield* Scope.addFinalizer(scope, options.cleanup)

      function emit(event: HarnessEvent) {
        Queue.offerUnsafe(events, event)
        Queue.offerUnsafe(raw, encoder.encode(`${JSON.stringify(event)}\n`))
      }

      const play = Effect.fn('fake.play')(
        function* (turn: number, message: string) {
          for (const step of options.script(turn, message, entry)) {
            switch (step.type) {
              case 'say':
                emit({ type: 'message', text: step.text })
                break
              case 'call':
                yield* spec.tools.call(step.name, step.args)
                break
              case 'tool_call': {
                const { startOnly, ...call } = step
                emit({ ...call, status: 'started' })
                if (!startOnly) emit({ ...call, status: 'completed' })
                break
              }
            }
          }
        },
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (Exit.isSuccess(exit) || Exit.hasInterrupts(exit)) {
              emit({
                type: 'turn_end',
                reason: Exit.isSuccess(exit) ? 'end' : 'cancelled',
                background: [],
              })
            }
          }),
        ),
      )

      let running: Fiber.Fiber<void> | undefined
      return {
        events: Stream.fromQueue(events),
        raw: Stream.fromQueue(raw),
        send: Effect.fn('fake.send')(function* (message: string, key: string) {
          if (entry.ended) return 'not_delivered' as const
          messages.push(message)
          keys.push(key)
          running = yield* Effect.forkIn(
            play(messages.length, message),
            scope,
            { startImmediately: true },
          )
          return 'next_turn' as const
        }),
        interrupt: () =>
          Effect.suspend(() =>
            running ? Fiber.interrupt(running) : Effect.void,
          ),
        decidePermission: () => Effect.void,
      } satisfies Session
    })
    return {
      record,
      start,
      name: options.name ?? 'fake',
      ...(options.versions && { versions: options.versions }),
      engineTools: 'call',
      skillsFolder: 'skills',
      capabilities: {
        resume: false,
        injectMidTurn: false,
        interrupt: true,
        permissionRequests: true,
        usage: true,
        isolatedSettings: true,
        modelRoute: false,
        clientTools: false,
        backgroundList: true,
        compaction: true,
      },
    } satisfies HarnessAdapter & {
      readonly record: ReadonlyArray<SessionRecord>
    }
  },
)
