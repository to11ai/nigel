import { isDeepStrictEqual } from 'node:util'
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Latch,
  MutableList,
  Option,
  Predicate,
  Pull,
  Queue,
  Result,
  Schedule,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from 'effect'
import { pathFault } from '../definition/file-path.ts'
import { resultReminder, skillsSection } from '../engine/prompt.ts'
import {
  HarnessError,
  type HarnessEvent,
  type StopReason,
} from '../harness/types.ts'
import { Admission } from '../runs/admission.ts'
import { counted } from '../runs/append.ts'
import type { Claimed } from '../runs/claim.ts'
import type { AttemptOver } from '../runs/confirm.ts'
import type { ReportedOutcome } from '../runs/end.ts'
import type { SteeringMessage } from '../runs/heartbeat.ts'
import type { FailureReason } from '../runs/reasons.ts'
import type { ToolCall } from '../runs/tool-call.ts'
import { defaults } from '../store/defaults.ts'
import { RunnerApi } from './api.ts'
import { Blobs } from './blobs.ts'
import { captureTranscript } from './capture.ts'
import { catalogue } from './catalogue.ts'
import { readResult, runCommand } from './command.ts'
import { HarnessAdapters, SandboxProviders } from './plugins.ts'
import { FileActions, publication } from './publication.ts'
import { handoffConflict, restoreFiles } from './restore.ts'
import { Secrets } from './secrets.ts'
import {
  harnessNotice,
  maskerOf,
  type OutputBlock,
  outputCap,
  permissionDecided,
  type SafeEvent,
  sessionEvents,
  subAgentEvent,
  toolArguments,
  toolCall,
} from './step.ts'
import { recordDuration, turnTimings } from './timings.ts'
import { listedTools, markedTask, ToolServer } from './tools.ts'
import { Transcripts } from './transcripts.ts'

const stopped = {
  rate_limit: 'could_not_run',
  overloaded: 'could_not_run',
  unreachable: 'could_not_run',
  quota: 'quota',
  owner_limit: 'owner_limit',
  login: 'login',
  unsupported: 'provider_refused',
  refused: 'model_refused',
  limit: 'harness_limit',
  error: 'harness_error',
  cancelled: 'harness_error',
} satisfies Record<Exclude<StopReason, 'end'>, FailureReason>

const failed = (reason: FailureReason): ReportedOutcome => ({
  state: 'failed',
  reason,
})

class RecoveryBlocked extends Schema.TaggedError<RecoveryBlocked>()(
  'RecoveryBlocked',
  {},
) {}

const { startMs, firstEventMs, silenceNoticeMs, silenceFailureMs, batchMs } =
  defaults.runner

const resumesWork = (event: HarnessEvent) =>
  event.type !== 'sub_agent' &&
  event.type !== 'notice' &&
  event.type !== 'usage' &&
  event.type !== 'compaction'

function turnClock(held: Held) {
  const open = new Map<string, string>()
  const drained = Latch.makeUnsafe(true)
  let waiting = 0
  let warnAt = Infinity
  let failAt = Infinity
  const sent = (now: number) => {
    // The receipt can follow the first event of the turn.
    if (failAt !== Infinity) return
    warnAt = Infinity
    failAt = now + firstEventMs
  }
  const reset = (now: number) => {
    warnAt = now + silenceNoticeMs
    failAt = now + silenceFailureMs
  }
  const tool = () => {
    if (held.busy === 'closing') return false
    drained.closeUnsafe()
    waiting++
    return true
  }
  const replied = Effect.gen(function* () {
    // A reply can outlive its interrupted turn. Only activity starts work again.
    if (failAt !== Infinity) reset(yield* Clock.currentTimeMillis)
    if (--waiting === 0) {
      drained.openUnsafe()
      if (held.steering[0]?.kind === 'comment')
        Queue.offerUnsafe(held.wake, undefined)
    }
  })
  const activity = Effect.fnUntraced(function* (event: HarnessEvent) {
    const now = yield* Clock.currentTimeMillis
    // A batch receipt can still hold the permit when a late event arrives.
    if (!waiting && !open.size && now >= failAt) return false
    if (failAt !== Infinity || resumesWork(event)) reset(now)
    return true
  })
  const wait = Effect.gen(function* () {
    const next = waiting || open.size ? Infinity : Math.min(warnAt, failAt)
    const deadline = Math.min(next, held.commentAt ?? Infinity)
    const delay = Math.min(batchMs, deadline - (yield* Clock.currentTimeMillis))
    if (delay > 0) yield* Effect.sleep(delay)
  })
  const check = Effect.gen(function* () {
    if (waiting || open.size) return 'working' as const
    const now = yield* Clock.currentTimeMillis
    if (now >= failAt) return 'failed' as const
    if (now < warnAt) return 'working' as const
    warnAt = Infinity
    return 'warn' as const
  })
  const idle = (reminderAt?: number) => {
    open.clear()
    warnAt = Infinity
    failAt = Infinity
    // An older end cannot restart the wait behind an accepted reminder.
    if (reminderAt === undefined) delete held.commentAt
    else sent(reminderAt)
  }
  const active = () => failAt !== Infinity
  const working = () => active() || waiting > 0
  return {
    active,
    call(id: string, event: ReturnType<typeof toolCall>) {
      if (event.payload.status === 'started') open.set(id, event.payload.title)
      else open.delete(id)
    },
    blocker: () =>
      !waiting && open.size === 1 ? open.values().next().value : undefined,
    sent,
    idle,
    tool,
    replied,
    drained,
    activity,
    wait,
    check,
    working,
  }
}

interface Held {
  task: string
  run: string
  attempt: number
  stop: Deferred.Deferred<void>
  done: Deferred.Deferred<void>
  ended: Deferred.Deferred<void>
  transcript?: {
    bytes: Effect.Effect<Stream.Stream<Uint8Array>>
    missing: ReturnType<RunnerApi['Service']['append']>
  }
  ready?: number
  restoredMs: number
  stopped?: number
  cleanupTimedOut?: boolean
  idle?: number
  busy?: 'claim' | 'send' | 'closing'
  place: Deferred.Deferred<void>
  predecessor?: Deferred.Deferred<void>
  released: Deferred.Deferred<void>
  wake: Queue.Queue<void>
  steering: SteeringMessage[]
  commentAt?: number
  offered?: (messages: readonly SteeringMessage[]) => void
  sent: number
  redirects: Set<number>
  confirmed: { id: number; way: 'next_turn' | 'during_turn' }[]
  confirming?: Deferred.Deferred<void>
}

const beat = (
  { run, attempt, ready, idle, stopped, restoredMs }: Held,
  now: number,
) => ({
  run,
  attempt,
  activeMs:
    ready === undefined
      ? restoredMs
      : Math.max(0, (idle ?? stopped ?? now) - ready),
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

export function attemptEvents(
  api: RunnerApi['Service'],
  run: string,
  attempt: number,
) {
  let batches = 0
  const append = (events: ReadonlyArray<SafeEvent>) =>
    api.append({
      run,
      attempt,
      key: `${run}:${attempt}:batch:${++batches}`,
      events,
    })
  const { outputHeadBytes, outputTailBytes, batchEvents } = defaults.runner
  const cap = outputCap(outputHeadBytes, outputTailBytes)
  const pending = MutableList.make<SafeEvent>()
  const lock = Semaphore.makeUnsafe(1)
  // An interrupted flush can already have committed. Reuse its batch key.
  let sending: ReturnType<typeof append> | undefined
  const drain = Effect.gen(function* () {
    while (sending || pending.length) {
      sending ??= append(MutableList.takeN(pending, batchEvents))
      yield* sending
      sending = undefined
    }
  })
  const writeOutput = Effect.fnUntraced(function* (
    blocks: ReadonlyArray<OutputBlock>,
  ) {
    MutableList.appendAll(pending, cap.write(blocks))
    if (pending.length >= batchEvents) yield* drain
  }, lock.withPermit)
  // Resume at the next block if the command flush was interrupted mid-batch.
  const held = cap.end()
  const finishOutput = lock.withPermit(
    Effect.gen(function* () {
      while (true) {
        const next = held.next()
        if (next.done) break
        MutableList.append(pending, next.value)
        if (pending.length >= batchEvents) yield* drain
      }
      yield* drain
    }),
  )
  return {
    append,
    pending,
    lock,
    drain,
    writeOutput,
    finishOutput,
    get empty() {
      return !sending && !pending.length
    },
  }
}

const attemptWork = Effect.fn('runner.attemptWork')(function* (
  held: Held,
  { spec: claim, recheck }: Claimed,
  { PATH, LANG, TERM }: BaseEnvironment,
  events: ReturnType<typeof attemptEvents>,
) {
  const { run, attempt } = held
  if (Deferred.isDoneUnsafe(held.stop)) return 'giveBack' as const
  const stop = Deferred.await(held.stop)
  const api = yield* RunnerApi
  const key = `${run}:${attempt}`
  const { append, pending, lock, drain, writeOutput, finishOutput } = events
  const secrets = yield* Secrets
  const runSecrets = new Set(claim.secrets)
  if (claim.kind === 'agent' && claim.harness.auth !== undefined)
    runSecrets.add(claim.harness.auth)
  const values = new Map<string, string>()
  let secretFault: string | undefined
  for (const name of new Set([...claim.environment.secrets, ...runSecrets])) {
    const result = yield* Effect.raceFirst(
      Effect.result(secrets.get(name)),
      stop,
    )
    if (!result || Deferred.isDoneUnsafe(held.stop)) return 'giveBack' as const
    if (Result.isFailure(result))
      secretFault ??=
        result.failure === 'invalid'
          ? 'Invalid secret name'
          : `Cannot read secret: ${name}`
    else if (result.success === undefined)
      secretFault ??= `Missing secret: ${name}`
    else values.set(name, result.success)
  }
  const masker = maskerOf(values.values())
  const attemptScope = yield* Effect.scope
  const notice = (text: string) =>
    append(harnessNotice(masker, text).slice(0, 1))
  const fault = (text: string, reason: FailureReason = 'could_not_run') =>
    Effect.as(notice(text), failed(reason))
  if (secretFault !== undefined)
    return yield* fault(secretFault, 'secret_missing')
  const conflict = handoffConflict(claim.files)
  if (conflict) return yield* fault(conflict, 'setup_failed')
  let kept = false
  let prohibited = false
  let expired: 'warm' | 'limit' | 'stop' | undefined
  const interrupting = () => expired === 'limit' || expired === 'stop'
  let afterResult = false
  let forced = false
  const cleanup: string[] = []
  const abandoned = (resource: string) =>
    Effect.gen(function* () {
      held.cleanupTimedOut = true
      cleanup.push(resource)
      yield* Effect.logError('Attempt cleanup timed out', {
        run,
        attempt,
        resource,
      })
    })
  const work = Effect.gen(function* () {
    const target =
      claim.kind === 'action'
        ? claim
        : {
            ...claim,
            adapter: yield* (yield* HarnessAdapters).get(claim.harness.type),
          }
    if (
      target.kind === 'agent' &&
      target.delegation &&
      !target.adapter.capabilities.subAgents
    )
      return yield* fault('The harness cannot delegate to sub-agents.')
    const provider = yield* (yield* SandboxProviders).get(
      claim.environment.provider,
    )
    const { image } = claim.environment
    // A plug-in can translate a refused spawn into a sandbox or harness fault.
    // Notify the runner directly before the fault reaches the plug-in.
    const launch = (yield* Admission).forAttempt(run, attempt, () => {
      Deferred.doneUnsafe(held.ended, Effect.void)
    })
    const sandbox = yield* Effect.raceFirst(
      stop,
      provider.create(
        launch,
        {
          id: `${run}-${attempt}`,
          ...(image !== undefined && { image }),
        },
        abandoned('sandbox'),
      ),
    )
    if (!sandbox) return { state: 'giveBack' } as const
    const { callTool, declared } = yield* publication(
      held.task,
      sandbox,
      values.values(),
    )
    let asked: number | undefined
    const changed = yield* Queue.sliding<void>(1)
    const resume = (now: number) => {
      if (held.idle === undefined) return
      held.ready = now - beat(held, now).activeMs
      delete held.idle
      Queue.offerUnsafe(changed, undefined)
    }
    const variables = Object.fromEntries(
      claim.variables.map(({ name, value }) => [name, value]),
    )
    let fileVariables: Record<string, string> = {}
    const env = (names: ReadonlySet<string>) => ({
      PATH,
      LANG,
      TERM,
      ...variables,
      ...Object.fromEntries([...values].filter(([name]) => names.has(name))),
      ...fileVariables,
      HOME: sandbox.home,
      TMPDIR: sandbox.temp,
    })
    const clock = turnClock(held)
    let calls = 0
    let messages = 0
    let submission: ToolCall | undefined
    const closing = yield* Deferred.make<void>()
    const sessionScope = yield* Scope.fork(yield* Effect.scope)
    // During the interrupt wait the reader must be able to reach turn_end
    // even if the engine has not acknowledged a full batch.
    const redirecting = Latch.makeUnsafe(false)
    const flush = Effect.suspend(() =>
      interrupting() || redirecting.isOpen() || events.empty
        ? Effect.void
        : Effect.raceAllFirst([
            drain,
            Deferred.await(closing),
            redirecting.await,
          ]),
    )
    const enqueue = Effect.fnUntraced(function* (
      events: ReadonlyArray<SafeEvent>,
    ) {
      for (const item of events) {
        if (counted.has(item.type) && ++messages > defaults.runs.messages)
          continue
        MutableList.append(pending, item)
        // Let the reader pass the blocked receipt once, then apply backpressure
        // again. The interrupt deadline still cancels the drain independently.
        if (pending.length >= defaults.runner.batchEvents)
          yield* interrupting() || redirecting.isOpen() ? drain : flush
      }
    }, lock.withPermit)
    let lossReason: FailureReason = 'could_not_run'
    let closeBeforeDrain = false
    let commentState: 'pending' | 'redirect' | undefined
    let sendingRedirect = false
    const unsettledRedirect = {
      state: 'redirectFailed',
      reason: 'redirect',
    } as const
    const unsettledComment = {
      state: 'redirectFailed',
      reason: 'comment',
    } as const
    let actionEnd: ReportedOutcome | undefined
    let resultNotice: string | undefined
    const commands = Effect.gen(function* () {
      for (const phase of ['setup', 'start'] as const) {
        if (phase === 'start') {
          held.ready = yield* Clock.currentTimeMillis
          const restored = yield* Effect.raceFirst(
            stop,
            Effect.result(
              Effect.timeout(
                restoreFiles(sandbox, held.task, claim),
                claim.timeLimitMs,
              ),
            ),
          )
          // Count the handoff, but pause the active clock for start commands.
          held.restoredMs = beat(held, yield* Clock.currentTimeMillis).activeMs
          delete held.ready
          if (!restored) return { state: 'giveBack' } as const
          if (
            Result.isFailure(restored) ||
            held.restoredMs >= claim.timeLimitMs
          ) {
            yield* finishOutput
            if (
              Result.isFailure(restored) &&
              !Cause.isTimeoutError(restored.failure)
            )
              return yield* fault(
                `Could not restore task files: ${restored.failure.message}`,
                restored.failure._tag === 'SandboxFileError' &&
                  (restored.failure.reason === 'already_exists' ||
                    restored.failure.reason === 'not_a_file')
                  ? 'setup_failed'
                  : 'could_not_run',
              )
            return yield* fault(
              'Task file restoration reached the time limit.',
              claim.kind === 'action' ? 'timeout' : 'budget_time',
            )
          }
          fileVariables = restored.success
          if (recheck && !recheck())
            return yield* fault(
              'Recovery could not be confirmed after file restoration.',
              'setup_failed',
            )
        }
        const environment = env(
          new Set(phase === 'setup' ? claim.environment.secrets : []),
        )
        for (const command of claim.environment[phase]) {
          const end = yield* runCommand(
            sandbox,
            environment,
            phase,
            command,
            defaults.runner.setupMs,
            held.stop,
            masker,
            writeOutput,
          )
          if (end === 'stopped' || end === 'interrupted')
            return { state: 'giveBack' } as const
          if (end === 'timeout') return failed('setup_timeout')
          if (end === 'lost' || end.kind !== 'exited' || end.code !== 0)
            return failed('setup_failed')
        }
      }
      held.ready = (yield* Clock.currentTimeMillis) - held.restoredMs
      if (target.kind === 'agent') return target
      const path = `${sandbox.temp}/result.json`
      const created = yield* Effect.raceFirst(
        stop,
        Effect.result(sandbox.writeFile(path, new Uint8Array())),
      )
      if (!created) return { state: 'giveBack' } as const
      if (Result.isFailure(created)) {
        if (created.failure.reason === 'ended') return yield* created.failure
        yield* finishOutput
        yield* enqueue(
          harnessNotice(
            masker,
            `Could not create result file: ${created.failure.message}`,
          ).slice(0, 1),
        )
        return failed('could_not_run')
      }
      // A loss can race the spawn reply, even after the command changed something.
      if (!target.repeatable) lossReason = 'outcome_unknown'
      const end = yield* runCommand(
        sandbox,
        { ...env(runSecrets), NIGEL_RESULT_FILE: path },
        'action',
        target.command,
        target.timeLimitMs - held.restoredMs,
        held.stop,
        masker,
        writeOutput,
      )
      if (end === 'stopped') return { state: 'giveBack' } as const
      if (end === 'interrupted') {
        yield* finishOutput
        yield* notice(
          target.repeatable
            ? 'The runner stopped and ended the command. It gave the run back.'
            : 'The runner stopped and ended the command. It did not give the run back.',
        )
        return target.repeatable
          ? ({ state: 'giveBack' } as const)
          : failed('outcome_unknown')
      }
      if (end === 'timeout') return failed('timeout')
      if (end === 'lost') return failed(lossReason)
      if (end.kind === 'signaled') {
        yield* finishOutput
        yield* enqueue(
          harnessNotice(masker, `Command ended by ${end.signal}.`).slice(0, 1),
        )
        return failed('command_killed')
      }
      if (end.kind === 'not_started') {
        yield* finishOutput
        yield* enqueue(
          harnessNotice(masker, `Command could not start: ${end.detail}`).slice(
            0,
            1,
          ),
        )
        return failed('could_not_run')
      }
      if (end.code === target.couldNotRun)
        return failed('reported_could_not_run')
      const result = { ok: end.code === 0, exit_code: end.code }
      const read = yield* readResult(sandbox, path, masker, result.ok)
      if (typeof read === 'string') {
        actionEnd = result.ok
          ? failed('result_invalid')
          : { state: 'succeeded', result }
        // A sandbox loss can interrupt a wait for the output batch to finish.
        resultNotice = read
      } else {
        actionEnd = { state: 'succeeded', result: { ...read, ...result } }
      }
      return actionEnd
    })
    const drive = Effect.gen(function* () {
      const spec = yield* Effect.raceFirst(
        Effect.tap(commands, (result) =>
          'state' in result ? finishOutput : Effect.void,
        ),
        Effect.forever(
          Effect.andThen(
            Effect.sleep(defaults.runner.batchMs),
            lock.withPermit(flush),
          ),
        ),
      )
      if ('state' in spec) return spec
      const { adapter } = spec
      const server = yield* ToolServer
      const paths: string[] = []
      const time = yield* Clock.Clock
      let resultUntil = Infinity
      // Keep one queue across tools, separate from the append lock so the
      // first submission can still be recovered if a batch blocks until expiry.
      const callSlot = yield* Semaphore.make(1)
      let callsPaused = false
      const dispatch = Effect.fnUntraced(function* (input: ToolCall) {
        // Only the event reader can pass a blocked receipt during a redirect.
        if (!events.empty)
          yield* Effect.raceFirst(drain, Deferred.await(closing))
        if (expired || (yield* Deferred.isDone(closing)))
          return yield* Effect.interrupt
        const reply = yield* Effect.raceFirst(
          callTool(input),
          Effect.andThen(Deferred.await(closing), Effect.interrupt),
        )
        if ('task' in reply) return { ...reply, task: markedTask(reply.task) }
        if (input.tool === 'submit_result') submission = undefined
        // A reply from the old turn cannot restore a redirected result or wait.
        if (callsPaused) return reply
        if (input.tool === 'submit_result' && reply.ok) {
          kept = true
          resultUntil =
            time.currentTimeMillisUnsafe() + defaults.runner.afterResultMs
          Queue.offerUnsafe(changed, undefined)
        }
        if (input.tool === 'ask' && reply.ok && 'questions' in reply)
          asked = reply.questions?.at(-1)
        return reply
      }, lock.withPermit)
      let idleUntil: number | undefined
      let reminder: 'due' | number | undefined
      let receiptFault = Deferred.makeUnsafe<'not_delivered', HarnessError>()
      let receivedAt: number | undefined
      let delivered = 0
      let lastIdle: Extract<HarnessEvent, { type: 'turn_end' }> | undefined
      let stopReminder: Effect.Effect<void> = Effect.void
      let prompted = false
      // The silence clock starts before insertion and includes outstanding
      // tool replies. Neither proves there is foreground work to interrupt.
      const foreground = Latch.makeUnsafe(false)
      const working = () => {
        prompted = true
        idleUntil = undefined
        if (reminder === 'due') reminder = undefined
      }
      const open = server.open(
        Effect.fnUntraced(
          function* (tool, args) {
            if (expired || (yield* Deferred.isDone(closing)))
              return yield* Effect.interrupt
            const id = `${key}:call:${++calls}`
            const safe = toolArguments(masker, args)
            if (Result.isFailure(safe))
              return {
                ok: false,
                fault: 'arguments',
                message: safe.failure.message,
              } as const
            if (
              tool === 'add_artifact' &&
              Predicate.hasProperty(args, 'path') &&
              Predicate.hasProperty(safe.success.arguments, 'path') &&
              args.path !== safe.success.arguments.path
            )
              return {
                ok: false,
                fault: 'arguments',
                message:
                  'The workspace path must not contain a secret or invalid text.',
              } as const
            const input = {
              run,
              attempt,
              id,
              tool,
              arguments: safe.success.arguments,
            }
            if (tool !== 'submit_result') return yield* dispatch(input)
            submission = input
            return yield* dispatch(input).pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  if (!expired) submission = undefined
                }),
              ),
            )
          },
          (call) =>
            Effect.tap(call, () =>
              asked || kept ? stopReminder : Effect.void,
            ),
          callSlot.withPermit,
          // Admit the call before it queues behind a flush. A later handoff
          // waits for that queue and must not discard an admitted result.
          (call) =>
            Effect.acquireUseRelease(
              Effect.sync(() => {
                // Even a refused call proves the first prompt started. Later
                // calls can outlive their turn and cannot prove a restart.
                if (delivered === 0) foreground.openUnsafe()
                return callsPaused ? ('paused' as const) : clock.tool()
              }),
              (admitted) => {
                if (admitted === 'paused')
                  return Effect.succeed({
                    ok: false,
                    fault: 'redirect_pending',
                    message: 'An owner redirected you. End your turn now.',
                  } as const)
                // Interrupting a late call can end the turn as cancelled.
                if (!admitted)
                  return Effect.andThen(
                    Deferred.await(closing),
                    Effect.interrupt,
                  )
                if (callsPaused) return call
                const now = time.currentTimeMillisUnsafe()
                lastIdle = undefined
                resume(now)
                clock.sent(now)
                working()
                return call
              },
              (admitted) => (admitted === true ? clock.replied : Effect.void),
            ),
          Effect.catch((fault) => {
            if (fault._tag !== 'AttemptRefusedError') return Effect.die(fault)
            return Effect.andThen(
              Deferred.succeed(held.ended, undefined),
              Effect.fail(fault),
            )
          }),
          // The caller owns only the wait for the reply.
          Effect.forkIn(sessionScope, { startImmediately: true }),
          Effect.flatMap(Fiber.join),
        ),
      )
      const { model } = spec.harness
      const abandonedSession = yield* Deferred.make<void>()
      let began: bigint | undefined
      let started: bigint | undefined
      let connected: bigint | undefined
      // A timeout or engine end can interrupt startup and connection, but
      // must not lose the reader once the adapter has returned a session.
      const start = Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const tools = yield* restore(open)
          began = time.monotonicTimeNanosUnsafe()
          // Discovery can finish while the adapter is still starting.
          const discovery =
            adapter.engineTools === 'http'
              ? yield* Effect.forkChild(
                  restore(
                    Effect.map(tools.connected, () => {
                      connected = time.monotonicTimeNanosUnsafe()
                    }),
                  ),
                  { startImmediately: true },
                )
              : undefined
          const session = yield* restore(
            adapter.start(
              launch,
              {
                sandbox,
                instructions: spec.instructions,
                ...(spec.policy && { policy: structuredClone(spec.policy) }),
                ...(spec.inventory && {
                  inventory: structuredClone(spec.inventory),
                }),
                delegation: spec.delegation,
                ...(model !== undefined && { model }),
                env: env(runSecrets),
                tools,
              },
              Effect.andThen(
                Deferred.succeed(abandonedSession, undefined),
                abandoned('session'),
              ),
            ),
          )
          started = time.monotonicTimeNanosUnsafe()
          const raw = Stream.interruptWhen(
            session.raw,
            Deferred.await(abandonedSession),
          )
          const reader = yield* Effect.forkIn(
            captureTranscript(raw, masker),
            attemptScope,
          )
          held.transcript = {
            bytes: Fiber.join(reader),
            missing: Effect.suspend(() =>
              notice('Could not store the raw transcript of this attempt.'),
            ),
          }
          if (session.ready) yield* restore(session.ready)
          if (discovery) yield* restore(Fiber.join(discovery))
          return { session, tools }
        }),
      )
      const remaining = (now: number) =>
        spec.timeLimitMs - beat(held, now).activeMs
      const session = yield* Effect.gen(function* () {
        // Active time already runs while the last setup batch awaits its receipt.
        yield* finishOutput
        const folder = adapter.skillsFolder ?? 'skills'
        for (const skill of spec.skills) {
          for (const path of [
            folder,
            skill.name,
            ...Object.keys(skill.files),
          ]) {
            const problem = pathFault(path)
            if (problem) return `Could not install skills: ${problem.message}`
          }
        }
        const encoder = new TextEncoder()
        for (const skill of spec.skills) {
          const root = `${sandbox.config}/${folder}/${skill.name}`
          for (const [path, text] of Object.entries(skill.files))
            yield* sandbox.writeFile(`${root}/${path}`, encoder.encode(text))
          paths.push(`${root}/SKILL.md`)
        }
        const actual =
          spec.policy && adapter.inspect
            ? yield* adapter.inspect(sandbox, model)
            : undefined
        if (recheck && !recheck()) return new RecoveryBlocked()
        if (spec.policy) {
          if (
            !actual ||
            spec.inventory?.qualification !== spec.policy.qualification ||
            actual.harness !== adapter.name ||
            !isDeepStrictEqual(actual.versions, spec.harness.versions) ||
            actual.model !== model ||
            actual.provider !== provider.name ||
            actual.placement !== spec.policy.placement ||
            !isDeepStrictEqual(actual.services, spec.qualifiedServices)
          )
            return 'The installed combination does not match the working tool qualification.'
        }
        // Time the wait, not the cleanup. Discovery can still finish while
        // the interrupted adapter is releasing its resources.
        const starting = yield* Effect.forkChild(
          Scope.provide(sessionScope)(start),
          { startImmediately: true },
        )
        const { session, tools } = yield* Effect.timeout(
          Fiber.join(starting),
          startMs,
        ).pipe(
          Effect.onExit((exit) => {
            if (began === undefined) return Effect.void
            // Capture both endpoints before either metric update can yield.
            const end = time.monotonicTimeNanosUnsafe()
            const missing =
              Option.getOrUndefined(Exit.findErrorOption(exit))?._tag ===
              'TimeoutError'
                ? 'timeout'
                : 'incomplete'
            const startup = recordDuration(
              'startup',
              started === undefined ? missing : 'success',
              (started ?? end) - began,
            )
            if (adapter.engineTools !== 'http') return startup
            return Effect.andThen(
              startup,
              recordDuration(
                'readiness',
                connected === undefined ? missing : 'success',
                (connected ?? end) - began,
              ),
            )
          }),
          Effect.ensuring(Fiber.interrupt(starting)),
        )
        if (!isDeepStrictEqual(session.inventory, spec.inventory))
          return 'The session did not confirm the selected working tools.'
        yield* append([yield* listedTools(masker, tools)])
        return session
      }).pipe(
        Effect.timeoutOrElse({
          duration: Math.max(0, remaining(time.currentTimeMillisUnsafe())),
          orElse: () => Effect.undefined,
        }),
        Effect.raceFirst(stop),
      )
      if (Deferred.isDoneUnsafe(held.stop))
        return { state: 'giveBack' } as const
      if (!session || remaining(time.currentTimeMillisUnsafe()) <= 0)
        return failed('budget_time')
      if (session instanceof RecoveryBlocked)
        return yield* fault(
          'Recovery could not be confirmed before session startup.',
          'setup_failed',
        )
      if (typeof session === 'string') return yield* fault(session)
      let sends = 0
      let recorded = 0
      // Either the receipt or the end of the delivered turn can arrive first.
      const recordReminder = (number: number) =>
        lock.withPermit(
          Effect.gen(function* () {
            if (recorded >= number) return
            recorded = number
            MutableList.appendAll(
              pending,
              harnessNotice(
                masker,
                'The turn ended without a result and without a question. Sent a reminder.',
              ),
            )
            if (pending.length >= defaults.runner.batchEvents) yield* flush
          }),
        )
      const timings = turnTimings(time, adapter.capabilities.injectMidTurn)
      const interruptSession = Effect.suspend(() => {
        timings.interrupt()
        return Effect.andThen(session.interrupt(), Effect.never)
      })
      // The reader can still see idle while the losing fiber finalizes.
      // End the samples in the timer, before cancellation starts.
      const interruptWithin =
        (ms: number) =>
        <A, E, R>(work: Effect.Effect<A, E, R>) =>
          Effect.raceFirst(
            Effect.asSome(work),
            Effect.as(
              Effect.andThen(Effect.sleep(ms), timings.interruptDeadline),
              Option.none(),
            ),
          )
      const send = (text: string) => {
        const number = ++sends
        const deliver = () => {
          const receipt = timings.send(expected)
          return Effect.tap(
            session.send(text, `${key}:message:${number}`),
            (way) => {
              if (way !== 'not_delivered') prompted = true
              return receipt(way)
            },
          )
        }
        // Check at dispatch, including a first prompt bundled with steering.
        return number === 1 && recheck
          ? Effect.gen(function* () {
              if (!recheck()) return yield* new RecoveryBlocked()
              return yield* deliver()
            })
          : deliver()
      }
      const prompt = spec.prompt + skillsSection(paths)
      const promptEnded = yield* Deferred.make<void>()
      let expected = 0
      let reason: FailureReason | undefined
      const warmMs =
        spec.environment.warmMs ??
        (provider.warmPeriod
          ? Duration.toMillis(provider.warmPeriod)
          : defaults.runner.warmMs)
      // The deadline runs independently of send, which can be queued behind
      // a silent turn. Only the current idle interval can end the attempt.
      const waits = yield* Queue.sliding<number>(1)
      let activeAtWait: number | undefined
      const takeRedirect = (now: number) => {
        kept = false
        resultUntil = Infinity
        reminder = undefined
        asked = undefined
        activeAtWait = undefined
        resume(now)
      }
      let warmUntil = 0
      let refusedComment = false
      let delivery:
        | {
            question: number | undefined
            startsTurn: boolean
            ended: Deferred.Deferred<'accepted' | 'withdraw'>
            received: Deferred.Deferred<'settled' | 'redirect'>
          }
        | undefined
      const expiry = Effect.gen(function* () {
        while (true) {
          const start = yield* Queue.take(waits)
          const left = warmUntil - (yield* Clock.currentTimeMillis)
          if (left > 0) yield* Effect.sleep(left)
          if (held.idle === start) {
            expired = 'warm'
            held.busy = 'closing'
            return { state: 'pause', reason: 'warm_period' } as const
          }
        }
      })
      const remind = Effect.fnUntraced(function* (number: number) {
        const received = timings.send(number)
        const message = resultReminder(spec.result)
        const id = `${key}:message:${++sends}`
        // At idle or forced close, retrieve the original decision without
        // holding the reader or the interrupt timer for a missing receipt.
        const recover = Effect.suspend(() => session.send(message, id)).pipe(
          Effect.flatMap(received),
          Effect.ignoreCause,
          Effect.interruptible,
          Effect.forkIn(sessionScope, { startImmediately: true }),
          Effect.asVoid,
        )
        // A comment must not overtake a queued reminder. Interrupt the
        // send and retrieve its original decision before counting a turn.
        const sending = yield* Effect.forkChild(
          Effect.raceFirst(
            session.send(message, id),
            Effect.as(Queue.take(held.wake), 'wake' as const),
          ).pipe(
            Effect.flatMap((way) =>
              way === 'wake' && !expired && !asked && !kept
                ? session.send(message, id)
                : Effect.succeed(way),
            ),
            Effect.timeoutOrElse({
              duration: defaults.runner.reminderMs,
              orElse: () => Effect.succeed('timeout' as const),
            }),
            // A question or result can cancel the send before the steering
            // loop checks the receipt. Settle its timing in the sender.
            Effect.onExit((exit) => {
              if (Exit.isFailure(exit))
                return Exit.hasInterrupts(exit)
                  ? received({ recover })
                  : Effect.void
              return received(
                exit.value === 'wake' || exit.value === 'timeout'
                  ? { recover }
                  : exit.value,
              )
            }),
          ),
          { startImmediately: true },
        )
        stopReminder = Fiber.interrupt(sending)
        yield* Fiber.await(sending)
        stopReminder = Effect.void
        if (
          !expired &&
          !asked &&
          !kept &&
          delivered < number &&
          reminder === number
        ) {
          const receipt = yield* Effect.result(Fiber.join(sending))
          if (Result.isFailure(receipt)) {
            yield* Deferred.fail(receiptFault, receipt.failure)
            return
          }
          if (receipt.success === 'not_delivered' && held.steering.length > 0) {
            reminder = 'due'
            return
          }
          if (
            receipt.success === 'not_delivered' ||
            receipt.success === 'timeout'
          ) {
            yield* Deferred.succeed(receiptFault, 'not_delivered')
            return
          }
          receivedAt = time.currentTimeMillisUnsafe()
          clock.sent(receivedAt)
          yield* recordReminder(number)
        }
      })
      let redirected: Deferred.Deferred<void> | undefined
      let pendingComment: number | undefined
      const refused = new Set<number>()
      let offered: readonly SteeringMessage[] = []
      held.offered = (messages) => {
        offered = messages
        // The queue omits a send awaiting its receipt. A removal also drops
        // it from the heartbeat, even if the send has not settled yet.
        const sending =
          pendingComment !== undefined &&
          messages.some((m) => m.id === pendingComment)
        if (
          !clock.active() ||
          asked ||
          kept ||
          held.steering.at(-1)?.kind === 'redirect' ||
          (!sending && held.steering[0]?.kind !== 'comment')
        )
          delete held.commentAt
        else
          held.commentAt ??=
            time.currentTimeMillisUnsafe() + defaults.runner.commentNoticeMs
      }
      let redirectWait: { id: number; deadline: number } | undefined
      const redirectTimeLeft = (id: number) => {
        const now = time.currentTimeMillisUnsafe()
        if (redirectWait?.id !== id)
          redirectWait = { id, deadline: now + defaults.runner.interruptMs }
        return Math.max(0, redirectWait.deadline - now)
      }
      // Once the harness is idle, only the engine may still owe a tool reply.
      const drainCalls = Effect.gen(function* () {
        if (clock.drained.isOpen()) return
        const start = time.currentTimeMillisUnsafe()
        while (!clock.drained.isOpen() && !foreground.isOpen())
          yield* Effect.raceFirst(clock.drained.await, foreground.await)
        if (redirectWait)
          redirectWait.deadline += time.currentTimeMillisUnsafe() - start
      })
      const failedStop = {
        state: 'redirectFailed',
        reason: adapter.capabilities.interrupt ? 'timeout' : 'unsupported',
      } as const
      let idleDuringDrain = false
      const stopTurn = Effect.gen(function* () {
        // The reader may already hold the end while it waits for a tool.
        const idle = idleDuringDrain
        if (!idle && !adapter.capabilities.interrupt) return false
        redirected = Deferred.makeUnsafe()
        redirecting.openUnsafe()
        if (idle) yield* Deferred.await(redirected)
        else
          yield* Effect.raceFirst(Deferred.await(redirected), interruptSession)
        redirecting.closeUnsafe()
        redirected = undefined
        return true
      })
      const stopBeforeDeadline = Effect.fnUntraced(function* (id: number) {
        const left = redirectTimeLeft(id)
        if (!left) return false
        const ended = yield* stopTurn.pipe(interruptWithin(left))
        return Option.isSome(ended) && ended.value
      })
      const waitForRedirect = Effect.gen(function* () {
        // Give a comment in the same offer its dispatch before the interrupt.
        if (held.steering.at(-1)?.kind === 'redirect') yield* Effect.yieldNow
        while (held.steering.at(-1)?.kind !== 'redirect')
          yield* Queue.take(held.wake)
        return 'redirect' as const
      })
      // A send can wait for the session. Keep reading events and renewing leases.
      const steer = Effect.gen(function* () {
        while (true) {
          const first = sends === 0
          if (commentState === 'redirect') {
            // Keep the send reservation while draining so a claim cannot
            // take the place between the comment and its replacement.
            yield* drainCalls
            // A restart during drain must not take any of the held comments.
            const next = held.steering.at(-1)
            if (foreground.isOpen() && next?.kind === 'redirect') {
              if (!(yield* stopBeforeDeadline(next.id))) return failedStop
              continue
            }
            if (held.busy === 'send') delete held.busy
            commentState = undefined
          } else if (!first) yield* Queue.take(held.wake)
          if (expired) return yield* Effect.never
          if (held.busy) continue
          const messages = held.steering
          const tail = messages.at(-1)
          const redirect = tail?.kind === 'redirect'
          // Hold comments while a tool may have committed a question or result.
          // Keep listening: a later redirect must interrupt before the reply.
          const hold = kept || !clock.drained.isOpen()
          if (!redirect && (kept || (hold && messages[0]?.kind === 'comment')))
            continue
          if (first) {
            clock.sent(time.currentTimeMillisUnsafe())
            // Only a plain prompt can release the next send on a turn end
            // alone. A steering receipt must also tell us how it arrived.
            if (!messages.length) {
              expected = 1
              const way = yield* Effect.raceFirst(
                send(prompt),
                Deferred.await(promptEnded),
              )
              if (way === 'not_delivered') return failed('could_not_run')
              continue
            }
          }
          if (reminder === 'due' && !messages.length) {
            if (asked) continue
            reminder = delivered + 1
            yield* remind(reminder)
            if (held.steering.length) yield* Queue.offer(held.wake, undefined)
            continue
          }
          const idle = idleUntil !== undefined || reminder === 'due'
          let count = 1
          if (first) count = messages.length
          else if (
            redirect &&
            (hold ||
              asked ||
              !clock.working() ||
              messages[0]?.kind === 'redirect' ||
              !adapter.capabilities.injectMidTurn)
          ) {
            if (
              held.idle !== undefined &&
              time.currentTimeMillisUnsafe() >= warmUntil
            )
              continue
            if (clock.working()) {
              callsPaused = true
              if (!(yield* stopBeforeDeadline(tail.id))) return failedStop
              yield* drainCalls
              // A heartbeat may have replaced the offer during the interrupt.
              yield* Queue.offer(held.wake, undefined)
              continue
            }
            count = messages.length
          } else if (asked !== undefined) {
            if (
              held.idle === undefined ||
              time.currentTimeMillisUnsafe() >= warmUntil
            )
              continue
            count = messages.findIndex((m) => m.lastQuestion === asked) + 1
          } else {
            if (messages[0]?.kind !== 'comment') continue
            if (idle) {
              count = messages.length
              reminder = undefined
              working()
              clock.sent(time.currentTimeMillisUnsafe())
            } else if (!adapter.capabilities.injectMidTurn) continue
          }
          const last = messages[count - 1]
          if (!last) continue
          if (last.kind === 'redirect') {
            if (
              lastIdle &&
              (lastIdle.background.length ||
                !adapter.capabilities.backgroundList)
            ) {
              MutableList.appendAll(
                pending,
                harnessNotice(
                  masker,
                  adapter.capabilities.backgroundList
                    ? `Still running after the redirect: ${lastIdle.background.join(', ')}.`
                    : 'The harness cannot list what is still running after the redirect.',
                ),
              )
            }
            sendingRedirect = true
            takeRedirect(time.currentTimeMillisUnsafe())
            working()
            clock.sent(time.currentTimeMillisUnsafe())
          }
          // A turn can end between choosing to inject and the harness taking
          // the comment. Count accepted messages, not keys of withdrawn sends.
          const previous = Math.max(
            expected,
            delivered,
            typeof reminder === 'number' ? reminder : 0,
          )
          expected = previous + 1
          const priorId = held.sent
          held.busy = 'send'
          held.sent = last.id
          const batch = messages.splice(0, count)
          // A settled refusal is behind the send cursor. Only carry it on a
          // redirect, and use the current offer so removals stay out.
          if (last.kind === 'redirect' && refused.size)
            batch.unshift(...offered.filter((m) => refused.has(m.id)))
          const texts = batch.map((m) => m.text)
          if (first) texts.unshift(prompt)
          delivery = {
            question: asked,
            startsTurn: first || idle || last.kind === 'redirect',
            ended: Deferred.makeUnsafe<'accepted' | 'withdraw'>(),
            received: Deferred.makeUnsafe<'settled' | 'redirect'>(),
          }
          const question = delivery.question
          if (!delivery.startsTurn && last.kind === 'comment')
            pendingComment = last.id
          const sending = send(texts.join('\n\n'))
          const confirm = (way: 'next_turn' | 'during_turn') => {
            sendingRedirect = false
            if (last.kind === 'redirect') refused.clear()
            for (const { id, kind } of batch) {
              if (kind === 'redirect') held.redirects.add(id)
              held.confirmed.push({ id, way })
            }
          }
          refusedComment = false
          const initial = Effect.raceFirst(
            Effect.map(sending, (way) => {
              // Record acceptance before the race interrupts its timer.
              pendingComment = undefined
              if (held.steering[0]?.kind !== 'comment') delete held.commentAt
              if (way === 'not_delivered') {
                refusedComment = question === undefined
                expected = previous
                return way
              }
              confirm(way)
              if (question === undefined || asked !== question) return way
              const now = time.currentTimeMillisUnsafe()
              if (held.idle !== undefined) clock.sent(now)
              resume(now)
              asked = undefined
              activeAtWait = undefined
              return way
            }),
            Effect.flatMap(Deferred.await(delivery.ended), (end) =>
              end === 'withdraw'
                ? Effect.succeed(end)
                : Effect.as(
                    Effect.sleep(defaults.runner.reminderMs),
                    'missing' as const,
                  ),
            ),
          )
          const receipt = Effect.gen(function* () {
            const result = yield* initial
            if (result !== 'withdraw') return result
            // Withdrawal requests cancellation. The original key still owns
            // the decision, and retrieval is part of the pending send.
            const answer = yield* Effect.timeoutOption(
              sending,
              defaults.runner.reminderMs,
            )
            if (Option.isNone(answer)) return 'missing' as const
            if (answer.value === 'not_delivered') return 'withdrawn' as const
            confirm(answer.value)
            return answer.value
          })
          let way: Effect.Success<typeof receipt>
          if (last.kind === 'comment') {
            commentState = 'pending'
            if (idle) foreground.closeUnsafe()
            // Dispatch alone does not prove the first turn has started.
            else if (!first) foreground.openUnsafe()
            // Race only the join. Cancelling the send would withdraw a comment
            // whose insertion the harness has not yet decided.
            const pending = yield* Effect.forkChild(receipt, {
              startImmediately: true,
            })
            const result = yield* Effect.raceFirst(
              Fiber.join(pending),
              waitForRedirect,
            )
            const next = held.steering.at(-1)
            if (result === 'redirect' || next?.kind === 'redirect') {
              commentState = 'redirect'
              callsPaused = true
              const now = time.currentTimeMillisUnsafe()
              takeRedirect(now)
              // A reader waiting on the old result must keep reading ends
              // while the redirect takes responsibility for the receipt.
              Deferred.doneUnsafe(delivery.received, Effect.succeed('redirect'))
              const settled = yield* Effect.gen(function* () {
                while (!pending.pollUnsafe() || foreground.isOpen()) {
                  if (foreground.isOpen()) {
                    // A tool can call back inline as the adapter starts the
                    // first turn. Let it register the turn before stopping it.
                    if (first) {
                      yield* Effect.yieldNow
                      if (!foreground.isOpen()) continue
                    }
                    if (!(yield* stopTurn)) return 'uncertain' as const
                  } else {
                    yield* Effect.raceFirst(
                      Fiber.await(pending),
                      foreground.await,
                    )
                  }
                }
                const outcome = yield* Fiber.join(pending)
                // A receipt can precede activity even for a silent restart.
                // Only an end counting that insertion proves it stopped.
                if (outcome === 'next_turn' || outcome === 'during_turn') {
                  yield* Effect.yieldNow
                  if (delivered < expected && !(yield* stopTurn))
                    return 'uncertain' as const
                }
                if (!foreground.isOpen()) clock.idle()
                return outcome
              }).pipe(
                interruptWithin(
                  next?.kind === 'redirect'
                    ? redirectTimeLeft(next.id)
                    : defaults.runner.interruptMs,
                ),
              )
              if (Option.isNone(settled))
                return redirected ? failedStop : unsettledComment
              if (settled.value === 'uncertain') return failedStop
              if (settled.value === 'missing') return unsettledComment
              way =
                !first && settled.value === 'not_delivered'
                  ? 'withdrawn'
                  : settled.value
            } else {
              commentState = undefined
              way = result
            }
          } else if (last.kind === 'redirect') {
            const left = redirectTimeLeft(last.id)
            if (!left) return unsettledRedirect
            callsPaused = false
            const answer = yield* Effect.timeoutOption(receipt, left)
            if (Option.isNone(answer)) return unsettledRedirect
            way = answer.value
          } else way = yield* receipt
          if (way === 'missing' && !expired) return failed('could_not_run')
          if (way === 'withdrawn') {
            refusedComment = false
            expected = previous
            held.sent = priorId
            if (last.kind === 'redirect') {
              // Removal can let a question withdraw this redirect. Rebuild
              // from the next heartbeat instead of retrying removed text.
              sendingRedirect = false
              held.steering = []
            } else held.steering.unshift(...batch)
          }
          if (way === 'not_delivered' && delivery.startsTurn && !expired)
            return failed('could_not_run')
          if (way === 'not_delivered' && last.kind === 'comment')
            refused.add(last.id)
          if (commentState !== 'redirect')
            yield* Deferred.succeed(delivery.received, 'settled')
          delivery = undefined
          if (commentState === 'redirect') continue
          // Warm expiry can close the attempt while the receipt is in flight.
          if (held.busy === 'send') delete held.busy
          if (held.steering.length || reminder === 'due')
            yield* Queue.offer(held.wake, undefined)
        }
      }).pipe(
        Effect.catchTag('RecoveryBlocked', () =>
          fault(
            'Recovery could not be confirmed before the first prompt.',
            'setup_failed',
          ),
        ),
      )
      // Keep closed executions too: a repeated start cannot reopen one.
      const children = new Map<number, number | null>()
      const selected = new Set(spec.inventory?.slots)
      const engineTools = new Set(catalogue().map((tool) => tool.name))
      const handle = (event: HarnessEvent) =>
        Effect.gen(function* () {
          // Remember the violation before recording the call can yield to a
          // redirect or a deadline. Neither can make the session valid again.
          if (event.type === 'permission' || event.type === 'tool_call') {
            const { source } = event
            if (
              source !== undefined &&
              (source === 'prohibited' ||
                (typeof source === 'number'
                  ? !selected.has(source)
                  : source.server !== 'nigel' || !engineTools.has(source.tool)))
            )
              prohibited = true
          }
          const stoppedForRedirect =
            event.type === 'turn_end' &&
            (event.reason === 'cancelled' || event.reason === 'end')
          if (event.type === 'turn_end') {
            // Publish the end and its insertion count together before yielding.
            delivered = event.delivered
            foreground.closeUnsafe()
            const previous = lastIdle
            lastIdle = event
            // An idle harness may have stopped listening for a tool reply.
            // Keep the end available to a concurrent interrupt or redirect.
            idleDuringDrain = stoppedForRedirect && delivered >= expected
            yield* timings.finish('success', delivered)
            while (
              !clock.drained.isOpen() &&
              !interrupting() &&
              !redirected &&
              commentState !== 'redirect'
            )
              yield* Effect.raceAllFirst([
                clock.drained.await,
                Deferred.await(closing),
                redirecting.await,
              ])
            idleDuringDrain = false
            if (interrupting()) {
              reason = 'budget_time'
              return false
            }
            if (
              (redirected || commentState === 'redirect') &&
              stoppedForRedirect
            ) {
              clock.idle()
              if (redirected) Deferred.doneUnsafe(redirected, Effect.void)
              return true
            }
            // A send can still be waiting for insertion when idle repeats.
            if (
              previous?.delivered === event.delivered &&
              previous.reason === event.reason
            ) {
              // A pending send still has a silence clock, unlike an idle wait.
              if (clock.working() && !(yield* clock.activity(event))) {
                reason = 'harness_silent'
                return false
              }
              // An empty list can release the reminder, but ends no new turn.
              if (
                idleUntil !== undefined &&
                adapter.capabilities.backgroundList &&
                !event.background.length
              )
                idleUntil = time.currentTimeMillisUnsafe()
              return true
            }
          } else if (resumesWork(event)) {
            lastIdle = undefined
            foreground.openUnsafe()
            if (event.type === 'message' && event.text.length)
              timings.output(delivered)
          }
          if (
            event.type === 'turn_end' &&
            event.reason === 'end' &&
            !kept &&
            !asked &&
            typeof reminder === 'number' &&
            event.delivered < reminder
          ) {
            clock.idle(receivedAt)
            return true
          }
          if (!(yield* clock.activity(event))) {
            reason = 'harness_silent'
            return false
          }
          const now = yield* Clock.currentTimeMillis
          if (event.type === 'sub_agent') {
            const { execution, status } = event
            const start = children.get(execution)
            if (start === null || (status === 'started' && start !== undefined))
              return true
            if (
              !spec.delegation ||
              !Number.isSafeInteger(execution) ||
              execution < 1 ||
              (status === 'started'
                ? event.parent !== null && !children.has(event.parent)
                : start === undefined)
            ) {
              return yield* new HarnessError({
                reason: 'protocol',
                message: 'Unexpected sub-agent execution or missing launch.',
                cause: undefined,
              })
            }
            children.set(execution, status === 'started' ? now : null)
            yield* enqueue([
              subAgentEvent(masker, event, Math.max(0, now - (start ?? now))),
            ])
            return true
          }
          if (resumesWork(event)) {
            working()
            resume(now)
          }
          if (event.type === 'turn_end') {
            pendingComment = undefined
            clock.idle()
            if (delivered > 0) Deferred.doneUnsafe(promptEnded, Effect.void)
            if (typeof reminder === 'number' && event.delivered >= reminder) {
              yield* recordReminder(reminder)
              yield* stopReminder
            }
            if (
              event.reason === 'end' &&
              !kept &&
              !asked &&
              delivered < expected
            ) {
              if (delivery) delivery.startsTurn = true
              reminder = undefined
              clock.sent(now)
              return true
            }
            // A prompted end proves the message arrived. Only a terminal end
            // waits for its delivery method; a restart may already be working.
            if (
              delivery &&
              delivered < expected &&
              delivery.question === undefined &&
              (asked || kept)
            ) {
              yield* Deferred.succeed(delivery.ended, 'withdraw')
            } else if (delivery && !event.unprompted) {
              const { question, ended } = delivery
              if (asked === question) {
                asked = undefined
                activeAtWait = undefined
              }
              yield* Deferred.succeed(ended, 'accepted')
            }
            if (kept || event.reason !== 'end') {
              const pending = delivery
              if (pending && (yield* Deferred.isDone(pending.ended))) {
                const owner = yield* Deferred.await(pending.received)
                if (owner === 'redirect' && stoppedForRedirect) return true
              }
              reason =
                event.reason === 'end' ? 'no_result' : stopped[event.reason]
              return false
            }
            if (asked) {
              reminder = undefined
              held.idle = now
              // Empty restarts cannot buy another idle interval at no cost.
              const active = beat(held, now).activeMs
              if (activeAtWait === undefined || active > activeAtWait) {
                activeAtWait = active
                warmUntil = now + warmMs
              }
            } else {
              // A refusal can arrive before the end that made the session
              // idle. Retry instead of sending a reminder in its place.
              if (refusedComment) {
                reason = 'could_not_run'
                return false
              }
              const background =
                !adapter.capabilities.backgroundList ||
                event.background.length > 0
              const steering = held.steering.length > 0
              if (!background && !steering && reminder !== undefined) {
                if (
                  delivery &&
                  (yield* Deferred.await(delivery.received)) === 'redirect'
                )
                  return true
                reason = 'no_result'
                return false
              }
              idleUntil =
                now + (background ? defaults.runner.backgroundIdleMs : 0)
              if (steering) yield* Queue.offer(held.wake, undefined)
              return true
            }
            yield* lock.withPermit(flush)
            if (held.idle === now) yield* Queue.offer(waits, now)
            yield* Queue.offer(held.wake, undefined)
            return true
          }
          if (event.type === 'tool_call') {
            const { id, kind, title, status, subAgent } = event
            const call = toolCall(masker, {
              id,
              kind,
              title,
              status,
              ...(subAgent !== undefined && { sub_agent: subAgent }),
            })
            clock.call(id, call)
            yield* enqueue([call])
          }
          if (prohibited) {
            reason = 'harness_protocol'
            return false
          }
          if (event.type === 'tool_call') return true
          if (event.type === 'permission') {
            const { kind, subject, title } = event
            const ambiguous =
              spec.inventory !== undefined && event.source === undefined
            const index = ambiguous
              ? -1
              : spec.permissions.findIndex(
                  (rule) =>
                    (rule.kind === '*' || rule.kind === kind) &&
                    (rule.workspace
                      ? subject === rule.match ||
                        subject === `${sandbox.workspace}/${rule.match}`
                      : matches(rule.match, subject)),
                )
            const decision =
              !ambiguous &&
              (index < 0 || spec.permissions[index]?.decision === 'allow')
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
            // Keep reading through the cancelled turn even if its reply stalls.
            if (!interrupting() && !redirecting.isOpen())
              yield* Effect.raceAllFirst([
                session.decidePermission(event.id, decision),
                redirecting.await,
                Deferred.await(closing),
              ])
          } else yield* enqueue(sessionEvents(masker, event))
          return true
        })
      const tick = lock.withPermit(
        Effect.gen(function* () {
          const state = yield* clock.check
          if (state === 'failed') return true
          if (
            held.commentAt !== undefined &&
            time.currentTimeMillisUnsafe() >= held.commentAt
          ) {
            held.commentAt = Infinity
            if (!expired && !asked && !kept && clock.active()) {
              const title = clock.blocker()
              const work =
                title && title !== '…'
                  ? ` while the agent works on “${title}”`
                  : ''
              MutableList.appendAll(
                pending,
                harnessNotice(
                  masker,
                  `Comment delivery is pending${work}. An owner can redirect to interrupt the current work.`,
                ),
              )
            }
          }
          if (state === 'warn') {
            MutableList.appendAll(
              pending,
              harnessNotice(
                masker,
                `The agent is working but the harness has sent nothing for ${silenceNoticeMs / 60000} min.`,
              ),
            )
          }
          yield* flush
          return false
        }),
      )
      const watch = Effect.gen(function* () {
        while (true) {
          yield* clock.wait
          if (yield* tick) return failed('harness_silent')
        }
      })
      const runTurn = Effect.gen(function* () {
        const pull = yield* Stream.toPull(session.events)
        // Drain ready events before accepting a fault from a late receipt.
        const awaitingReceipt = () =>
          typeof reminder === 'number' &&
          delivered < reminder &&
          !kept &&
          !asked
        const nextEvents = Effect.gen(function* () {
          if (idleUntil === undefined) {
            if (!awaitingReceipt()) return yield* pull
            return yield* Effect.raceFirst(pull, Deferred.await(receiptFault))
          }
          const remaining = idleUntil - time.currentTimeMillisUnsafe()
          // Race the wait, not the read. The same stream carries the reply.
          const reading = yield* Effect.forkChild(pull, {
            startImmediately: true,
          })
          if (remaining > 0) {
            const events = yield* Effect.raceFirst(
              Effect.asSome(Fiber.join(reading)),
              Effect.as(Effect.sleep(remaining), Option.none()),
            )
            if (Option.isSome(events)) return events.value
          }
          yield* lock.withPermit(flush)
          // Work may have resumed while the last batch awaited its receipt.
          if (idleUntil === undefined || reading.pollUnsafe())
            return yield* Fiber.join(reading)
          if (held.steering.length) {
            yield* Queue.offer(held.wake, undefined)
            return yield* Fiber.join(reading)
          }
          idleUntil = undefined
          if (reminder !== undefined) {
            reason = 'no_result'
            return
          }
          reminder = 'due'
          receiptFault = Deferred.makeUnsafe()
          receivedAt = undefined
          yield* Queue.offer(held.wake, undefined)
          return yield* Effect.raceFirst(
            Fiber.join(reading),
            Deferred.await(receiptFault),
          )
        })
        while (!reason) {
          const batch = yield* Pull.catchDone(nextEvents, () => Effect.void)
          if (batch === 'not_delivered')
            return yield* lock.withPermit(
              Effect.andThen(
                flush,
                fault('The harness did not take the reminder.'),
              ),
            )
          if (!batch) break
          for (const event of batch) if (!(yield* handle(event))) break
        }
        if (!reason)
          return yield* new HarnessError({
            reason: 'protocol',
            message: 'The event stream closed before the turn ended.',
            cause: undefined,
          })
        return failed(reason)
      })
      const limit = Effect.gen(function* () {
        while (true) {
          const now = time.currentTimeMillisUnsafe()
          const budget = remaining(now)
          const work = resultUntil - now
          if (budget <= 0 || work <= 0) {
            afterResult = work <= budget
            break
          }
          // Waiting can only move the budget later. Wake sooner on a result
          // or when work resumes after the original deadline.
          if (held.idle !== undefined) yield* Queue.take(changed)
          else
            yield* Effect.timeoutOption(
              Queue.take(changed),
              Math.min(budget, work),
            )
        }
      })
      const interrupt = Effect.gen(function* () {
        expired = yield* Effect.raceFirst(
          Effect.as(limit, 'limit' as const),
          Effect.as(stop, 'stop' as const),
        )
        // The silence clock starts before the first send has a receipt.
        const working = clock.working() && (expired === 'limit' || prompted)
        closeBeforeDrain =
          expired === 'limit' || (working && !adapter.capabilities.interrupt)
        clock.idle()
        yield* Deferred.succeed(closing, undefined)
        if (working && adapter.capabilities.interrupt) {
          // Keep the event reader running. Its turn end wins the race even
          // when the adapter has not acknowledged the interrupt yet.
          yield* interruptSession.pipe(
            interruptWithin(defaults.runner.interruptMs),
          )
          forced = true
        }
        return failed('budget_time')
      })
      // A pending receipt says nothing about the end of a turn we interrupted.
      return yield* Effect.raceAllFirst([
        Effect.flatMap(Effect.raceFirst(stop, steer), (outcome) =>
          outcome ? Effect.succeed(outcome) : Effect.never,
        ),
        runTurn,
        expiry,
        // A restart may have submitted a result whose reply is still in flight.
        Effect.andThen(
          Effect.andThen(Deferred.await(held.place), clock.drained.await),
          lock.withPermit(
            Effect.succeed({ state: 'pause', reason: 'place' } as const),
          ),
        ),
        watch,
        interrupt,
      ]).pipe(
        Effect.onExit((exit) => {
          if (
            Exit.isSuccess(exit) &&
            exit.value.state === 'failed' &&
            exit.value.reason === 'harness_silent'
          )
            return timings.finish('timeout')
          const forcedClose =
            forced ||
            (interrupting() && !adapter.capabilities.interrupt) ||
            (Exit.isSuccess(exit) && exit.value.state === 'redirectFailed')
          return timings.finish(forcedClose ? 'forced' : 'incomplete')
        }),
      )
    })
    // Subscribe before spawning. Give an already signalled loss priority over
    // the command exit or harness fault it caused.
    const result = yield* Effect.raceFirst(
      Effect.map(
        sandbox.ended,
        (end) => actionEnd ?? { state: 'lost' as const, end },
      ),
      Effect.ensuring(drive, Effect.yieldNow),
    ).pipe(
      Effect.catchTag(
        ['HarnessError', 'SandboxError', 'SandboxFileError'],
        (error) =>
          Effect.sync(() => {
            // Either the send or the event reader can report a lost session first.
            if (error._tag === 'HarnessError' && !expired) {
              if (
                commentState === 'redirect' ||
                (commentState === 'pending' &&
                  held.steering.at(-1)?.kind === 'redirect')
              )
                return unsettledComment
              if (sendingRedirect || held.steering.at(-1)?.kind === 'redirect')
                return unsettledRedirect
            }
            return error
          }),
      ),
    )
    held.busy = 'closing'
    // A lost sandbox cannot answer a tool that still holds the permit.
    yield* Deferred.succeed(closing, undefined)
    // A missing batch receipt must not keep the harness alive past its limit.
    if (closeBeforeDrain || forced) {
      yield* Scope.close(sessionScope, Exit.void)
      yield* finishOutput
    } else if ('state' in result && result.state === 'redirectFailed') {
      // Send held events first, but do not wait for a receipt to end the turn.
      const sending = yield* Effect.forkChild(finishOutput, {
        startImmediately: true,
      })
      yield* Scope.close(sessionScope, Exit.void)
      yield* Fiber.join(sending)
    } else yield* finishOutput
    // A submission may have committed before the interrupt cancelled its
    // caller. Reuse its original id to get the same reply.
    if (
      !prohibited &&
      interrupting() &&
      submission &&
      (yield* api.callTool(submission)).ok
    )
      kept = true
    const omitted = messages - defaults.runs.messages
    if (omitted > 0)
      yield* notice(
        `Left out ${omitted} agent messages and tool calls above the limit of the attempt.`,
      )
    if (resultNotice !== undefined) yield* notice(resultNotice)
    if (prohibited) {
      yield* notice('The harness reported a prohibited tool or server.')
      return { state: 'prohibited' } as const
    }
    // The redirect dropped the kept result, so its files cannot be published.
    if ('state' in result && result.state === 'redirectFailed') return result
    const paths = claim.declaredFiles
    const success = kept
      ? { state: 'succeeded' as const }
      : 'state' in result && result.state === 'succeeded'
        ? result
        : undefined
    if (paths && success) {
      // Stop the writer before reading its files. The attempt owns the
      // publication permit through the report, beyond sandbox cleanup.
      yield* Scope.close(sessionScope, Exit.void)
      const remaining =
        claim.timeLimitMs - beat(held, yield* Clock.currentTimeMillis).activeMs
      const transfer = Scope.provide(attemptScope)(declared(paths))
      const report =
        remaining <= 0
          ? undefined
          : yield* Effect.raceFirst(
              stop,
              transfer.pipe(
                Effect.timeoutOrElse({
                  duration: remaining,
                  orElse: () => Effect.undefined,
                }),
              ),
            )
      if (!report) {
        // Giving back a completed action would run its command again.
        if (Deferred.isDoneUnsafe(held.stop)) return success
        return failed(claim.kind === 'action' ? 'timeout' : 'budget_time')
      }
      for (const message of report.notices) yield* notice(message)
      return { ...success, files: report.files }
    }
    if ('_tag' in result) {
      if (
        result._tag === 'SandboxFileError' ||
        (result._tag === 'SandboxError' && result.reason !== 'ended')
      )
        return yield* fault(`Could not install skills: ${result.message}`)
      if (result._tag === 'SandboxError')
        return yield* fault(`Sandbox ended: ${result.message}`, lossReason)
      return yield* fault(
        `Harness: ${result.message}`,
        result.reason === 'protocol' ? 'harness_protocol' : 'could_not_run',
      )
    }
    if (result.state === 'lost')
      return yield* fault(
        `Sandbox ended: ${result.end.reason}. ${result.end.detail ?? ''}`,
        lossReason,
      )
    return result
  })
  const outcome = yield* Effect.scoped(work).pipe(
    Effect.catchTags({
      TimeoutError: () =>
        fault(
          `Harness did not start and connect within ${startMs / 60000} min.`,
        ),
      MissingPlugin: (error) => fault(error.message),
      SandboxError: (error) =>
        fault(`Could not create sandbox: ${error.message}`),
      HarnessStartError: (error) => {
        switch (error.reason) {
          case 'mode_not_confirmed':
            return fault(
              `Permission mode requested: ${error.requestedMode ?? 'unknown'}, found: ${error.foundMode ?? 'none'}. ${error.message}`,
            )
          case 'not_started':
            return fault(error.message)
          case 'protocol':
            return fault(error.message, 'harness_protocol')
          default:
            return fault(error.message, error.reason)
        }
      },
    }),
  )
  // A forced close can still leave files to publish. Only notices remain now.
  if (
    forced ||
    (outcome.state === 'redirectFailed' && outcome.reason === 'timeout')
  )
    held.stopped = yield* Clock.currentTimeMillis
  if (afterResult)
    yield* notice('The agent worked on after its result and was stopped.')
  const forcedEnd =
    'The turn did not end after the interrupt. The runner ended the harness process.'
  // The redirect can win the race before the limit fiber records expiry.
  const budgetExpired =
    outcome.state === 'redirectFailed' &&
    beat(held, yield* Clock.currentTimeMillis).activeMs >= claim.timeLimitMs
  if (outcome.state === 'redirectFailed') {
    const reason =
      outcome.reason === 'comment'
        ? 'The runner could not settle the pending comment and interrupt.'
        : outcome.reason === 'redirect'
          ? 'The harness did not confirm the redirect.'
          : outcome.reason === 'timeout'
            ? forcedEnd
            : 'The harness cannot be interrupted.'
    yield* notice(
      budgetExpired
        ? reason
        : `${reason} The run starts again with the redirect unless it has reached a limit.`,
    )
  } else if (forced) yield* notice(forcedEnd)
  for (const name of cleanup)
    yield* notice(`Gave up waiting for ${name} cleanup.`)
  if (outcome.state === 'prohibited') return outcome
  if (outcome.state === 'redirectFailed')
    return budgetExpired ? failed('budget_time') : ('giveBack' as const)
  if (kept)
    return outcome.state === 'succeeded'
      ? outcome
      : ({ state: 'succeeded' } as const)
  if (expired === 'stop' && forced) return failed('interrupt_timeout')
  if (expired === 'stop' || outcome.state === 'giveBack')
    return 'giveBack' as const
  // A failure while stopping still gets its notice, but cannot buy a retry.
  if (expired === 'limit') return failed('budget_time')
  return outcome.state === 'pause' ? outcome.reason : outcome
})

// A lost answer can leave the attempt over already. Confirm with the same
// active time even when the report took several tries.
export function reportAttempt(
  api: RunnerApi['Service'],
  attempt: AttemptOver,
  outcome: ReportedOutcome | 'giveBack' | 'confirm' | 'warm_period' | 'place',
  events: ReturnType<typeof attemptEvents>,
) {
  if (outcome === 'confirm') return api.confirm(attempt)
  const report =
    outcome === 'giveBack'
      ? api.giveBack(attempt)
      : typeof outcome === 'string'
        ? api
            .pause({ ...attempt, reason: outcome })
            .pipe(
              Effect.catchTag('PauseRefusedError', () => api.giveBack(attempt)),
            )
        : api.end({ ...attempt, outcome })
  return Effect.catchTag(
    Effect.andThen(events.finishOutput, report),
    'AttemptRefusedError',
    () => api.confirm(attempt),
  )
}

export class UnsupportedRecovery extends Schema.TaggedError<UnsupportedRecovery>()(
  'UnsupportedRecovery',
  { provider: Schema.String, message: Schema.String },
) {}

export const startRunner = Effect.fn('startRunner')(function* (
  runner: string,
  environment: BaseEnvironment,
  places: number = defaults.runner.places,
  initialized: Effect.Effect<void> = Effect.void,
) {
  const api = yield* RunnerApi
  const transcripts = yield* Transcripts
  const admission = yield* Admission
  const registry = yield* SandboxProviders
  const { providers } = registry
  for (const provider of providers) {
    if (
      admission.recovery.policy === 'verified' &&
      (yield* registry.get(provider)).recoveryCoverage !== 'complete'
    )
      return yield* new UnsupportedRecovery({
        provider,
        message: `Verified recovery requires complete execution coverage from ${provider}.`,
      })
  }
  const { harnesses, subAgents } = yield* HarnessAdapters
  const held = new Set<Held>()
  const stopping = yield* Deferred.make<void>()
  const claiming = yield* Semaphore.make(1)
  const heartbeat = Effect.gen(function* () {
    if (!held.size) return
    const now = yield* Clock.currentTimeMillis
    const sent = Array.from(held)
    const done = Deferred.makeUnsafe<void>()
    const attempts = sent.map((one) => {
      // A stopped attempt owns its last confirmations but still needs renewals.
      const confirmed = one.stopped === undefined ? one.confirmed.slice() : []
      if (confirmed.length) one.confirming = done
      return { ...beat(one, now), confirmed }
    })
    const replies = yield* api.heartbeat({ attempts }).pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          for (const [index, one] of sent.entries()) {
            if (one.confirming !== done) continue
            if (exit._tag === 'Success')
              one.confirmed.splice(0, attempts[index]?.confirmed.length ?? 0)
            delete one.confirming
          }
          Deferred.doneUnsafe(done, Effect.void)
        }),
      ),
    )
    for (const reply of replies) {
      const index = sent.findIndex(
        (h) => h.run === reply.run && h.attempt === reply.attempt,
      )
      const one = sent[index]
      if (!one) continue
      if (!reply.alive) yield* Deferred.succeed(one.ended, undefined)
      else {
        one.steering = []
        for (const message of reply.steering) {
          if (
            one.redirects.has(message.id) &&
            !one.confirmed.some((c) => c.id === message.id)
          )
            one.confirmed.push({ id: message.id, way: 'next_turn' })
          if (message.id <= one.sent) continue
          one.steering.push(message)
          if (message.kind === 'redirect') break
        }
        one.offered?.(reply.steering)
        if (one.steering.length) yield* Queue.offer(one.wake, undefined)
      }
    }
  })
  // Both leases need a heartbeat. Count their shared place once, even
  // if the replacement is cancelled before its predecessor closes.
  const occupiedPlaces = () =>
    Array.from(held).filter(
      (one) =>
        !Deferred.isDoneUnsafe(one.released) &&
        (!one.predecessor || Deferred.isDoneUnsafe(one.predecessor)),
    )
  const claim = Effect.gen(function* () {
    if (Deferred.isDoneUnsafe(stopping)) return
    let chosen: Held | undefined
    const occupied = occupiedPlaces()
    if (occupied.length >= places) {
      for (const one of occupied) {
        if (
          !one.busy &&
          one.idle !== undefined &&
          one.idle < (chosen?.idle ?? Infinity)
        )
          chosen = one
      }
      if (!chosen) return
      chosen.busy = 'claim'
    }
    const claimed = yield* api
      .claim({ runner, providers, harnesses, subAgents })
      .pipe(Effect.catchTag('NoAnswerError', () => Effect.void))
    // Shutdown already stops the reserved session. A late reply needs no place.
    if (Deferred.isDoneUnsafe(stopping)) chosen = undefined
    if (!claimed) {
      if (chosen?.busy === 'claim') {
        delete chosen.busy
        yield* Queue.offer(chosen.wake, undefined)
      }
      return
    }
    const { run, attempt } = claimed
    const events = attemptEvents(api, run, attempt)
    const one: Held = {
      task: claimed.task,
      run,
      attempt,
      restoredMs: 0,
      stop: stopping,
      done: yield* Deferred.make<void>(),
      ended: yield* Deferred.make<void>(),
      place: yield* Deferred.make<void>(),
      ...(chosen && { predecessor: chosen.released }),
      released: yield* Deferred.make<void>(),
      wake: yield* Queue.sliding<void>(1),
      steering: [],
      sent: 0,
      redirects: new Set(),
      confirmed: [],
    }
    // Renew the new lease even while the previous sandbox is closing.
    held.add(one)
    if (chosen) {
      chosen.busy = 'closing'
      yield* Deferred.succeed(chosen.place, undefined)
    }
    yield* Effect.gen(function* () {
      const start = one.predecessor
        ? Effect.raceFirst(
            Deferred.await(one.predecessor),
            Deferred.await(stopping),
          )
        : Effect.void
      let outcome = yield* Effect.raceFirst(
        Effect.andThen(start, attemptWork(one, claimed, environment, events)),
        Deferred.await(one.ended),
      ).pipe(Effect.catchTag('AttemptRefusedError', () => Effect.void))
      if (Deferred.isDoneUnsafe(one.ended)) outcome = undefined
      one.stopped ??= yield* Clock.currentTimeMillis
      // Only a success report after cleanup may overlap the next run.
      if (
        !one.cleanupTimedOut &&
        outcome &&
        typeof outcome !== 'string' &&
        outcome.state === 'succeeded'
      )
        yield* Deferred.succeed(one.released, undefined)
      const report = beat(one, one.stopped)
      const remove = transcripts.delete({ run, attempt }).pipe(
        Effect.catch(() =>
          Effect.logError('Could not delete raw transcript', {
            run,
            attempt,
          }),
        ),
      )
      if (one.transcript) {
        const { missing, bytes } = one.transcript
        delete one.transcript
        if (
          yield* Effect.isFailure(
            transcripts.put({ run, attempt }, yield* bytes),
          )
        ) {
          yield* remove
          if (outcome) {
            const sent = yield* Effect.result(missing)
            if (Result.isFailure(sent)) {
              if (sent.failure._tag !== 'AttemptRefusedError')
                return yield* sent.failure
              outcome = undefined
            }
          }
        }
      }
      // A short turn can end before the next scheduled heartbeat.
      if (outcome && one.confirming) yield* Deferred.await(one.confirming)
      if (outcome && one.confirmed.length) {
        const [reply] = yield* api.heartbeat({
          attempts: [{ ...report, confirmed: one.confirmed.slice() }],
        })
        if (!reply?.alive) outcome = undefined
      }
      const reply = yield* reportAttempt(
        api,
        one.cleanupTimedOut ? { ...report, pending: 'both' } : report,
        outcome ?? 'confirm',
        events,
      )
      if (reply && 'keep' in reply && !reply.keep) yield* remove
    }).pipe(
      Effect.scoped,
      Effect.catch((fault) =>
        Effect.logError('An attempt stopped before its report', {
          run,
          attempt,
          fault: fault._tag,
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          admission.close(run, attempt)
          // Count the replacement before removing the attempt it replaces.
          Deferred.doneUnsafe(one.released, Effect.void)
          held.delete(one)
          Deferred.doneUnsafe(one.done, Effect.void)
        }),
      ),
      Effect.forkChild,
    )
  })
  const blobs = yield* Blobs
  const recovery = yield* Effect.forkScoped(
    Effect.andThen(
      initialized,
      Effect.repeat(
        blobs.recover(yield* FileActions),
        Schedule.spaced(defaults.runner.recoverMs),
      ),
    ),
  )
  const beats = yield* Effect.forkScoped(
    Effect.andThen(
      initialized,
      Effect.repeat(heartbeat, Schedule.fixed(defaults.runner.heartbeatMs)),
    ),
  )
  const claims = yield* Effect.forkScoped(
    Effect.andThen(
      initialized,
      Effect.repeat(
        claiming.withPermit(claim),
        Schedule.fixed(defaults.runner.claimMs),
      ),
    ),
  )
  const stop = Effect.gen(function* () {
    yield* Deferred.succeed(stopping, undefined)
    // A claim in flight may already own a lease. Join its report too.
    yield* claiming.withPermit(Effect.void)
    for (const one of held) yield* Deferred.await(one.done)
    yield* Fiber.interrupt(claims)
    yield* Fiber.interrupt(beats)
    yield* Fiber.interrupt(recovery)
  })
  return { stop, full: () => occupiedPlaces().length >= places }
})
