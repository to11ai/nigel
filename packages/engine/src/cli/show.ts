import { Cause, Effect, Exit, Option } from 'effect'
import { ProtocolError } from '../api/client.ts'
import type { CurrentResult, TaskDetail } from '../api/contract.ts'
import { stageNamePattern } from '../definition/stage.ts'
import { isId } from '../store/ids.ts'
import { isObject, isRemovalMark } from '../store/structure.ts'
import { configuredClient, readFault } from './client.ts'
import { jsonLine, type renderer, summary } from './render.ts'
import type { CliIo } from './run.ts'

type Task = typeof TaskDetail.Type
type Style = ReturnType<typeof renderer>

export function explanation(reason: string) {
  if (reason.startsWith('run_failed:'))
    return `Run ended without a result: ${reason.slice(11).replaceAll('_', ' ')}.`
  switch (reason) {
    case 'budget_time':
      return 'The task reached its active time limit.'
    case 'engine_fault':
      return 'A background operation failed. Retrying repeats that operation, not the stage.'
    case 'gate_expired':
      return 'The gate expired before it received an answer.'
    case 'needed_task_cancelled':
      return 'A required task was cancelled.'
    case 'max_visits':
      return 'The stage reached its entry limit.'
    case 'not_passed':
      return 'The stage did not pass.'
    case 'removed_content':
      return 'The task needs content that was removed.'
    case 'expression_error':
      return 'The process could not evaluate an expression.'
    case 'file_fault':
      return 'The stage could not use a required file.'
    case 'prompt_too_large':
      return 'The prompt exceeds the size limit.'
    case 'recovery_blocked':
      return 'The task cannot resume safely.'
    default:
      return reason.replaceAll('_', ' ')
  }
}

export function actions(task: Task) {
  const next: string[] = []
  if (task.questions.length) next.push(`Owner: nigel task answer ${task.id}`)
  for (const { role, gate, removed, kind, digest } of task.gates) {
    if (removed)
      next.push(
        `Owner: the subject was removed. Cancellation is the only option: nigel task cancel ${task.id}`,
      )
    else if (/^[a-zA-Z_][a-zA-Z_0-9-]*$/u.test(gate)) {
      if (kind === 'signal')
        next.push(
          `${role}: report the external signal with nigel task signal ${task.id} ${gate} --digest ${/^[0-9a-f]{64}$/u.test(digest) ? digest : '<digest>'} --payload-file <path>`,
        )
      else next.push(`${role}: nigel task approval show ${task.id} ${gate}`)
    }
  }
  if (task.state === 'blocked')
    next.push('Owner: check the unfinished dependencies first.')
  if (task.state === 'needs_decision') {
    const { id, reason } = task
    if (reason === 'budget_time')
      next.push(
        `Owner: raise the total time limit or cancel. Use nigel task raise ${id} --duration <duration>`,
      )
    else if (reason === 'engine_fault' || reason?.startsWith('run_failed:')) {
      if (reason === 'run_failed:outcome_unknown')
        next.push(
          'Owner: check the outside system before retrying. The action may already have taken effect.',
        )
      if (task.failure && /^[a-zA-Z0-9_.:]+$/u.test(task.failure))
        next.push(`Owner: nigel task retry ${id} --failure ${task.failure}`)
    } else next.push('Cancellation is the only option.')
    next.push(`Owner: nigel task cancel ${id}`)
  }
  return next
}

function fileLines(files: Task['files'], verbose: boolean, out: Style) {
  const lines = []
  for (const f of files) {
    lines.push(out.quote(`${f.path}  ${f.stage}  ${bytes(f.size)}`))
    if (verbose)
      lines.push(
        `  ${out.dim(summary(f.cursor))}  ${summary(f.trust)}  ${summary(f.digest)}`,
      )
  }
  return lines
}

export function bytes(size: number) {
  let unit = 0
  while (size >= 1000 && unit < 4) {
    size /= 1000
    unit++
  }
  return `${size.toLocaleString('en-US', { maximumFractionDigits: 1 })} ${['B', 'KB', 'MB', 'GB', 'TB'][unit]}`
}

function duration(ms: number) {
  if (ms < 1000) return `${ms}ms`
  const seconds = Math.floor(ms / 1000)
  return seconds < 60
    ? `${seconds}s`
    : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

export function budgetDuration(ms: number) {
  // Why keep milliseconds: a single millisecond can separate two valid limits.
  return ms % 1000 === 0 ? duration(ms) : `${ms}ms`
}

function usage(
  active: number,
  tokens: Task['used']['tokens'],
  cost: number | null,
  verbose: boolean,
  out: Style,
) {
  const total = tokens.reduce((sum, t) => sum + BigInt(t.count), 0n)
  const count = tokens.length ? total.toLocaleString('en-US') : 'Unknown'
  const money =
    cost === null
      ? 'Unknown'
      : cost.toLocaleString('en-US', {
          style: 'currency',
          currency: 'USD',
          maximumFractionDigits: 6,
        })
  const lines = [
    `  ${duration(active)} active, ${count} tokens, cost: ${money}`,
  ]
  if (verbose)
    for (const t of tokens)
      lines.push(
        out.quote(
          `${t.model} ${t.kind}: ${BigInt(t.count).toLocaleString('en-US')}`,
        ),
      )
  return lines
}

export function renderAction(action: string, out: Style) {
  const line = summary(action)
  const start = line.indexOf('nigel task ')
  return `  ${start < 0 ? line : line.slice(0, start) + out.command(line.slice(start))}`
}

function resultSummary(r: Task['results'][number]) {
  const entry = `${r.stage}, entry ${r.visit}`
  if (r.type !== 'run.ended' || !r.verdict) return entry
  return `${entry}: ${r.verdict.ok ? 'passed' : 'failed'} (exit ${r.verdict.exitCode})`
}

function renderResult(r: typeof CurrentResult.Type, out: Style) {
  const source =
    r.type === 'run.ended'
      ? `run ${r.run}${r.byHand ? ' (by hand)' : ''}`
      : `gate ${r.gate}`
  // JSON escapes controls in keys and values before the renderer sees them.
  // Leave literal backslashes intact, including text such as "\\u001b".
  const value = JSON.stringify(r.value, null, 2).replace(
    /\\(?:\\|[bfr]|u00[01][0-9a-f])/gu,
    (match) => (match === '\\\\' ? match : '�'),
  )
  return [
    `> ${out.heading(resultSummary(r))}`,
    `  ${summary(source)}, ${out.dim(`${r.type} ${summary(r.cursor)}`)}`,
    '',
    out.quoteLines(value),
  ].join('\n')
}

export function taskSummary(
  task: Task,
  out: Style,
  verbose = false,
  next = actions(task),
) {
  const { projectName, number, state, stage, questions } = task
  const lines = [
    `> ${out.heading(summary(`${projectName}#${number}`))}  ${state}  ${summary(stage ?? '(no stage)')}`,
    `  ${summary(task.title) || '(removed)'}`,
  ]
  if (task.reason)
    lines.push('', `${out.attention} ${summary(explanation(task.reason))}`)
  if (task.reason === 'budget_time' && task.timeLimitMs !== null)
    lines.push(
      `  ${budgetDuration(task.used.activeMs)} used, ${budgetDuration(task.timeLimitMs)} limit`,
    )
  if (task.queuedRun?.waitsForPlace)
    lines.push('', `> Waiting for runner capacity.`)
  for (const g of task.gates) {
    const ref = g.subject
      ? [g.subject.stage, g.subject.field].filter(Boolean).join('.')
      : 'files'
    lines.push(
      '',
      `${out.attention} ${summary(`${g.kind}: ${g.gate}, entry ${g.entry}`)}`,
    )
    if (g.kind === 'approval')
      lines.push(
        summary(
          `  Subject: ${g.removed ? '(removed)' : ref}, ${g.fileCount} file${g.fileCount === 1 ? '' : 's'}`,
        ),
      )
  }
  if (task.needs.length) {
    lines.push('', out.heading('Dependencies'))
    const priority = {
      needs_decision: 0,
      waiting: 0,
      cancelled: 0,
      blocked: 1,
      open: 1,
      finished: 2,
    }
    for (const n of task.needs.toSorted(
      (a, b) => priority[a.state] - priority[b.state],
    ))
      lines.push(summary(`  ${n.reference ?? n.id}  ${n.state}`))
  }
  if (questions.length) {
    lines.push(
      '',
      `${out.attention} ${questions.length} open question${questions.length === 1 ? '' : 's'}`,
    )
    for (const q of questions.slice(0, verbose ? undefined : 3))
      lines.push(
        `  Agent question ${q.number}:`,
        !q.text
          ? '  (removed)'
          : verbose
            ? out.quoteLines(q.text)
            : out.quote(q.text),
      )
  }
  for (const action of next) lines.push(renderAction(action, out))
  if (task.reason) lines.push(`  [${summary(task.reason)}]`)
  return lines
}

function renderTask(
  task: Task,
  next: string[],
  body: string | null | undefined,
  out: Style,
) {
  const { id, run, files, state, stage } = task
  const verbose = body !== undefined
  const lines = taskSummary(task, out, verbose, next)
  lines.push('', out.heading('Task'), `  Definition: ${task.definitionVersion}`)
  if (task.labels.length)
    lines.push(`  Labels: ${summary(task.labels.join(', '))}`)
  if (body === null) lines.push('  Original body: (removed)')
  else if (body) lines.push('  Original body:', out.quoteLines(body))
  if (run)
    lines.push(
      summary(
        `  Run: ${run.agent ?? run.kind}, ${run.state}, entry ${run.entry}${run.attempt === null ? '' : `, attempt ${run.attempt}`}`,
      ),
    )
  if (verbose) {
    lines.push(
      `  Steering: ${task.steering.outstanding} outstanding, ${task.steering.unconfirmedAtAttemptEnd} unconfirmed at attempt end`,
    )
    for (const m of task.steering.messages) {
      const status =
        m.state === 'delivered'
          ? m.way === 'during_turn'
            ? 'delivered during the turn'
            : 'delivered in the next turn'
          : m.state.replaceAll('_', ' ')
      lines.push(
        `  ${summary(m.run)} #${m.id} ${m.kind}: ${status}  ${out.dim(summary(m.events.join(', ')))}`,
      )
    }
  }
  if (task.results.length || task.removedResults.length)
    lines.push('', out.heading('Results'))
  for (const r of task.results) {
    let result = `  ${resultSummary(r)}`
    if (
      r.type === 'run.ended' &&
      r.verdict?.ok === false &&
      state === 'open' &&
      stage
    )
      result += `; process continues at ${stage}`
    lines.push(
      summary(result) + (verbose ? `  ${out.dim(summary(r.cursor))}` : ''),
    )
    if (stageNamePattern.test(r.stage))
      lines.push(
        `    ${out.command(`nigel task result show ${id} ${r.stage}`)}`,
      )
  }
  for (const removed of task.removedResults)
    lines.push(summary(`  ${removed} (removed)`))
  if (files.length) {
    lines.push('', out.heading('Files'))
    lines.push(...fileLines(verbose ? files : files.slice(0, 5), verbose, out))
    if (!verbose && files.length > 5)
      lines.push(`  ${out.command(`nigel task files ${id}`)}`)
  }
  const { used, provisional, timeLimitMs, head } = task
  lines.push(
    '',
    out.heading('Usage (ended attempts)'),
    ...usage(used.activeMs, used.tokens, used.costUsd, verbose, out),
  )
  if (timeLimitMs !== null)
    lines.push(`  Time limit: ${budgetDuration(timeLimitMs)}`)
  if (used.partial || used.unknown)
    lines.push(
      `  Incomplete: ${used.complete} complete, ${used.partial} partial, ${used.unknown} unknown`,
    )
  if (provisional) {
    const p = provisional.usage
    lines.push(
      '',
      out.heading(
        `Provisional (attempt ${provisional.attempt}${p.partial ? ', partial' : ''})`,
      ),
      ...usage(
        provisional.activeMs,
        p.tokens,
        p.cost?.usd ?? null,
        verbose,
        out,
      ),
    )
  }
  lines.push('')
  if (verbose)
    lines.push(
      `  Verification head: ${out.dim(summary(`${head.cursor}:${head.hash}`))}`,
      `  Stream cursor: ${out.dim(summary(task.streamCursor))}`,
    )
  lines.push(`Task id: ${id}`)
  return lines.join('\n')
}

export const incompatible = readFault(
  new ProtocolError({ message: 'Unexpected task or event' }),
)

export const snapshot = Effect.fnUntraced(function* (
  client: Effect.Success<ReturnType<typeof configuredClient>>,
  reference: string,
) {
  const task = yield* client.task(reference).pipe(Effect.mapError(readFault))
  if (
    !isId('tsk', task.id) ||
    task.head.task !== task.id ||
    (reference !== task.id &&
      reference !== `${task.projectName}#${task.number}`)
  )
    return yield* Effect.fail(incompatible)
  return task
})

export async function showTask(
  reference: string,
  {
    stage,
    verbose,
    command,
  }: { stage: string | undefined; verbose: boolean; command: 'show' | 'files' },
  io: CliIo,
  json: boolean,
  out: Style,
  err: Style,
) {
  const result = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const client = yield* configuredClient(io.env ?? {})
      if (stage !== undefined) {
        const current = yield* client
          .result(reference, stage)
          .pipe(Effect.mapError(readFault))
        if (current.stage !== stage) return yield* Effect.fail(incompatible)
        return { current }
      }
      const task = yield* snapshot(client, reference)
      if (!verbose || command === 'files') return { task, body: undefined }
      const event = yield* client
        .event(task.id, task.createdCursor)
        .pipe(Effect.mapError(readFault))
      if (
        event.task !== task.id ||
        event.type !== 'task.created' ||
        event.v !== 1
      )
        return yield* Effect.fail(incompatible)
      if (isRemovalMark(event.payload)) return { task, body: null }
      if (!isObject(event.payload) || typeof event.payload.body !== 'string')
        return yield* Effect.fail(incompatible)
      return { task, body: event.payload.body }
    }),
    { signal: io.signal },
  )
  if (Exit.isFailure(result)) {
    const stopped = Cause.hasInterruptsOnly(result.cause)
    const error = stopped
      ? { code: 'interrupted', message: 'Task inspection interrupted.' }
      : Option.getOrElse(Cause.findErrorOption(result.cause), () => ({
          code: 'failed',
          message: 'Cannot inspect task. Check the server.',
        }))
    if (json) io.stdout(jsonLine({ error }))
    else if (error.code === 'invalid_input')
      io.stderr(
        `${err.error} Unknown stage. Check the stage name. [${error.code}]`,
      )
    else io.stderr(`${err.error} ${error.message} [${error.code}]`)
    return stopped ? (io.signal?.reason === 'SIGTERM' ? 143 : 130) : 1
  }
  if (result.value.current !== undefined) {
    const { current } = result.value
    io.stdout(json ? jsonLine(current) : renderResult(current, out))
    return 0
  }
  const { task, body } = result.value
  if (command === 'files') {
    const { id, files } = task
    io.stdout(
      json
        ? jsonLine({ id, files })
        : [
            `> ${files.length} current ${files.length === 1 ? 'file' : 'files'} for ${id}`,
            ...fileLines(files, verbose, out),
          ].join('\n'),
    )
    return 0
  }
  const next = actions(task)
  io.stdout(
    json
      ? jsonLine({ ...task, next, body })
      : renderTask(task, next, body, out),
  )
  return 0
}
