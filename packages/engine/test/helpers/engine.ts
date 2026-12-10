import { Effect } from 'effect'
import type { DefinitionFiles } from '../../src/definition/parse.ts'
import {
  decideGate,
  type GateDecision,
  signalGate,
} from '../../src/engine/answer.ts'
import { createTask, type NewTask } from '../../src/engine/create.ts'
import { readGate } from '../../src/engine/gates.ts'
import { Database } from '../../src/store/database.ts'
import { readThread } from '../../src/store/thread.ts'
import { claimed, report, submit } from './runner.ts'
import { applyFiles, fixtureFiles } from './snapshots.ts'
import { alice } from './store.ts'

/**
 * The files of the fixture `issue-to-pr` with another process in
 * `project.yaml`, which takes the place of everything from `process:` to the
 * end. The signal file of the fixture names the start `planning`, and it is
 * left out.
 */
export const withProcess = (files: DefinitionFiles, process: string) => {
  const { 'signals/labeled-issue.yaml': _signal, ...rest } = files
  const project = files['project.yaml'] ?? ''
  return {
    ...rest,
    'project.yaml': `${project.slice(0, project.indexOf('process:'))}${process}`,
  }
}

/** Applies the fixture with another process, as `alice`. */
export const applyProcess = (process: string) =>
  Effect.flatMap(fixtureFiles, (files) =>
    applyFiles(withProcess(files, process)),
  )

/**
 * A chain without a loop and without a gate, made from the stages of the
 * fixture: `plan`, then `implement`, then `check`. `triage` is a second
 * start, which a task reaches only when it names it.
 */
export const chain = `process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Write a short plan.
      result:
        type: object
        required: [plan]
        properties:
          plan: { type: string }
    implement:
      needs: plan
      agent: builder
      prompt: Implement the plan.
      result:
        type: object
        required: [pr_url]
        properties:
          pr_url: { type: string }
    check:
      needs: implement
      run: npm test
      environment: docker-node
    triage:
      run: npm run triage
      environment: docker-node
`

/** A task of `alice` in the project, with the text of a person. */
export const newTask = (project: string, more: Partial<NewTask> = {}) =>
  ({
    project,
    title: 'Add a health check',
    body: 'GET /health answers 200.',
    labels: ['agent'],
    writer: 'person',
    actor: alice,
    ...more,
  }) satisfies NewTask

/**
 * Applies `chain` and creates one task in its project. The task has entered
 * `plan`, and its thread holds `task.created`, `stage.entered` and
 * `run.queued`.
 */
export const createProjectAndTask = Effect.gen(function* () {
  const { project } = yield* applyProcess(chain)
  const { id } = yield* createTask(newTask(project))
  return { project, task: id }
})

/** The run of the newest `run.queued` event of a thread. */
export const queuedRun = (task: string) =>
  Effect.gen(function* () {
    const events = yield* readThread(yield* Database, task)
    const run = events.findLast(({ type }) => type === 'run.queued')?.run
    if (run === undefined) {
      return yield* Effect.die(new Error(`the task ${task} queued no run`))
    }
    return run
  })

/**
 * Claims the newest queued run of the task through the runner API, with a
 * runner that has every provider, and gives its attempt. A claim that takes
 * the run of another task, an older one, is a defect of the test.
 */
export const claimOf = (task: string) =>
  Effect.gen(function* () {
    const run = yield* queuedRun(task)
    const attempt = yield* claimed
    if (attempt.run !== run) {
      return yield* Effect.die(
        new Error(`the claim took the run of ${attempt.task}, not of ${task}`),
      )
    }
    return attempt
  })

/**
 * Ends the newest queued run of the task with a result, as a runner does:
 * it claims the run, an agent hands in the result with `submit_result`, and
 * the runner reports the end. The result of an action holds `ok` and
 * `exit_code`, and the rest is what its command wrote to its file.
 */
export const succeed = (task: string, result: unknown, activeMs = 1000) =>
  Effect.gen(function* () {
    const attempt = yield* claimOf(task)
    if (attempt.kind === 'agent') {
      const reply = yield* submit(attempt, result)
      if (!reply.ok) {
        return yield* Effect.die(
          new Error(
            `submit_result refused the result: ${JSON.stringify(reply)}`,
          ),
        )
      }
      return yield* report(attempt, { state: 'succeeded' }, activeMs)
    }
    const { ok, exit_code, ...file } = result as {
      ok: boolean
      exit_code: number
    }
    return yield* report(
      attempt,
      { state: 'succeeded', result: { ok, exit_code, file } },
      activeMs,
    )
  })

/**
 * The open gate of that name at the entry at which the task stands, with its
 * subject and its digest. A gate that is not open is a defect of the test.
 */
export const readOpenGate = (task: string, gate: string) =>
  Effect.gen(function* () {
    const read = yield* readGate({ task, gate })
    if ('refused' in read) {
      return yield* Effect.die(
        new Error(`the gate ${gate} of the task ${task} is ${read.refused}`),
      )
    }
    return read
  })

// Decides the open gate of that name as `alice` with its digest, through
// the API, with the whole subject shown by the client.
const decide =
  (decision: GateDecision['decision']) =>
  (task: string, gate: string, note?: string) =>
    Effect.gen(function* () {
      const { digest } = yield* readOpenGate(task, gate)
      return yield* decideGate({
        task,
        gate,
        decision,
        digest,
        note,
        writer: 'person',
        actor: alice,
        board: 'api',
        shown: 'client',
      })
    })

/** Approves the open gate of that name as `alice`, with its digest. */
export const approve = decide('approved')

/** Rejects the open gate of that name as `alice`, with its digest. */
export const reject = decide('rejected')

/**
 * Sends the payload of the open signal gate of that name as `alice` with its
 * digest, through the API, with the whole subject shown by the client.
 */
export const signal = (task: string, gate: string, payload: unknown) =>
  Effect.gen(function* () {
    const { digest } = yield* readOpenGate(task, gate)
    return yield* signalGate({
      task,
      gate,
      payload,
      digest,
      writer: 'person',
      actor: alice,
      board: 'api',
      shown: 'client',
    })
  })

/**
 * The type and the payload of each event of a thread, oldest first. The
 * payload leaves out the members of the stream chain of an attempt, which
 * the tests of the store check.
 */
export const eventsOf = (task: string) =>
  Effect.gen(function* () {
    const events = yield* readThread(yield* Database, task)
    return events.map(({ type, payload }) => {
      if (typeof payload !== 'object' || payload === null) {
        return { type, payload }
      }
      const {
        stream_events: _,
        stream_hash: __,
        ...rest
      } = payload as Record<string, unknown>
      return { type, payload: rest }
    })
  })

/** The types of the events of a thread, oldest first. */
export const typesOf = (task: string) =>
  Effect.map(eventsOf(task), (events) => events.map(({ type }) => type))
