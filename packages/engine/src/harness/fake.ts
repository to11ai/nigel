import {
  type Cause,
  Clock,
  Deferred,
  type Duration,
  Effect,
  Exit,
  Fiber,
  Queue,
  Scope,
  Stream,
} from 'effect'
import type { AttemptRefusedError } from '../runs/errors.ts'
import { writeOutput } from '../sandbox/fake.ts'
import type {
  HarnessAdapter,
  HarnessEvent,
  Session,
  SessionSpec,
} from './types.ts'
import { HarnessError, HarnessStartError } from './types.ts'

export interface SessionRecord {
  readonly inventory?: SessionSpec['inventory']
  readonly delegation: boolean
  readonly env: Readonly<Record<string, string>>
  readonly config: string
  readonly attempts: ReadonlyArray<{
    readonly message: string
    readonly key: string
  }>
  readonly messages: ReadonlyArray<string>
  readonly joined: ReadonlyArray<string>
  readonly keys: ReadonlyArray<string>
  readonly interrupts: number
  readonly refusal?: AttemptRefusedError
  readonly ended: boolean
}

type TurnEnd = Omit<Extract<HarnessEvent, { type: 'turn_end' }>, 'delivered'>

export type Step =
  | { readonly type: 'break'; readonly reason: HarnessError['reason'] }
  | {
      readonly type: 'idle'
      readonly background: ReadonlyArray<string>
      readonly after?: Duration.Input
      readonly repeat?: boolean
    }
  | { readonly type: 'wait'; readonly duration: Duration.Input }
  | { readonly type: 'hang'; readonly background?: ReadonlyArray<string> }
  | { readonly type: 'stuck' }
  | {
      readonly type: 'working'
      readonly slot: number
      readonly steps: readonly Step[]
    }
  | (Extract<HarnessEvent, { type: 'permission' }> & {
      readonly allow: ReadonlyArray<Step>
      readonly deny: ReadonlyArray<Step>
    })
  | { readonly type: 'fail'; readonly text: string }
  | Extract<HarnessEvent, { type: 'usage' | 'notice' | 'sub_agent' }>
  | { readonly type: 'compact'; readonly summary?: string }
  | ({ readonly type: 'stop' } & Omit<TurnEnd, 'type' | 'background'>)
  | { readonly type: 'say'; readonly text: string }
  | { readonly type: 'write'; readonly path: string; readonly text: string }
  | { readonly type: 'call'; readonly name: string; readonly args: unknown }
  | (Omit<Extract<HarnessEvent, { type: 'tool_call' }>, 'status'> & {
      readonly startOnly?: boolean
      readonly duration?: Duration.Input
    })

const encoder = new TextEncoder()

type StartFailure = { readonly start?: number } & (
  | {
      readonly reason: 'harness_version' | 'tool_server' | 'protocol' | 'login'
    }
  | {
      readonly reason: 'mode_not_confirmed'
      readonly requestedMode: string
      readonly foundMode?: string
    }
  | { readonly reason: 'not_started'; readonly cause: unknown }
)

export const fakeHarnessAdapter = Effect.fn('fakeHarnessAdapter')(
  function* (options: {
    readonly name?: string
    readonly recordSessions?: boolean
    readonly cleanup?: Effect.Effect<void>
    readonly versions?: ReadonlyArray<string>
    readonly failStart?: StartFailure
    readonly injectMidTurn?: boolean
    readonly interrupt?: boolean
    readonly subAgents?: boolean
    readonly delivery?: (
      key: string,
      message: string,
      session: SessionRecord,
    ) => {
      readonly insert?: Deferred.Deferred<'insert' | 'reject' | 'cancel'>
      readonly reply?: Deferred.Deferred<void>
    }
    readonly script: (
      turn: number,
      message: string,
      session: SessionRecord,
      menu: {
        readonly working: readonly number[]
        readonly engine: readonly string[]
      },
    ) => ReadonlyArray<Step>
  }) {
    const clock = yield* Clock.Clock
    const record: SessionRecord[] = []
    let starts = 0
    const start = Effect.fn('fake.start')(function* (spec: SessionSpec) {
      starts++
      const failure = options.failStart
      if (
        failure &&
        (failure.start === undefined || failure.start === starts)
      ) {
        const { start: _, ...fields } = failure
        return yield* new HarnessStartError({
          message: `Fake harness failed to start: ${failure.reason}`,
          cause: undefined,
          ...fields,
        })
      }
      type Answer = Deferred.Deferred<
        'next_turn' | 'during_turn' | 'not_delivered',
        HarnessError
      >
      const answers = new Map<string, Answer>()
      const scope = yield* Effect.scope
      type Work =
        | {
            message: string
            key: string
            answer: Answer
            reply: Deferred.Deferred<void> | undefined
          }
        | { steps: Step[] }
      const acknowledge = Effect.fnUntraced(function* (
        work: Extract<Work, { message: string }>,
        way: 'next_turn' | 'during_turn',
      ) {
        if (!work.reply) {
          Deferred.doneUnsafe(work.answer, Effect.succeed(way))
          return
        }
        yield* Effect.forkIn(
          Effect.andThen(
            Deferred.await(work.reply),
            Deferred.succeed(work.answer, way),
          ),
          scope,
        )
      })
      const pending = yield* Queue.unbounded<Work | 'finished'>()
      const waiting: Work[] = []
      const events = yield* Queue.unbounded<
        HarnessEvent | { type: 'drain'; done: Deferred.Deferred<void> },
        Cause.Done | HarnessError
      >()
      const raw = yield* Queue.unbounded<Uint8Array, Cause.Done>()
      const attempts: { message: string; key: string }[] = []
      const messages: string[] = []
      const joined: string[] = []
      const keys: string[] = []
      const selected = new Set(spec.inventory?.slots)
      const entry: { -readonly [K in keyof SessionRecord]: SessionRecord[K] } =
        {
          env: spec.env,
          ...(spec.inventory && { inventory: spec.inventory }),
          delegation: spec.delegation,
          config: spec.sandbox.config,
          attempts,
          messages,
          joined,
          keys,
          interrupts: 0,
          ended: false,
        }
      if (options.recordSessions !== false) record.push(entry)
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          entry.ended = true
          Queue.endUnsafe(events)
          Queue.endUnsafe(raw)
        }),
      )
      if (options.cleanup) yield* Scope.addFinalizer(scope, options.cleanup)
      // Why: a slow cleanup must not hold senders after the session stops.
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => {
          for (const answer of answers.values())
            Deferred.doneUnsafe(answer, Effect.succeed('not_delivered'))
        }),
      )

      let emitted = false
      let unprompted = false
      let idle = true
      function emit(event: HarnessEvent) {
        if (event.type === 'turn_end' && unprompted)
          event = { ...event, unprompted: true }
        Queue.offerUnsafe(raw, encoder.encode(`${JSON.stringify(event)}\n`))
        if (event.type === 'turn_end') {
          if (idle) return
          idle = true
        }
        emitted = true
        Queue.offerUnsafe(events, event)
      }

      const wait = (duration: Duration.Input) =>
        Effect.provideService(Effect.sleep(duration), Clock.Clock, clock)
      let turn = 0
      let broken: Effect.Effect<never, HarnessError> | undefined
      let stuck = false
      let survivors: ReadonlyArray<string> = []
      let requestNumber = 0
      let permission:
        | { id: string; reply: Deferred.Deferred<'allow' | 'deny'> }
        | undefined
      const play = Effect.fn('fake.play')(
        function* (next: Work): Effect.fn.Return<TurnEnd, HarnessError> {
          idle = false
          let steps: Step[]
          if ('steps' in next) steps = next.steps
          else {
            steps = options
              .script(++turn, next.message, entry, {
                working: [...selected],
                engine: spec.tools.tools.map((tool) => tool.name),
              })
              .toReversed()
            yield* acknowledge(next, 'next_turn')
          }
          while (true) {
            const step = steps.pop()
            if (!step)
              return { type: 'turn_end', reason: 'end', background: [] }
            switch (step.type) {
              case 'break':
                return yield* new HarnessError({
                  reason: step.reason,
                  message: `Fake adapter failed: ${step.reason}`,
                  cause: undefined,
                })
              case 'wait':
                yield* wait(step.duration)
                break
              case 'idle': {
                if (step.after !== undefined) {
                  yield* Effect.forkIn(
                    Effect.andThen(
                      wait(step.after),
                      Queue.offer(pending, { steps }),
                    ),
                    scope,
                  )
                }
                const end: TurnEnd = {
                  type: 'turn_end',
                  reason: 'end',
                  background: step.background,
                }
                if (step.repeat) emit({ ...end, delivered: keys.length })
                return end
              }
              case 'hang':
                survivors = step.background ?? []
                return yield* Effect.never
              case 'stuck':
                stuck = true
                return yield* Effect.never
              case 'working':
                if (selected.has(step.slot))
                  steps.push(...step.steps.toReversed())
                break
              case 'permission': {
                const { allow, deny, ...request } = step
                const reply = yield* Deferred.make<'allow' | 'deny'>()
                // A script can repeat a tool id after an interrupt.
                const id = `${++requestNumber}:${request.id}`
                permission = { id, reply }
                emit({ ...request, id })
                const decision = yield* Deferred.await(reply)
                permission = undefined
                steps.push(
                  ...(decision === 'allow' ? allow : deny).toReversed(),
                )
                break
              }
              case 'fail':
                return {
                  type: 'turn_end',
                  reason: 'error',
                  detail: step.text,
                  background: [],
                }
              case 'sub_agent':
                if (spec.delegation) emit(step)
                break
              case 'notice':
              case 'usage':
                emit(step)
                break
              case 'compact':
                emit({ ...step, type: 'compaction' })
                break
              case 'stop':
                return { ...step, type: 'turn_end', background: [] }
              case 'say':
                emit({ type: 'message', text: step.text })
                break
              case 'write':
                yield* writeOutput(spec.sandbox, step.path, step.text).pipe(
                  Effect.mapError(
                    (cause) =>
                      new HarnessError({
                        reason: 'protocol',
                        message: cause.message,
                        cause,
                      }),
                  ),
                )
                break
              case 'call':
                // A call must not overtake events still in the adapter queue.
                if (emitted) {
                  const done = yield* Deferred.make<void>()
                  Queue.offerUnsafe(events, { type: 'drain', done })
                  yield* Deferred.await(done)
                  emitted = false
                }
                yield* spec.tools.call(step.name, step.args).pipe(
                  Effect.catch((refusal) => {
                    entry.refusal = refusal
                    return Effect.interrupt
                  }),
                )
                break
              case 'tool_call': {
                const { startOnly, duration, ...call } = step
                emit({ ...call, status: 'started' })
                if (duration !== undefined) yield* wait(duration)
                if (!startOnly) emit({ ...call, status: 'completed' })
                break
              }
            }
          }
        },
        Effect.onExit((exit) =>
          Effect.sync(() => {
            permission = undefined
            if (Exit.isSuccess(exit))
              emit({ ...exit.value, delivered: keys.length })
            else if (!Exit.hasInterrupts(exit)) {
              broken = Effect.failCause(exit.cause)
              Queue.failCauseUnsafe(events, exit.cause)
              for (const answer of answers.values())
                Deferred.doneUnsafe(answer, broken)
            } else {
              emit({
                type: 'turn_end',
                reason: 'cancelled',
                delivered: keys.length,
                background: survivors,
              })
              survivors = []
            }
          }),
        ),
      )

      type Turn = Fiber.Fiber<TurnEnd, HarnessError>
      let running: Deferred.Deferred<Turn> | undefined
      const startTurn = Effect.fnUntraced(function* (next: Work) {
        // Why: send can resume and interrupt before play reaches hang or stuck.
        // Publish the wait first and always release it, even on session close.
        const started = Deferred.makeUnsafe<Turn>()
        running = started
        const child = yield* Effect.forkChild(play(next), {
          startImmediately: true,
        })
        child.addObserver(() => {
          running = undefined
          if (waiting.length) Queue.offerUnsafe(pending, 'finished')
        })
        yield* Deferred.succeed(started, child)
      }, Effect.uninterruptible)

      yield* Effect.forkScoped(
        Effect.gen(function* () {
          while (!broken) {
            const incoming = yield* Queue.take(pending)
            if (broken) return
            if (incoming !== 'finished') {
              if (
                'message' in incoming &&
                Deferred.isDoneUnsafe(incoming.answer)
              )
                continue
              if (running && options.injectMidTurn && 'message' in incoming) {
                unprompted = false
                messages.push(incoming.message)
                keys.push(incoming.key)
                joined.push(incoming.message)
                yield* acknowledge(incoming, 'during_turn')
                continue
              }
              // Only a message joining a live turn can pass an earlier restart.
              waiting.push(incoming)
            }
            if (running) continue
            let next = waiting.shift()
            while (
              next &&
              'message' in next &&
              Deferred.isDoneUnsafe(next.answer)
            )
              next = waiting.shift()
            if (!next) continue
            unprompted = 'steps' in next
            if ('message' in next) {
              messages.push(next.message)
              keys.push(next.key)
            }
            yield* startTurn(next)
          }
        }),
      )
      return {
        ...(spec.inventory && { inventory: spec.inventory }),
        events: Stream.flatMap(Stream.fromQueue(events), (event) =>
          event.type === 'drain'
            ? Stream.drain(
                Stream.fromEffect(Deferred.succeed(event.done, undefined)),
              )
            : Stream.succeed(event),
        ),
        raw: Stream.fromQueue(raw),
        send: Effect.fn('fake.send')(function* (message: string, key: string) {
          attempts.push({ message, key })
          const previous = answers.get(key)
          if (previous) return yield* Deferred.await(previous)
          if (scope.state._tag === 'Closed') return 'not_delivered' as const
          if (broken) return yield* broken
          const { insert, reply } =
            options.delivery?.(key, message, entry) ?? {}
          const answer: Answer = Deferred.makeUnsafe()
          answers.set(key, answer)
          const work = { message, key, answer, reply }
          if (insert) {
            yield* Effect.forkIn(
              Effect.gen(function* () {
                const decision = yield* Deferred.await(insert)
                if (decision === 'insert') Queue.offerUnsafe(pending, work)
                else
                  Deferred.doneUnsafe(answer, Effect.succeed('not_delivered'))
              }),
              scope,
            )
          } else Queue.offerUnsafe(pending, work)
          return yield* Deferred.await(answer).pipe(
            Effect.onInterrupt(() =>
              keys.includes(key)
                ? Effect.void
                : Deferred.succeed(answer, 'not_delivered'),
            ),
          )
        }),
        interrupt: () =>
          Effect.gen(function* () {
            entry.interrupts++
            if (broken) return yield* broken
            if (!running) return
            const child = yield* Deferred.await(running)
            if (!stuck) yield* Fiber.interrupt(child)
          }),
        decidePermission: (id, decision) =>
          Effect.gen(function* () {
            if (broken) return yield* broken
            if (permission?.id === id)
              yield* Deferred.succeed(permission.reply, decision)
          }),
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
        injectMidTurn: options.injectMidTurn ?? false,
        interrupt: options.interrupt ?? true,
        permissionRequests: true,
        usage: true,
        isolatedSettings: true,
        modelRoute: false,
        clientTools: false,
        backgroundList: true,
        compaction: true,
        subAgents: options.subAgents ?? false,
      },
    } satisfies HarnessAdapter & {
      readonly record: ReadonlyArray<SessionRecord>
    }
  },
)
