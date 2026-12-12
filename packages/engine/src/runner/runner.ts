import {
  Clock,
  Deferred,
  Duration,
  Effect,
  Queue,
  Result,
  Schedule,
  Semaphore,
  Stream,
} from 'effect'
import { resultReminder } from '../engine/prompt.ts'
import type { Claimed } from '../runs/claim.ts'
import type { AttemptOver } from '../runs/confirm.ts'
import type { ReportedOutcome } from '../runs/end.ts'
import type { SteeringMessage } from '../runs/heartbeat.ts'
import { defaults } from '../store/defaults.ts'
import { RunnerApi } from './api.ts'
import { HarnessAdapters, SandboxProviders } from './plugins.ts'
import {
  harnessNotice,
  maskerOf,
  type SafeEvent,
  sessionEvents,
  toolArguments,
} from './step.ts'
import { listedTools, ToolServer } from './tools.ts'

interface Held {
  run: string
  attempt: number
  ended: Deferred.Deferred<void>
  ready?: number
  stopped?: number
  idle?: number
  wake: Queue.Queue<void>
  answers: SteeringMessage | undefined
  delivered: number
  confirmed: { id: number; way: 'next_turn' }[]
}

const beat = ({ run, attempt, ready, idle, stopped }: Held, now: number) => ({
  run,
  attempt,
  activeMs:
    ready === undefined ? 0 : Math.max(0, (idle ?? stopped ?? now) - ready),
})

const attemptWork = Effect.fn('runner.attemptWork')(function* (
  held: Held,
  spec: Claimed['spec'],
) {
  const { run, attempt } = held
  const api = yield* RunnerApi
  const masker = maskerOf([])
  const key = `${run}:${attempt}`
  let batches = 0
  const append = (events: ReadonlyArray<SafeEvent>) =>
    api.append({ run, attempt, key: `${key}:batch:${++batches}`, events })
  if (spec.kind === 'action') {
    yield* append(harnessNotice(masker, 'This runner runs no action yet.'))
    return { state: 'failed', reason: 'could_not_run' } as const
  }
  const adapter = yield* (yield* HarnessAdapters).get(spec.harness.type)
  const provider = yield* (yield* SandboxProviders).get(
    spec.environment.provider,
  )
  const server = yield* ToolServer
  const cleanup = new Map<string, Effect.Effect<boolean>>()
  // Register first so both plug-in scopes have closed before reading their results.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      for (const [resource, cleanedUp] of cleanup) {
        if (!(yield* cleanedUp))
          yield* Effect.logError('Attempt cleanup timed out', {
            run,
            attempt,
            resource,
          })
      }
    }),
  )
  const { image } = spec.environment
  const sandbox = yield* provider.create({
    id: `${run}-${attempt}`,
    ...(image !== undefined && { image }),
  })
  cleanup.set('sandbox', sandbox.cleanedUp)
  held.ready = yield* Clock.currentTimeMillis
  let kept = false
  let asked = false
  const resume = (now: number) => {
    if (held.idle === undefined) return
    held.ready = now - beat(held, now).activeMs
    delete held.idle
  }
  let calls = 0
  let pending: SafeEvent[] = []
  // A tool call and the end must wait for an append already in flight.
  const lock = yield* Semaphore.make(1)
  const flush = Effect.gen(function* () {
    if (!pending.length) return
    const events = pending
    pending = []
    yield* append(events)
  })
  const tools = yield* server.open(
    Effect.fnUntraced(
      function* (tool, args) {
        resume(yield* Clock.currentTimeMillis)
        const id = `${key}:call:${++calls}`
        const safe = toolArguments(masker, args)
        if (Result.isFailure(safe))
          return {
            ok: false,
            fault: 'arguments',
            message: safe.failure.message,
          } as const
        yield* flush
        const reply = yield* api.callTool({
          run,
          attempt,
          id,
          tool,
          arguments: safe.success.arguments,
        })
        if (tool === 'submit_result' && reply.ok) kept = true
        if (tool === 'ask' && reply.ok) asked = true
        return reply
      },
      lock.withPermit,
      Effect.catch((fault) => {
        if (fault._tag !== 'AttemptRefusedError') return Effect.die(fault)
        return Effect.andThen(
          Deferred.succeed(held.ended, undefined),
          Effect.fail(fault),
        )
      }),
    ),
  )
  const { model } = spec.harness
  const session = yield* adapter.start({
    sandbox,
    instructions: spec.instructions,
    ...(model !== undefined && { model }),
    env: { HOME: sandbox.home },
    tools,
  })
  cleanup.set('session', session.cleanedUp)
  yield* append([yield* listedTools(masker, tools)])
  let messages = 0
  let reminded = false
  const send = (text: string) =>
    session.send(text, `${key}:message:${++messages}`)
  yield* send(spec.prompt)
  const warmMs =
    spec.environment.warmMs ??
    (provider.warmPeriod
      ? Duration.toMillis(provider.warmPeriod)
      : defaults.runner.warmMs)
  const turns = Stream.runForEachWhile(session.events, (event) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      resume(now)
      if (event.type === 'turn_end') {
        if (kept || event.reason !== 'end') return false
        if (!asked) {
          if (reminded) return false
          reminded = true
          yield* lock.withPermit(flush)
          yield* append(
            harnessNotice(
              masker,
              'The turn ended without a result or a question. Sent a reminder.',
            ),
          )
          yield* send(resultReminder(spec.result))
          return true
        }
        reminded = false
        held.idle = now
        yield* lock.withPermit(flush)
        yield* Queue.offer(held.wake, undefined)
        return true
      }
      if (event.type === 'permission')
        yield* session.decidePermission(event.id, 'deny')
      else
        yield* lock.withPermit(
          Effect.gen(function* () {
            for (const item of sessionEvents(masker, event)) {
              pending.push(item)
              if (pending.length === defaults.runner.batchEvents) yield* flush
            }
          }),
        )
      return true
    }),
  )
  const tick = Effect.andThen(
    Effect.sleep(defaults.runner.batchMs),
    lock.withPermit(flush),
  )
  // A send can wait for the session. Keep reading events and renewing leases.
  const steer = Effect.gen(function* () {
    while (true) {
      if (held.idle === undefined) {
        yield* Queue.take(held.wake)
        continue
      }
      const now = yield* Clock.currentTimeMillis
      const left = held.idle + warmMs - now
      if (left <= 0) return 'pause' as const
      const answers = held.answers
      if (!answers || answers.id <= held.delivered) {
        yield* Queue.take(held.wake).pipe(Effect.timeoutOption(left))
        continue
      }
      resume(now)
      asked = false
      if ((yield* send(answers.text)) === 'next_turn') {
        held.delivered = answers.id
        held.confirmed.push({ id: answers.id, way: 'next_turn' })
      }
    }
  })
  const end = yield* Effect.raceFirst(
    Effect.tap(Effect.raceFirst(turns, steer), () => lock.withPermit(flush)),
    Effect.forever(tick),
  )
  if (end === 'pause') return end
  const outcome: ReportedOutcome = kept
    ? { state: 'succeeded' }
    : { state: 'failed', reason: 'no_result' }
  return outcome
})

// A lost answer can leave the attempt over already. Confirm with the same
// active time even when the report took several tries.
export function reportAttempt(
  api: RunnerApi['Service'],
  attempt: AttemptOver,
  outcome: ReportedOutcome | 'giveBack' | 'confirm' | 'pause',
) {
  if (outcome === 'confirm') return api.confirm(attempt)
  const report =
    outcome === 'giveBack'
      ? api.giveBack(attempt)
      : outcome === 'pause'
        ? api
            .pause({ ...attempt, reason: 'warm_period' })
            .pipe(
              Effect.catchTag('PauseRefusedError', () => api.giveBack(attempt)),
            )
        : api.end({ ...attempt, outcome })
  return Effect.catchTag(report, 'AttemptRefusedError', () =>
    api.confirm(attempt),
  )
}

export const startRunner = Effect.fn('startRunner')(function* (
  runner: string,
  places: number = defaults.runner.places,
) {
  const api = yield* RunnerApi
  const { providers } = yield* SandboxProviders
  const { harnesses } = yield* HarnessAdapters
  const held = new Set<Held>()
  const heartbeat = Effect.gen(function* () {
    if (!held.size) return
    const now = yield* Clock.currentTimeMillis
    const sent = Array.from(held)
    const attempts = sent.map((one) => ({
      ...beat(one, now),
      confirmed: one.confirmed.slice(),
    }))
    const replies = yield* api.heartbeat({ attempts })
    for (const [index, reply] of replies.entries()) {
      const one = sent[index]
      if (!one) continue
      if (!reply.alive) yield* Deferred.succeed(one.ended, undefined)
      else {
        one.confirmed.splice(0, attempts[index]?.confirmed.length ?? 0)
        one.answers = reply.steering.find(
          (m) => m.kind === 'answers' && m.id > one.delivered,
        )
        if (one.answers) yield* Queue.offer(one.wake, undefined)
      }
    }
  })
  const claim = Effect.gen(function* () {
    if (held.size >= places) return
    const claimed = yield* api
      .claim({ runner, providers, harnesses })
      .pipe(Effect.catchTag('NoAnswerError', () => Effect.void))
    if (!claimed) return
    const { run, attempt, spec } = claimed
    const one: Held = {
      run,
      attempt,
      ended: yield* Deferred.make<void>(),
      wake: yield* Queue.sliding<void>(1),
      answers: undefined,
      delivered: 0,
      confirmed: [],
    }
    held.add(one)
    yield* Effect.gen(function* () {
      const outcome = yield* Effect.scoped(
        Effect.raceFirst(attemptWork(one, spec), Deferred.await(one.ended)),
      ).pipe(Effect.catchTag('AttemptRefusedError', () => Effect.void))
      one.stopped = yield* Clock.currentTimeMillis
      const report = beat(one, one.stopped)
      // A short turn can end before the next scheduled heartbeat.
      if (outcome && one.confirmed.length) {
        const [reply] = yield* api.heartbeat({
          attempts: [{ ...report, confirmed: one.confirmed.slice() }],
        })
        if (!reply?.alive) return yield* api.confirm(report)
      }
      yield* reportAttempt(api, report, outcome ?? 'confirm')
    }).pipe(
      Effect.catch((fault) =>
        Effect.logError('An attempt stopped before its report', {
          run,
          attempt,
          fault: fault._tag,
        }),
      ),
      Effect.ensuring(Effect.sync(() => held.delete(one))),
      Effect.forkChild,
    )
  })
  yield* Effect.forkScoped(
    Effect.repeat(heartbeat, Schedule.fixed(defaults.runner.heartbeatMs)),
  )
  yield* Effect.forkScoped(
    Effect.repeat(claim, Schedule.fixed(defaults.runner.claimMs)),
  )
})
