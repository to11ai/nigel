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
import { counted } from '../runs/append.ts'
import type { Claimed } from '../runs/claim.ts'
import type { AttemptOver } from '../runs/confirm.ts'
import type { ReportedOutcome } from '../runs/end.ts'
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
  lastClosed: number
  waiting?: { question: number; closed: Deferred.Deferred<void> }
}

const beat = ({ run, attempt, ready, stopped }: Held, now: number) => ({
  run,
  attempt,
  activeMs: ready === undefined ? 0 : Math.max(0, (stopped ?? now) - ready),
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
  let askedThisTurn = false
  let reminded = false
  let calls = 0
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
        if (tool === 'ask' && reply.ok && 'questions' in reply) {
          const question = reply.questions?.at(-1)
          const closed = yield* Deferred.make<void>()
          if (question !== undefined && question > held.lastClosed)
            held.waiting = { question, closed }
          askedThisTurn = true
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
    env: env(agent),
    tools,
  })
  cleanup.set('session', session.cleanedUp)
  yield* append([yield* listedTools(masker, tools)])
  let sent = 0
  const send = (text: string) => session.send(text, `${key}:message:${++sent}`)
  yield* send(spec.prompt + skillsSection(paths))
  let delivering = false
  const remind = Effect.gen(function* () {
    yield* lock.withPermit(flush)
    if (kept) return false
    if (held.waiting) return true
    if (reminded) return false
    const delivery = yield* send(resultReminder(spec.result))
    delivering = false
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
    const pull = Effect.map(yield* Stream.toPull(session.events), (events) => ({
      events,
      beforeDelivery: delivering,
    }))
    let sending: Fiber.Fiber<boolean, Effect.Error<typeof remind>> | undefined
    let idleUntil: number | undefined
    const nextEvents = Effect.gen(function* () {
      if (idleUntil === undefined && !sending) return yield* pull
      // A turn that restarted can end before the heartbeat brings its answers.
      // Race the wait, not the read. The same stream carries the reply.
      const reading = yield* Effect.forkChild(pull)
      if (idleUntil !== undefined) {
        const deadline = idleUntil
        const events = yield* Effect.raceFirst(
          Effect.asSome(Fiber.join(reading)),
          Effect.gen(function* () {
            if (held.waiting) yield* Deferred.await(held.waiting.closed)
            const remaining = deadline - (yield* Clock.currentTimeMillis)
            if (remaining > 0) yield* Effect.sleep(remaining)
            return Option.none()
          }),
        )
        if (Option.isSome(events)) return events.value
        idleUntil = undefined
        delivering = true
        sending = yield* Effect.forkChild(remind)
      }
      // A queued send can need us to handle a permission request or drain
      // the old turn before the harness can accept the next prompt.
      if (sending) {
        const result = yield* Effect.raceFirst(
          Fiber.join(reading),
          Fiber.join(sending),
        )
        if (typeof result !== 'boolean') {
          if (result.beforeDelivery) return result
          if (!(yield* Fiber.join(sending))) return
        } else if (!result) return
        sending = undefined
        delivering = false
      }
      return yield* Fiber.join(reading)
    })
    while (true) {
      const batch = yield* Pull.catchDone(nextEvents, () => Effect.void)
      if (!batch) return
      for (const event of batch.events) {
        if (
          event.type !== 'notice' &&
          event.type !== 'usage' &&
          event.type !== 'compaction'
        )
          idleUntil = undefined
        if (event.type === 'turn_end') {
          if (event.reason !== 'end' || kept) return
          if (askedThisTurn) {
            askedThisTurn = false
            continue
          }
          if (batch.beforeDelivery) continue
          const background =
            !adapter.capabilities.backgroundList || event.background.length > 0
          if (background || held.waiting)
            idleUntil =
              (yield* Clock.currentTimeMillis) +
              (background ? defaults.runner.backgroundIdleMs : 0)
          else if (!(yield* remind)) return
        } else if (event.type === 'permission') {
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
      }
    }
  })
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
  yield* Effect.raceFirst(
    Effect.andThen(turns, lock.withPermit(finish)),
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
      // A delayed heartbeat can carry answers to an earlier round.
      for (const message of reply.steering) {
        if (message.lastQuestion !== undefined)
          one.lastClosed = Math.max(one.lastClosed, message.lastQuestion)
      }
      if (one.waiting && one.lastClosed >= one.waiting.question) {
        const { closed } = one.waiting
        delete one.waiting
        yield* Deferred.succeed(closed, undefined)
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
      lastClosed: 0,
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
