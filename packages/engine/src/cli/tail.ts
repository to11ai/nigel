import { Cause, Effect, Exit, Option, Schema } from 'effect'
import { ProtocolError } from '../api/client.ts'
import type { ActivityPage, ConditionReads } from '../api/contract.ts'
import { Actor } from '../store/event.ts'
import { eventTypeOf } from '../store/event-types.ts'
import { isObject, isRemovalMark } from '../store/structure.ts'
import { configuredClient, readFault } from './client.ts'
import type { parse } from './commands.ts'
import { jsonLine, type renderer, summary } from './render.ts'
import type { CliIo } from './run.ts'
import { matchesTask, taskSummary } from './show.ts'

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
  const quote = (s: string) =>
    raw ? s : s.split('\n').map(out.quote).join('\n')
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
  if (typeof p.reason === 'string') lines.push(quote(p.reason))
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
  const result = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const client = yield* configuredClient(io.env ?? {})
      let id = reference
      let through: string | undefined
      if (!json) {
        const task = yield* client
          .task(reference)
          .pipe(Effect.mapError(readFault))
        if (!matchesTask(task, reference))
          return yield* Effect.fail(
            readFault(new ProtocolError({ message: 'Unexpected task' })),
          )
        id = task.id
        through = task.streamCursor
        io.stdout(taskSummary(task, out).join('\n'))
      }
      let recent = lines
      for (;;) {
        const page = yield* client
          .activity(id, { view, recent, after, through })
          .pipe(Effect.mapError(readFault))
        for (const event of page.events) {
          id = event.task
          const reads =
            !json &&
            event.type === 'condition.evaluated' &&
            event.v === 1 &&
            !isRemovalMark(event.payload)
              ? yield* client
                  .conditionReads(id, event.cursor)
                  .pipe(Effect.mapError(readFault))
              : []
          const text = json
            ? jsonLine(event)
            : renderEvent(
                event,
                out,
                verbose,
                flags.has('--raw'),
                page.actions.includes(event.run ?? ''),
                reads,
              )
          if (text !== undefined) io.stdout(text)
        }
        if (!page.hasMore) return
        through = page.through
        recent = undefined
        after = page.nextCursor ?? undefined
      }
    }),
    { signal: io.signal },
  )
  if (Exit.isSuccess(result)) return 0
  if (Cause.hasInterruptsOnly(result.cause))
    return io.signal?.reason === 'SIGTERM' ? 143 : 130
  const error = Option.getOrElse(Cause.findErrorOption(result.cause), () => ({
    code: 'failed',
    message: 'Cannot read task activity. Check the server.',
  }))
  io.stderr(
    json
      ? jsonLine({ error })
      : `${err.error} ${error.message} [${error.code}]`,
  )
  return 1
}
