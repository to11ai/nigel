import { Effect, Result, Schema } from 'effect'
import { parseExpression, readsOf } from '../definition/expression.ts'
import { positionOf } from '../store/cursor.ts'
import { Database, type Statements } from '../store/database.ts'
import { defaults } from '../store/defaults.ts'
import type { PayloadOf, Usage } from '../store/event-types.ts'
import { Name, storeInput, Text } from '../store/input.ts'
import { loadDefinition } from '../store/snapshots.ts'
import { isObject, isRemovalMark } from '../store/structure.ts'
import { findTask, TaskState } from '../store/task.ts'
import {
  eventColumns,
  eventOf,
  readEvent,
  threadHead,
} from '../store/thread.ts'
import type { KeptCopy } from '../store/with-task.ts'
import { valuesRead, variablesOf } from './conditions.ts'
import { TaskRefusedError } from './errors.ts'
import { foldEvents } from './fold.ts'
import { graphOf } from './graph.ts'
import { ownerInput } from './input.ts'
import { catalogueOf, structured } from './prompt.ts'
import { retryFailure } from './retry.ts'
import { steeringOf } from './steering.ts'

export const TaskFilters = Schema.Struct({
  project: Schema.optionalKey(Name.project.check(Schema.isNonEmpty())),
  state: Schema.optionalKey(TaskState),
})

export const recentTasks = ownerInput(
  TaskFilters,
  Effect.fnUntraced(function* ({ project, state }) {
    const db = yield* Database
    const rows = yield* db.query(
      `select t.id, p.name, t.number, t.state, t.stage, t.title
       from tasks t join projects p on p.id = t.project
      where ($2::text is null or p.name = $2) and ($3::text is null or t.state = $3)
      order by t.created_at desc, t.id desc limit $1`,
      [defaults.inspection.recentTasks, project ?? null, state ?? null],
    )
    return rows.map((row) => ({
      id: String(row.id),
      reference: `${row.name}#${row.number}`,
      state: row.state as TaskState,
      stage: row.stage as string | null,
      title: String(row.title),
    }))
  }),
)

const snapshot = <A, E>(
  task: string,
  read: (tx: Statements, id: string) => Effect.Effect<A, E>,
) =>
  Effect.flatMap(Database, (db) =>
    db.transaction((tx) =>
      Effect.gen(function* () {
        yield* tx.query(
          'set transaction isolation level repeatable read, read only',
        )
        return yield* read(tx, yield* findTask(tx, task))
      }),
    ),
  )

/** Reconstruct only the inputs of this evaluation, never its stage's current result. */
export const conditionReads = storeInput(
  Schema.Struct({ task: Name.task, cursor: Text }),
  (_db: Database['Service'], task: string, cursor: string) => ({
    task,
    cursor,
  }),
  Effect.fnUntraced(function* (
    { task, cursor }: { task: string; cursor: string },
    db: Database['Service'],
  ) {
    const position = yield* positionOf(task, cursor)
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        yield* tx.query(
          'set transaction isolation level repeatable read, read only',
        )
        const condition = yield* readEvent(tx, task, cursor)
        if (condition?.type !== 'condition.evaluated' || condition.v !== 1)
          return undefined
        if (isRemovalMark(condition.payload)) return []
        const { stage, expression, reads } =
          condition.payload as PayloadOf<'condition.evaluated'>
        // Keep removal structure even for removals made after the evaluation.
        const history = yield* structured(
          tx,
          task,
          `e.position < $2 and e.type in
        ('task.created','stage.entered','run.queued','run.ended','gate.opened','gate.answered',
         'stage.passed','stage.not_passed','loop.round_started','task.moved','task.retried',
         'task.needs_decision','gate.expired','gate.closed','budget.raised','background.armed',
         'task.blocked','task.unblocked','stage.skipped','question.asked','question.answered','question.skipped')`,
          [position],
        )
        const emptied = new Set<string>()
        for (const { event } of history) {
          if (event.type !== 'payload.removed' || event.v !== 1) continue
          for (const copy of (event.payload as PayloadOf<'payload.removed'>)
            .emptied)
            if (copy.what === 'run_result') emptied.add(copy.run)
        }
        const events = history
          .filter((e) => e.position < position && e.event.v === 1)
          .map(({ event }) => {
            if (
              event.type !== 'run.ended' ||
              !event.run ||
              !emptied.has(event.run) ||
              !isObject(event.payload)
            )
              return event
            const { result: _, ...payload } = event.payload
            return { ...event, payload }
          })
        const [row] = yield* tx.query(
          'select project, definition_version, labels from tasks where id=$1',
          [task],
        )
        if (!row) return yield* Effect.die('Missing task')
        const graph = graphOf(
          yield* loadDefinition(
            tx,
            String(row.project),
            Number(row.definition_version),
          ),
        )
        const state = foldEvents(events, graph)
        const parsed = parseExpression(expression)
        const variables = variablesOf(
          graph,
          row.labels as string[],
          state,
          state.results[stage],
        )
        const values = new Map<string, unknown>()
        if (Result.isSuccess(parsed)) {
          for (const { name, value } of valuesRead(
            readsOf(parsed.success),
            variables,
          ))
            values.set(name, value)
        }
        return reads.map((item) => {
          const { read } = item
          if ('value' in item) return { read, value: item.value }
          if (item.kind === 'missing') return { read, missing: true }
          const value = values.get(read)
          if (
            !Schema.is(Schema.Json)(value) ||
            (item.kind === 'map' &&
              isObject(value) &&
              Object.keys(value).length !== item.size)
          )
            return { read }
          return { read, value }
        })
      }),
    )
  }),
)

type Source = {
  stage: string
  visit: number
  cursor: string
  verdict?: { ok: boolean; exitCode: number }
} & (
  | { type: 'run.ended'; run: string; byHand: boolean }
  | { type: 'gate.answered'; gate: string }
)

// The task owns the current values. Only successful runs and answered gates
// replace one, in event order, even when the next visit has already begun.
const sources = Effect.fnUntraced(function* (
  tx: Statements,
  id: string,
  stages: string[],
) {
  const latest = new Map<string, Source>()
  const runs = yield* tx.query(
    `select distinct on (r.stage) r.stage, r.entry, r.id, r.reason, e.cursor,
            case when r.kind = 'action' then t.results -> r.stage -> 'ok' end as ok,
            case when r.kind = 'action' then t.results -> r.stage -> 'exit_code' end as exit_code
       from runs r join events e on e.task = r.task and e.run = r.id
       join tasks t on t.id = r.task
      where r.task = $1 and r.state = 'succeeded' and e.type = 'run.ended'
        and r.stage = any($2::text[])
      order by r.stage, e.position desc`,
    [id, stages],
  )
  for (const r of runs) {
    const stage = String(r.stage)
    latest.set(stage, {
      stage,
      visit: Number(r.entry),
      cursor: String(r.cursor),
      type: 'run.ended',
      run: String(r.id),
      byHand: r.reason === 'by_hand',
      ...(r.ok !== null && {
        verdict: { ok: Boolean(r.ok), exitCode: Number(r.exit_code) },
      }),
    })
  }
  if (latest.size < stages.length) {
    const answers = yield* structured(tx, id, "e.type = 'gate.answered'", [])
    for (const { event } of answers) {
      if (event.type !== 'gate.answered') continue
      const { gate, entry } = event.payload as PayloadOf<'gate.answered'>
      latest.set(gate, {
        stage: gate,
        gate,
        visit: entry,
        cursor: event.cursor,
        type: 'gate.answered',
      })
    }
  }
  return stages.map((stage) => {
    const source = latest.get(stage)
    if (!source) throw new Error('Missing result source')
    return source
  })
})

const removedStages = (emptied: unknown) =>
  (emptied as KeptCopy[]).flatMap((copy) =>
    copy.what === 'result' ? [copy.stage] : [],
  )

export const currentResult = ownerInput(
  Schema.Struct({ task: Name.task, stage: Text }),
  ({ task, stage }) =>
    snapshot(task, (tx, id) =>
      Effect.gen(function* () {
        const [row] = yield* tx.query(
          `select project, definition_version, emptied,
                  results ? $2 as present, results -> $2 as value
             from tasks where id = $1`,
          [id, stage],
        )
        if (!row) return yield* Effect.die('Missing task')
        if (!row.present) {
          const definition = yield* loadDefinition(
            tx,
            String(row.project),
            Number(row.definition_version),
          )
          if (!graphOf(definition).stage(stage))
            return yield* new TaskRefusedError({
              input: 'stage',
              message: 'Unknown stage.',
            })
          return {
            refused: removedStages(row.emptied).includes(stage)
              ? 'result_removed'
              : 'result_not_found',
          } as const
        }
        const [source] = yield* sources(tx, id, [stage])
        if (!source) return yield* Effect.die('Missing result source')
        return { ...source, value: row.value as Schema.Json }
      }),
    ),
)

// The fold needs the kind, holder and ends of each attempt, including the
// structure of a removed end. No stream output, prompts or tool calls.
const usageOf = Effect.fnUntraced(function* (tx: Statements, id: string) {
  const rows = yield* tx.query(
    `select ${eventColumns} from events
      where task = $1 and v = 1 and type in (
        'run.queued', 'run.started', 'run.paused', 'run.released', 'run.retried',
        'run.lease_expired', 'run.ended', 'payload.removed')
      order by position`,
    [id],
  )
  const { attempts, tokens, usd } = foldEvents(rows.map(eventOf)).usage
  const counts = { complete: 0, partial: 0, unknown: 0 }
  for (const { coverage } of attempts) counts[coverage]++
  return { ...counts, tokens, costUsd: usd }
})

export const observeTask = ownerInput(
  Schema.Struct({ task: Name.task }),
  ({ task }) =>
    snapshot(
      task,
      Effect.fnUntraced(function* (tx: Statements, id: string) {
        const [row] = yield* tx.query(
          `select state, reason,
          array(select gate from gates where task = $1 and state = 'open' order by gate) as gates,
          array(select number from questions where task = $1 and state = 'open' order by number) as questions
        from tasks where id = $1`,
          [id],
        )
        const head = yield* threadHead(tx, id)
        if (!row || !head)
          return yield* Effect.die('Missing task or process head')
        return {
          state: row.state as TaskState,
          reason: row.reason as string | null,
          head,
          ...(row.state === 'waiting' && {
            waitsFor: {
              gates: row.gates as string[],
              questions: (row.questions as unknown[]).map(Number),
            },
          }),
        }
      }),
    ),
)

export const inspectTask = ownerInput(
  Schema.Struct({ task: Name.task }),
  ({ task }) =>
    snapshot(
      task,
      Effect.fnUntraced(function* (tx: Statements, id: string) {
        const [row] = yield* tx.query(
          `select project, number, definition_version, title, labels, state,
                  reason, stage, visits, needs, emptied, active_ms, time_limit_ms,
                  (select name from projects where id = tasks.project) as project_name,
                  (select cursor from events where task = $1 order by position limit 1) as created_cursor,
                  array(select jsonb_object_keys(results) order by 1) as stages,
                  (select cursor from events where task = $1
                    order by position desc limit 1) as stream_cursor
             from tasks where id = $1`,
          [id],
        )
        const head = yield* threadHead(tx, id)
        if (!row || !head)
          return yield* Effect.die('Missing task or process head')
        const project = String(row.project)
        const failure = yield* retryFailure(
          tx,
          id,
          row.state === 'needs_decision' && typeof row.reason === 'string'
            ? row.reason
            : undefined,
        )
        const definitionVersion = Number(row.definition_version)
        const loaded = yield* loadDefinition(tx, project, definitionVersion)
        const needs = yield* tx.query(
          `select t.id, t.state, p.name, t.number from tasks t join projects p on p.id = t.project
           where t.id = any($1::text[]) order by t.id`,
          [row.needs],
        )
        const questions = yield* tx.query(
          `select number, run, text, asked from questions
            where task = $1 and state = 'open' order by number`,
          [id],
        )
        const gates = yield* tx.query(
          `select gate, entry, kind, digest, role, subject_stage, subject_field,
                  cardinality(file_cursors) as file_count,
                  subject_size is not null and subject is null as removed from gates
            where task = $1 and state = 'open' order by gate`,
          [id],
        )
        const [current] = yield* tx.query(
          `select id, stage, entry, kind, state, attempt, reported_ms, usage
             from runs where task = $1
              and state in ('queued', 'running', 'waiting', 'paused')`,
          [id],
        )
        const declared =
          current && graphOf(loaded).stage(String(current.stage))?.stage
        const files = yield* catalogueOf(tx, id)
        const steering = {
          messages: yield* steeringOf(tx, id),
          outstanding: 0,
          unconfirmedAtAttemptEnd: 0,
        }
        for (const { state } of steering.messages) {
          if (state === 'queued' || state === 'pending') steering.outstanding++
          if (state === 'unconfirmed_at_attempt_end')
            steering.unconfirmedAtAttemptEnd++
        }
        return {
          steering,
          used: {
            activeMs: Number(row.active_ms),
            ...(yield* usageOf(tx, id)),
          },
          provisional:
            current?.state === 'running' || current?.state === 'waiting'
              ? {
                  run: String(current.id),
                  attempt: Number(current.attempt),
                  activeMs: Number(current.reported_ms),
                  usage: current.usage as Usage,
                }
              : null,
          results: yield* sources(tx, id, row.stages as string[]),
          removedResults: removedStages(row.emptied),
          id,
          project,
          projectName: String(row.project_name),
          createdCursor: String(row.created_cursor),
          number: Number(row.number),
          definitionVersion,
          title: String(row.title),
          labels: row.labels as string[],
          state: row.state as TaskState,
          reason: row.reason as string | null,
          ...(failure && { failure }),
          stage: row.stage as string | null,
          visits: row.visits as Record<string, number>,
          needs: needs.map((n) => ({
            id: String(n.id),
            reference: `${n.name}#${n.number}`,
            state: n.state as TaskState,
          })),
          questions: questions.map((q) => ({
            number: Number(q.number),
            run: String(q.run),
            text: String(q.text),
            asked: q.asked as string[] | null,
          })),
          gates: gates.map((g) => ({
            gate: String(g.gate),
            entry: Number(g.entry),
            kind: String(g.kind),
            digest: String(g.digest),
            role: String(g.role),
            subject:
              g.subject_stage === null
                ? null
                : {
                    stage: String(g.subject_stage),
                    ...(g.subject_field !== null && {
                      field: String(g.subject_field),
                    }),
                  },
            removed: Boolean(g.removed),
            fileCount: Number(g.file_count),
          })),
          run: current
            ? {
                id: String(current.id),
                stage: String(current.stage),
                entry: Number(current.entry),
                kind: String(current.kind),
                agent:
                  declared?.kind === 'agent' ? (declared.agent ?? null) : null,
                state: String(current.state),
                attempt: current.attempt as number | null,
              }
            : null,
          files,
          timeLimitMs:
            row.time_limit_ms === null
              ? (loaded.definition.project.budget.duration ?? null)
              : Number(row.time_limit_ms),
          head,
          streamCursor: String(row.stream_cursor),
        }
      }),
    ),
)
