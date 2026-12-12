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
import { counted } from '../runs/append.ts'
import type { Claimed } from '../runs/claim.ts'
import type { AttemptOver } from '../runs/confirm.ts'
import type { ReportedOutcome } from '../runs/end.ts'
import type { SteeringMessage } from '../runs/heartbeat.ts'
import { defaults } from '../store/defaults.ts'
import { RunnerApi } from './api.ts'
import { HarnessAdapters, SandboxProviders } from './plugins.ts'
import { Secrets } from './secrets.ts'
import { runCommand } from './setup.ts'
import {
  harnessNotice,
  maskerOf,
  permissionDecided,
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
  answers: SteeringMessage[]
  sent: number
  confirmed: { id: number; way: 'next_turn' | 'during_turn' }[]
}

const beat = ({ run, attempt, ready, idle, stopped }: Held, now: number) => ({
  run,
  attempt,
  activeMs:
    ready === undefined ? 0 : Math.max(0, (idle ?? stopped ?? now) - ready),
})

// Anchor the ends and find the intervening literals in order. Nothing
// in the pattern except a star has special meaning.
const matches = (pattern: string, subject: string) => {
  const [first = '', ...parts] = pattern.split('*')
  if (!parts.length) return subject === first
  const last = parts.pop() ?? ''
  if (!subject.startsWith(first) || !subject.endsWith(last)) return false
  let next = first.length
  for (const part of parts) {
    const at = subject.indexOf(part, next)
    if (at < 0) return false
    next = at + part.length
  }
  return next <= subject.length - last.length
}

type BaseEnvironment = Readonly<Record<'PATH' | 'LANG' | 'TERM', string>>

const attemptWork = Effect.fn('runner.attemptWork')(function* (
  held: Held,
  spec: Claimed['spec'],
  { PATH, LANG, TERM }: BaseEnvironment,
) {
  const { run, attempt } = held
  const api = yield* RunnerApi
  const key = `${run}:${attempt}`
  let batches = 0
  const append = (events: ReadonlyArray<SafeEvent>) =>
    api.append({ run, attempt, key: `${key}:batch:${++batches}`, events })
  if (spec.kind === 'action') {
    yield* append(
      harnessNotice(maskerOf([]), 'This runner runs no action yet.'),
    )
    return { state: 'failed', reason: 'could_not_run' } as const
  }
  const secrets = yield* Secrets
  const agent = new Set(spec.secrets)
  if (spec.harness.auth !== undefined) agent.add(spec.harness.auth)
  const values = new Map<string, string>()
  let missing: string | undefined
  for (const name of new Set([...spec.environment.secrets, ...agent])) {
    const value = yield* secrets.get(name)
    if (value === undefined) missing ??= name
    else values.set(name, value)
  }
  const masker = maskerOf(values.values())
  if (missing !== undefined) {
    yield* append(harnessNotice(masker, `Missing secret: ${missing}`))
    return { state: 'failed', reason: 'secret_missing' } as const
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
  let asked: number | undefined
  const resume = (now: number) => {
    if (held.idle === undefined) return
    held.ready = now - beat(held, now).activeMs
    delete held.idle
  }
  const variables = Object.fromEntries(
    spec.variables.map(({ name, value }) => [name, value]),
  )
  const env = (names: ReadonlySet<string>) => ({
    PATH,
    LANG,
    TERM,
    ...variables,
    ...Object.fromEntries([...values].filter(([name]) => names.has(name))),
    HOME: sandbox.home,
    TMPDIR: sandbox.temp,
  })
  let messages = 0
  let pending: SafeEvent[] = []
  // A tool call and the end must wait for an append already in flight.
  const lock = yield* Semaphore.make(1)
  const flush = Effect.gen(function* () {
    if (!pending.length) return
    const events = pending
    pending = []
    yield* append(events)
  })
  const enqueue = Effect.fnUntraced(function* (
    events: ReadonlyArray<SafeEvent>,
  ) {
    for (const item of events) {
      if (counted.has(item.type) && ++messages > defaults.runs.messages)
        continue
      pending.push(item)
      if (pending.length === defaults.runner.batchEvents) yield* flush
    }
  }, lock.withPermit)
  const tick = Effect.andThen(
    Effect.sleep(defaults.runner.batchMs),
    lock.withPermit(flush),
  )
  const prepare = Effect.gen(function* () {
    for (const phase of ['setup', 'start'] as const) {
      const environment = env(
        new Set(phase === 'setup' ? spec.environment.secrets : []),
      )
      for (const command of spec.environment[phase]) {
        const failure = yield* runCommand(
          sandbox,
          environment,
          phase,
          command,
          masker,
          enqueue,
        )
        if (failure) return failure
      }
    }
    held.ready = yield* Clock.currentTimeMillis
  })
  const reason = yield* Effect.raceFirst(
    Effect.tap(prepare, () => lock.withPermit(flush)),
    Effect.forever(tick),
  )
  if (reason) return { state: 'failed', reason } as const
  let kept = false
  let calls = 0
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
        if (tool === 'ask' && reply.ok && 'questions' in reply)
          asked = reply.questions?.at(-1)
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
    env: env(agent),
    tools,
  })
  cleanup.set('session', session.cleanedUp)
  yield* append([yield* listedTools(masker, tools)])
  let sends = 0
  let reminder: 'due' | 'sent' | undefined
  const send = (text: string) => session.send(text, `${key}:message:${++sends}`)
  yield* send(spec.prompt)
  const warmMs =
    spec.environment.warmMs ??
    (provider.warmPeriod
      ? Duration.toMillis(provider.warmPeriod)
      : defaults.runner.warmMs)
  // The deadline runs independently of send, which can be queued behind
  // a silent turn. Only the current idle interval can end the attempt.
  const waits = yield* Queue.sliding<number>(1)
  let receipt: Deferred.Deferred<void> | undefined
  const expiry = Effect.gen(function* () {
    while (true) {
      const start = yield* Queue.take(waits)
      const left = start + warmMs - (yield* Clock.currentTimeMillis)
      if (left > 0) yield* Effect.sleep(left)
      if (held.idle === start) return 'pause' as const
    }
  })
  // A send can wait for the session. Keep reading events and renewing leases.
  const steer = Effect.gen(function* () {
    while (true) {
      yield* Queue.take(held.wake)
      if (reminder === 'due') {
        yield* lock.withPermit(
          append(
            harnessNotice(
              masker,
              'The turn ended without a result or a question. Sending a reminder.',
            ),
          ),
        )
        if (asked || kept) continue
        receipt = yield* Deferred.make<void>()
        const way = yield* send(resultReminder(spec.result)).pipe(
          Effect.timeoutOrElse({
            duration: defaults.runner.reminderMs,
            orElse: () => Effect.succeed('not_delivered' as const),
          }),
        )
        if (!asked && !kept) {
          if (way === 'not_delivered') return 'undelivered' as const
          reminder = 'sent'
        }
        yield* Deferred.succeed(receipt, undefined)
        receipt = undefined
        continue
      }
      const answers = held.answers
      const last = answers.at(-1)
      if (
        held.idle === undefined ||
        !last ||
        last.id <= held.sent ||
        last.lastQuestion !== asked
      )
        continue
      if ((yield* Clock.currentTimeMillis) >= held.idle + warmMs) continue
      // A silent turn may be ahead of the answers in the session's queue.
      // Its end still belongs to the wait, not to the answer turn.
      held.sent = last.id
      const question = asked
      receipt = yield* Deferred.make<void>()
      const way = yield* send(answers.map((m) => m.text).join('\n\n'))
      if (way !== 'not_delivered') {
        const now = yield* Clock.currentTimeMillis
        if (asked === question) {
          resume(now)
          asked = undefined
        }
        for (const { id } of answers) held.confirmed.push({ id, way })
      }
      yield* Deferred.succeed(receipt, undefined)
      receipt = undefined
    }
  })
  const turns = Stream.runForEachWhile(session.events, (event) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      resume(now)
      if (event.type === 'turn_end') {
        // A short turn can finish before the sender observes acceptance.
        // A self-start with no message can end ahead of the queued send.
        if (receipt && !event.unprompted)
          yield* Deferred.await(receipt).pipe(
            Effect.timeoutOption(asked ? warmMs : defaults.runner.reminderMs),
          )
        if (kept || event.reason !== 'end') return false
        if (asked) {
          reminder = undefined
          held.idle = now
        } else if (reminder === 'sent') return false
        else reminder = 'due'
        yield* lock.withPermit(flush)
        if (held.idle === now) yield* Queue.offer(waits, now)
        yield* Queue.offer(held.wake, undefined)
        return true
      }
      if (event.type === 'permission') {
        const { kind, subject, title } = event
        const index = spec.permissions.findIndex(
          (rule) =>
            (rule.kind === '*' || rule.kind === kind) &&
            matches(rule.match, subject),
        )
        const decision =
          index < 0 || spec.permissions[index]?.decision === 'allow'
            ? 'allow'
            : 'deny'
        yield* enqueue([
          permissionDecided(masker, {
            kind,
            subject,
            title,
            decision,
            ...(index >= 0 && { rule: index + 1 }),
          }),
        ])
        yield* session.decidePermission(event.id, decision)
      } else yield* enqueue(sessionEvents(masker, event))
      return true
    }),
  )
  const finish = Effect.gen(function* () {
    const omitted = messages - defaults.runs.messages
    if (omitted > 0)
      pending.push(
        ...harnessNotice(
          masker,
          `Left out ${omitted} agent messages and tool calls above the limit of the attempt.`,
        ),
      )
    yield* flush
  })
  const end = yield* Effect.raceFirst(
    Effect.tap(
      Effect.raceAllFirst([Effect.as(turns, 'end' as const), steer, expiry]),
      () => lock.withPermit(finish),
    ),
    Effect.forever(tick),
  )
  if (end === 'pause') return end
  if (end === 'undelivered' && !kept) {
    yield* append(
      harnessNotice(masker, 'The harness did not take the reminder.'),
    )
    return { state: 'failed', reason: 'could_not_run' } as const
  }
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
  environment: BaseEnvironment,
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
    for (const reply of replies) {
      const index = sent.findIndex(
        (h) => h.run === reply.run && h.attempt === reply.attempt,
      )
      const one = sent[index]
      if (!one) continue
      if (!reply.alive) yield* Deferred.succeed(one.ended, undefined)
      else {
        one.confirmed.splice(0, attempts[index]?.confirmed.length ?? 0)
        one.answers = reply.steering.filter(
          (m) => m.kind === 'answers' && m.id > one.sent,
        )
        if (one.answers.length) yield* Queue.offer(one.wake, undefined)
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
      answers: [],
      sent: 0,
      confirmed: [],
    }
    held.add(one)
    yield* Effect.gen(function* () {
      const outcome = yield* Effect.scoped(
        Effect.raceFirst(
          attemptWork(one, spec, environment),
          Deferred.await(one.ended),
        ),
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
