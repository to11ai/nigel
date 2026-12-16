import { Cause, Effect, Exit, Option, Schema, Stream } from 'effect'
import type { ActivityPage, ConditionReads } from '../api/contract.ts'
import { Actor } from '../store/event.ts'
import { eventTypeOf } from '../store/event-types.ts'
import { isObject, isRemovalMark } from '../store/structure.ts'
import { activity } from '../store/thread.ts'
import { configuredClient, readFault } from './client.ts'
import type { parse } from './commands.ts'
import { jsonLine, type renderer, summary } from './render.ts'
import type { CliIo } from './run.ts'
import { snapshot, taskSummary } from './show.ts'

type Evidence = (typeof ActivityPage.Type.events)[number]
type Style = ReturnType<typeof renderer>

function renderEvent(
  event: Evidence,
  out: Style,
  verbose: boolean,
  raw: boolean,
  action: boolean,
  reads: typeof ConditionReads.Type,
) {
  const { type, v, cursor, at, actor, payload } = event
  if (eventTypeOf(type)?.v !== v)
    return verbose ? out.dim(summary(`${type} v${v} ${cursor}`)) : undefined
  const source = Schema.is(Actor.fields.kind)(actor.kind)
    ? (actor.name ?? actor.id)
    : 'unknown'
  const time = new Date(at).toTimeString().slice(0, 8)
  const header = `${out.dim(summary(`${type} ${time} ${cursor}`))} ${summary(source)}`
  if (isRemovalMark(payload)) return `${header} (removed)`
  const quote = (s: string) => (raw ? s : out.quoteLines(s))
  const p = isObject(payload) ? payload : {}
  const details = [
    p.stage,
    p.gate,
    p.number,
    p.state,
    p.to,
    p.loop,
    p.round,
  ].filter((x) => typeof x === 'string' || typeof x === 'number')
  let activity = details.join(' ')
  switch (type) {
    case 'stage.entered':
      activity = `Process continued at ${p.stage} (entry ${p.entry}).`
      break
    case 'stage.not_passed':
      activity = `${p.stage} did not pass.`
      break
    case 'stage.passed':
      activity = `${p.stage} passed.`
      break
    case 'loop.round_started':
      activity = `${p.loop} started round ${p.round}.`
      break
    case 'run.ended':
      activity = `Run ${p.state}.`
      break
    case 'run.released':
      activity = `Runner gave back run ${event.run}.`
      break
    case 'question.skipped':
      activity = `Question ${p.number} skipped${p.reason === 'redirect' ? ' by redirect' : ''}.`
      break
    case 'redirect.requested':
      activity = 'Redirect requested:'
      break
    case 'question.asked':
      activity = `Question ${p.number}:`
      break
    case 'update.posted':
      activity = 'Progress:'
      break
    case 'action.output':
      activity = 'Command output:'
      break
  }
  const lines = [[header, summary(activity)].filter(Boolean).join(' ')]
  if (
    typeof p.reason === 'string' &&
    !(type === 'question.skipped' && p.reason === 'redirect')
  )
    lines.push(quote(p.reason))
  if (type === 'artifact.added') {
    if (typeof p.title === 'string') lines.push(quote(p.title))
    if (typeof p.url === 'string') lines.push(quote(p.url))
  }
  if (type === 'result.rejected' && Array.isArray(p.errors)) {
    for (const error of p.errors) {
      if (isObject(error) && typeof error.message === 'string')
        lines.push(
          quote(error.path ? `${error.path}: ${error.message}` : error.message),
        )
    }
  }
  if (typeof p.path === 'string') lines.push(quote(p.path))
  if (typeof p.note === 'string') lines.push(quote(p.note))
  if (type === 'run.ended') {
    if (
      action &&
      isObject(p.result) &&
      typeof p.result.ok === 'boolean' &&
      typeof p.result.exit_code === 'number'
    ) {
      lines.push(
        `  Command ${p.result.ok ? 'passed' : 'failed'} (exit ${p.result.exit_code}).${p.result.ok ? '' : ' The process handles the failed check.'}`,
      )
    } else if (p.state === 'failed')
      lines.push('  Run failed without a verdict.')
  }
  if (type === 'condition.evaluated') {
    lines.push(quote(`${p.key}: ${p.expression} = ${p.value ?? p.fault}`))
    for (const { read, value, missing } of reads)
      lines.push(
        quote(
          `${read} = ${missing ? '(missing)' : value === undefined ? '(removed)' : JSON.stringify(value)}`,
        ),
      )
  }
  if (type === 'steering.delivered' && Array.isArray(p.messages))
    for (const message of p.messages)
      if (isObject(message))
        lines.push(
          summary(
            `  ${message.kind} ${message.way === 'during_turn' ? 'joined the current turn' : 'started the next turn'}.`,
          ),
        )
  if (p.result_dropped) lines.push('  Dropped the pending result.')
  if (typeof p.text === 'string') lines.push(quote(p.text))
  else if (verbose && Object.keys(p).length)
    lines.push(quote(JSON.stringify(p)))
  return lines.join('\n')
}

function argument(value: string) {
  return /^[a-zA-Z0-9_.:#/-]+$/.test(value)
    ? value
    : `'${summary(value).replaceAll("'", "'\\''")}'`
}

export async function tailTask(
  reference: string,
  { flags, lines, after }: ReturnType<typeof parse>,
  io: CliIo,
  out: Style,
  err: Style,
) {
  const json = flags.has('--json')
  const verbose = flags.has('--verbose')
  const view = json || verbose ? 'all' : 'activity'
  const follow = flags.has('--follow')
  let id = reference
  let checkpoint = after
  let state: string | undefined
  const result = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const client = yield* configuredClient(io.env ?? {})
      let through: string | undefined
      let questions = 0
      let gates = 0
      let reason: string | null = null
      if (!json) {
        const task = yield* snapshot(client, reference)
        id = task.id
        state = task.state
        reason = task.reason
        questions = task.questions.length
        gates = task.gates.length
        through = task.streamCursor
        io.stdout(taskSummary(task, out).join('\n'))
      }
      const print = Effect.fnUntraced(function* (
        event: Evidence,
        actions?: readonly string[],
      ) {
        if (json) io.stdout(jsonLine(event))
        else if (verbose || activity.includes(`${event.type}:${event.v}`)) {
          const retained = event.v === 1 && !isRemovalMark(event.payload)
          const reads =
            retained && event.type === 'condition.evaluated'
              ? yield* client.conditionReads(id, event.cursor)
              : []
          // Why look up the run: an agent result can also contain ok and exit_code.
          if (!actions && retained && event.type === 'run.ended')
            actions = (yield* client.activity(id, {
              view: 'all',
              recent: 1,
              through: event.cursor,
            })).actions
          const text = renderEvent(
            event,
            out,
            verbose,
            flags.has('--raw'),
            actions?.includes(event.run ?? '') ?? false,
            reads,
          )
          if (text !== undefined) io.stdout(text)
        }
        checkpoint = event.cursor
      }, Effect.mapError(readFault))
      let recent = lines
      for (;;) {
        const page = yield* client
          .activity(id, { view, recent, after, through })
          .pipe(Effect.mapError(readFault))
        id = page.task
        for (const event of page.events) yield* print(event, page.actions)
        through = page.through
        if (!page.hasMore) break
        recent = undefined
        after = page.nextCursor ?? undefined
      }
      if (!follow) return
      checkpoint = through
      const connection = (connected: boolean) => {
        if (!json)
          io.stderr(
            connected
              ? '> Reconnected.'
              : `${err.attention} Connection lost. Reconnecting...`,
          )
      }
      yield* client.followEvidence(id, through, connection).pipe(
        Stream.mapError(readFault),
        Stream.runForEach((event) => {
          if (!json && event.v === 1) {
            switch (event.type) {
              case 'task.needs_decision':
                state = 'needs_decision'
                reason =
                  isObject(event.payload) &&
                  typeof event.payload.reason === 'string'
                    ? event.payload.reason
                    : null
                break
              case 'background.armed':
                if (state === 'needs_decision' && reason === 'engine_fault')
                  state = 'blocked'
                break
              case 'budget.raised':
                if (state === 'needs_decision' && reason === 'budget_time')
                  state = 'open'
                break
              case 'task.finished':
              case 'task.cancelled':
              case 'task.blocked':
                state = event.type.slice(5)
                break
              case 'question.asked':
                questions++
                state = 'waiting'
                break
              case 'question.answered':
              case 'question.skipped':
                questions--
                if (!questions && !gates && state === 'waiting') state = 'open'
                break
              case 'gate.opened':
                gates++
                state = 'waiting'
                break
              case 'gate.closed':
                gates--
                break
              case 'task.moved':
                questions = 0
                gates = 0
                state = 'open'
                break
              case 'gate.answered':
              case 'gate.expired':
                gates--
                state = 'open'
                break
              case 'task.retried':
              case 'task.unblocked':
              case 'stage.entered':
                state = 'open'
                break
            }
          }
          return print(event)
        }),
      )
    }),
    { signal: io.signal },
  )
  if (Exit.isSuccess(result)) return 0
  const stopped = Cause.hasInterruptsOnly(result.cause)
  const error = Option.getOrElse(Cause.findErrorOption(result.cause), () => ({
    code: 'failed',
    message: 'Cannot read task activity. Check the server.',
  }))
  if (!stopped)
    io.stderr(
      json
        ? jsonLine({ error })
        : `${err.error} ${follow ? 'Watch failed. ' : ''}${error.message} [${error.code}]`,
    )
  if (follow && !json) {
    if (stopped)
      io.stderr(
        `> Stopped watching.${state ? ` Last known state: ${state}.` : ''}`,
      )
    const resume = `nigel task tail ${argument(id)} -f${checkpoint ? ` --after ${argument(checkpoint)}` : ''}${verbose ? ' --verbose' : ''}`
    io.stderr(`  Resume: ${err.command(resume)}`)
  }
  return stopped ? (io.signal?.reason === 'SIGTERM' ? 143 : 130) : 1
}
