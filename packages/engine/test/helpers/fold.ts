// The check that the thread gives the state again. When a test database is
// dropped, every task of it is folded, and what the fold gives is compared
// with its rows. A task whose rows a test made or changed by hand, without
// an event, is left out, and the test says so with `byHand`.

import { Effect } from 'effect'
import { foldTask } from '../../src/engine/fold.ts'
import { gateKey } from '../../src/engine/state.ts'
import type { Statements } from '../../src/store/database.ts'

// The tasks that tests said they changed by hand, by the name of their test
// database.
const marked = new Map<string, Map<string, string>>()

const databaseName = (on: Statements) =>
  Effect.map(on.query('select current_database() as name'), ([row]) =>
    String(row?.name),
  )

/**
 * Says that a test made or changed the rows of a task by hand, without an
 * event, and why. The check leaves the task out.
 */
export const byHand = (on: Statements, task: string, why: string) =>
  Effect.map(databaseName(on), (name) => {
    const tasks = marked.get(name) ?? new Map<string, string>()
    tasks.set(task, why)
    marked.set(name, tasks)
  })

/** Forgets what the tests of a database said, once it is dropped. */
export const forget = (name: string) => {
  marked.delete(name)
}

/**
 * One text for each task whose rows differ from what the fold of its thread
 * gives, naming the task and each column that differs.
 */
export const driftOf = (on: Statements) =>
  Effect.gen(function* () {
    const skipped = marked.get(yield* databaseName(on)) ?? new Map()
    const tasks = yield* on.query('select id from tasks order by id')
    const drift: Array<string> = []
    for (const { id } of tasks) {
      const task = String(id)
      if (skipped.has(task)) continue
      const differences = yield* driftOfTask(on, task)
      if (differences.length > 0) {
        drift.push(`the task ${task}: ${differences.join('; ')}`)
      }
    }
    return drift
  })

/**
 * One text for each column of a task and of its runs, gates and questions
 * whose row differs from what the fold of its thread gives, also for a task
 * that a test said it changed by hand.
 */
export const driftOfTask = (on: Statements, task: string) =>
  Effect.gen(function* () {
    const folded = yield* foldTask(on, task)
    const rows = yield* rowsOf(on, task)
    const differences: Array<string> = []
    const compare = (field: string, row: unknown, fold: unknown) => {
      if (stable(row) !== stable(fold)) {
        differences.push(
          `${field}: the row holds ${stable(row)}, the fold gives ${stable(fold)}`,
        )
      }
    }
    for (const [field, row] of Object.entries(rows.task)) {
      compare(field, row, folded[field as keyof typeof rows.task])
    }

    const ids = [
      ...new Set([...Object.keys(rows.runs), ...Object.keys(folded.runs)]),
    ].sort()
    for (const run of ids) {
      const row = rows.runs[run]
      const fold = folded.runs[run]
      compare(
        `the run ${run}`,
        row,
        fold !== undefined && row !== undefined && live.has(fold.state)
          ? { ...fold, usage: row.usage }
          : fold,
      )
    }
    const gates = [
      ...new Set([...Object.keys(rows.gates), ...Object.keys(folded.gates)]),
    ].sort()
    for (const gate of gates) {
      compare(`the gate ${gate}`, rows.gates[gate], folded.gates[gate])
    }
    const questions = [
      ...new Set([
        ...Object.keys(rows.questions),
        ...Object.keys(folded.questions),
      ]),
    ].sort()
    for (const number of questions) {
      compare(
        `the question ${number}`,
        rows.questions[number],
        folded.questions[number],
      )
    }
    return differences
  })

// The states of a run whose attempt has not ended. Its usage is what the
// stream events of the attempt added up so far, which the fold does not read.
const live = new Set(['running', 'waiting'])

// The rows of a task, in the form that the fold gives.
const rowsOf = Effect.fnUntraced(function* (on: Statements, task: string) {
  const [row] = yield* on.query(
    `select state, reason, needs, stage, course, visits, verdicts, rounds,
            results, emptied, active_ms, time_limit_ms
       from tasks where id = $1`,
    [task],
  )
  const runs = yield* on.query(
    `select id, stage, entry, kind, state, reason, active_ms, result, over,
            attempt, holder, usage, lost_attempts, give_backs, next_try,
            time_limit_of, retried
       from runs where task = $1`,
    [task],
  )
  // Why not the subject: the thread holds only its reference and its size.
  const gates = yield* on.query(
    `select gate, entry, state, digest, role, deadline, answered_by, board,
            shown, note, payload, payload is not null as has_payload
       from gates where task = $1`,
    [task],
  )
  // Why not the text: the fold reads a removed event by its structure.
  const questions = yield* on.query(
    'select number, run, state, closed_by, asked from questions where task = $1',
    [task],
  )
  return {
    task: {
      state: row?.state,
      reason: row?.reason,
      needs: row?.needs,
      stage: row?.stage,
      course: row?.course,
      visits: row?.visits,
      verdicts: row?.verdicts,
      rounds: row?.rounds,
      results: row?.results,
      emptied: row?.emptied,
      activeMs: Number(row?.active_ms),
      timeLimitMs:
        row?.time_limit_ms === null ? null : Number(row?.time_limit_ms),
    },
    runs: Object.fromEntries(
      runs.map((run) => [
        String(run.id),
        {
          stage: run.stage,
          entry: run.entry,
          kind: run.kind,
          state: run.state,
          reason: run.reason,
          activeMs: Number(run.active_ms),
          result: run.result,
          over: run.over,
          attempt: run.attempt,
          holder: run.holder,
          usage: run.usage,
          lostAttempts: run.lost_attempts,
          giveBacks: run.give_backs,
          nextTry:
            run.next_try === null ? null : (run.next_try as Date).toISOString(),
          timeLimitOf: run.time_limit_of,
          retried: run.retried,
        },
      ]),
    ),
    gates: Object.fromEntries(
      gates.map((gate) => [
        gateKey(String(gate.gate), Number(gate.entry)),
        {
          state: gate.state,
          digest: gate.digest,
          role: gate.role,
          deadline: (gate.deadline as Date).toISOString(),
          ...(gate.answered_by === null ? {} : { by: gate.answered_by }),
          ...(gate.board === null ? {} : { board: gate.board }),
          ...(gate.shown === null ? {} : { shown: gate.shown }),
          ...(gate.note === null ? {} : { note: gate.note }),
          // Why the second column: a payload of JSON null reads as null.
          ...(gate.has_payload === true ? { payload: gate.payload } : {}),
        },
      ]),
    ),
    questions: Object.fromEntries(
      questions.map((question) => [
        String(question.number),
        {
          run: question.run,
          state: question.state,
          ...(question.asked === null ? {} : { to: question.asked }),
          ...(question.closed_by === null ? {} : { by: question.closed_by }),
        },
      ]),
    ),
  }
})

// JSON with the keys of every map in order, so that two equal values give
// one text.
function stable(value: unknown): string {
  return (
    JSON.stringify(value, (_, inner: unknown) =>
      typeof inner === 'object' && inner !== null && !Array.isArray(inner)
        ? Object.fromEntries(
            Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : 1)),
          )
        : inner,
    ) ?? 'nothing'
  )
}
