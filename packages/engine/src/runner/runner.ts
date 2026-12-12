import {
  Clock,
  Deferred,
  Effect,
  Fiber,
  Option,
  Pull,
  Result,
  Schedule,
  Semaphore,
  Stream,
} from 'effect'
import { resultReminder, skillsSection } from '../engine/prompt.ts'
import type { Claimed } from '../runs/claim.ts'
import type { AttemptOver } from '../runs/confirm.ts'
import type { ReportedOutcome } from '../runs/end.ts'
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
  questionsOpen?: boolean
  lastAnswers?: number
}

const beat = ({ run, attempt, ready, stopped }: Held, now: number) => ({
  run,
  attempt,
  activeMs: ready === undefined ? 0 : Math.max(0, (stopped ?? now) - ready),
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
  const folder = `${sandbox.config}/${adapter.skillsFolder ?? 'skills'}`
  const paths: string[] = []
  const encoder = new TextEncoder()
  for (const skill of spec.skills) {
    const root = `${folder}/${skill.name}`
    for (const [path, text] of Object.entries(skill.files))
      yield* sandbox.writeFile(`${root}/${path}`, encoder.encode(text))
    paths.push(`${root}/SKILL.md`)
  }
  let kept = false
  let reminded = false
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
        if (tool === 'ask' && reply.ok) {
          held.questionsOpen = true
          reminded = false
        }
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
  const send = (text: string) =>
    session.send(text, `${key}:message:${++messages}`)
  yield* send(spec.prompt + skillsSection(paths))
  const remind = Effect.gen(function* () {
    yield* lock.withPermit(flush)
    if (kept) return false
    if (held.questionsOpen) return true
    if (reminded) return false
    const delivery = yield* send(resultReminder(spec.result))
    if (delivery === 'not_delivered') return false
    reminded = true
    yield* lock.withPermit(
      append(
        harnessNotice(
          masker,
          'The turn ended without a result and without a question. Sent a reminder.',
        ),
      ),
    )
    return true
  })
  const turns = Effect.gen(function* () {
    const pull = yield* Stream.toPull(session.events)
    const waitForBackground = Effect.gen(function* () {
      // Time out the wait, not the read. The same stream carries the reply.
      const reading = yield* Effect.forkChild(pull)
      const events = yield* Effect.timeoutOption(
        Fiber.join(reading),
        defaults.runner.backgroundIdleMs,
      )
      if (Option.isSome(events)) return events.value
      if (!(yield* remind)) return
      return yield* Fiber.join(reading)
    })
    let next: typeof waitForBackground = pull
    while (true) {
      const events = yield* Pull.catchDone(next, () => Effect.void)
      if (!events) return
      for (const event of events) {
        next = pull
        if (event.type === 'turn_end') {
          if (event.reason !== 'end' || kept) return
          if (held.questionsOpen) continue
          if (!adapter.capabilities.backgroundList || event.background.length)
            next = waitForBackground
          else if (!(yield* remind)) return
        } else if (event.type === 'permission')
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
      }
    }
  })
  const tick = Effect.andThen(
    Effect.sleep(defaults.runner.batchMs),
    lock.withPermit(flush),
  )
  yield* Effect.raceFirst(
    Effect.andThen(turns, lock.withPermit(flush)),
    Effect.forever(tick),
  )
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
  outcome: ReportedOutcome | 'giveBack' | 'confirm',
) {
  if (outcome === 'confirm') return api.confirm(attempt)
  const report =
    outcome === 'giveBack'
      ? api.giveBack(attempt)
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
    const replies = yield* api.heartbeat({
      attempts: sent.map((one) => beat(one, now)),
    })
    for (const reply of replies) {
      const one = sent.find(
        (h) => h.run === reply.run && h.attempt === reply.attempt,
      )
      if (!one) continue
      if (!reply.alive) {
        yield* Deferred.succeed(one.ended, undefined)
        continue
      }
      // A repeated answer must not close a later round of questions.
      for (const message of reply.steering) {
        if (message.kind === 'answers' && message.id > (one.lastAnswers ?? 0)) {
          one.lastAnswers = message.id
          one.questionsOpen = false
        }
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
    const one: Held = { run, attempt, ended: yield* Deferred.make<void>() }
    held.add(one)
    yield* Effect.gen(function* () {
      const outcome = yield* Effect.scoped(
        Effect.raceFirst(attemptWork(one, spec), Deferred.await(one.ended)),
      ).pipe(Effect.catchTag('AttemptRefusedError', () => Effect.void))
      one.stopped = yield* Clock.currentTimeMillis
      yield* reportAttempt(api, beat(one, one.stopped), outcome ?? 'confirm')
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
