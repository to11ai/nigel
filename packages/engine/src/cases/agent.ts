import { isDeepStrictEqual } from 'node:util'
import { Clock, Duration, Effect, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import type { DefinitionCase } from '../definition/cases.ts'
import { decideGate, signalGate } from '../engine/answer.ts'
import { fileActions } from '../engine/background.ts'
import { createTask } from '../engine/create.ts'
import { TaskRefusedError } from '../engine/errors.ts'
import type { SessionRecord, Step } from '../harness/fake.ts'
import { inProcess, type RunnerForm } from '../runner/api.ts'
import { Blobs } from '../runner/blobs.ts'
import { beginUpload } from '../runner/publication.ts'
import type { Command, CommandAnswer } from '../sandbox/fake.ts'
import { Database } from '../store/database.ts'
import { defaults } from '../store/defaults.ts'
import type { PayloadOf } from '../store/event-types.ts'
import { sha256 } from '../store/hash.ts'
import { isObject } from '../store/structure.ts'
import type { TaskState } from '../store/task.ts'
import { readThread } from '../store/thread.ts'

type Actual = Omit<DefinitionCase['expect'], 'state'> & { state: TaskState }

type Problem =
  | { kind: 'stall'; event: string }
  | {
      kind:
        | 'missing'
        | 'unused'
        | 'unused_output'
        | 'action_result'
        | 'action_output'
      stage: string
      entry: number
    }
  | { kind: 'unused'; gate: string; opening: number }
  | { kind: 'path'; position: number }
  | { kind: 'state' | 'stage' | 'reason' }

/** Share one script across harnesses, sandboxes and replacement attempts. */
export function stageScript(
  stages: DefinitionCase['stages'],
  outputs: DefinitionCase['outputs'] = {},
) {
  const values = new Map(Object.entries(stages))
  const files = new Map(Object.entries(outputs))
  const entries = new Map<string, Map<string, number>>()
  const failures = new Map<string, string>()
  function take(env: SessionRecord['env']) {
    const stage = env.NIGEL_STAGE
    const key = env.NIGEL_IDEMPOTENCY_KEY
    if (!stage || !key) throw new Error('Missing stage or idempotency key')
    const keys = entries.get(stage) ?? new Map<string, number>()
    entries.set(stage, keys)
    const entry = keys.get(key) ?? keys.size + 1
    keys.set(key, entry)
    const value = values.get(stage)?.[entry - 1]
    if (typeof value === 'string')
      failures.set(`${env.NIGEL_RUN_ID}:${env.NIGEL_ATTEMPT}`, value)
    return { stage, entry, value, output: files.get(stage)?.[entry - 1] }
  }
  const script = (
    _turn: number,
    _message: string,
    { env }: Pick<SessionRecord, 'env'>,
  ): Step[] => {
    const { stage, entry, value: result, output } = take(env)
    if (result === undefined)
      return [
        { type: 'fail', text: `Missing result for ${stage} entry ${entry}` },
      ]
    const steps: Step[] = []
    for (const [path, text] of output ?? [])
      steps.push({ type: 'write', path, text })
    steps.push(
      typeof result === 'string'
        ? { type: 'fail', text: result }
        : { type: 'call', name: 'submit_result', args: { result } },
    )
    return steps
  }
  function answer({ env }: Command): CommandAnswer {
    // Setup and start can inherit a result variable from the definition.
    if (env.NIGEL_RESULT_FILE !== `${env.TMPDIR}/result.json`) return {}
    const { value, output } = take(env)
    if (value === undefined || typeof value === 'string')
      return {
        end: { kind: 'signaled', signal: 'SIGKILL' },
        ...(output && { output }),
      }
    if (typeof value.exit_code !== 'number') throw new Error('Unchecked action')
    return {
      end: { kind: 'exited', code: value.exit_code },
      ...(output && { output }),
      ...(value.result !== undefined && { result: value.result }),
    }
  }
  function problems() {
    const issues: Problem[] = []
    for (const stage of new Set([
      ...entries.keys(),
      ...values.keys(),
      ...files.keys(),
    ])) {
      const supplied = values.get(stage)?.length ?? 0
      const used = entries.get(stage)?.size ?? 0
      for (let entry = supplied + 1; entry <= used; entry++)
        issues.push({ kind: 'missing', stage, entry })
      for (let entry = used + 1; entry <= supplied; entry++)
        issues.push({ kind: 'unused', stage, entry })
      const outputs = files.get(stage)?.length ?? 0
      for (let entry = used + 1; entry <= outputs; entry++)
        issues.push({ kind: 'unused_output', stage, entry })
    }
    return issues
  }
  return { script, answer, problems, failures }
}

/** Start a checked case. The caller runs the fakes and polls until the task stops. */
export const startCase = Effect.fn('startCase')(function* (
  project: string,
  example: DefinitionCase,
  realActions = false,
) {
  const person = {
    writer: 'person',
    actor: { kind: 'user', id: 'test', name: 'test' },
  } as const
  const { files, ...task } = example.task
  const input = { ...task, project, ...person }
  const { id } = yield* Effect.scoped(
    Effect.gen(function* () {
      if (!files?.length) return yield* createTask(input)
      const blobs = yield* Blobs
      const { uploadId, promoted } = yield* beginUpload(
        blobs,
        yield* fileActions,
      )
      const entries = []
      for (const [path, text] of files) {
        const bytes = Buffer.from(text, 'utf8')
        yield* blobs.checkSpace(bytes.length)
        const digest = yield* blobs.put(
          uploadId,
          Stream.succeed(bytes),
          promoted,
        )
        entries.push({ path, size: bytes.length, digest })
      }
      return yield* createTask({ ...input, files: { uploadId, entries } })
    }),
  )
  const stages = realActions
    ? stageScript({})
    : stageScript(example.stages, example.outputs)
  const runs = new Map<string, string>()
  const results = new Map<string, PayloadOf<'run.ended'>['result']>()
  const artifacts = new Map<
    string,
    { path: string; size: number; digest: string }[]
  >()
  // The fakes stop without a result. Report the scripted reason on the same
  // attempt, so even a repeated end goes through the ordinary fence.
  const api = yield* inProcess
  const form: RunnerForm = {
    ...api,
    end: (input) => {
      const reason = stages.failures.get(`${input.run}:${input.attempt}`)
      return api.end(
        reason === undefined
          ? input
          : { ...input, outcome: { state: 'failed', reason } },
      )
    },
  }
  const gates = new Map(
    Object.entries(example.gates).map(([gate, answers]) => [
      gate,
      { answers, used: 0 },
    ]),
  )
  const expected = example.expect
  const db = yield* Database
  const path: string[] = []
  let after: string | undefined
  const live = yield* realActions
    ? Clock.Clock
    : TestClock.withLive(Clock.Clock)
  const limit = BigInt(defaults.cases.inactivityMs) * 1_000_000n
  let deadline = live.monotonicTimeNanosUnsafe() + limit
  let last = 'task.created'
  let state: TaskState = 'open'
  let actual: Actual | undefined
  function stall() {
    const stage = path.at(-1)
    return report({ state, path, ...(stage !== undefined && { stage }) }, [
      { kind: 'stall', event: last },
    ])
  }
  // Race only waits. Once a page wins, account for its progress before
  // checking the deadline again, even if the observer had to yield.
  const inactivity = Effect.gen(function* () {
    for (;;) {
      const left = deadline - live.monotonicTimeNanosUnsafe()
      if (left <= 0n) return
      yield* live.sleep(Duration.nanos(left))
    }
  })
  const observe = Effect.fnUntraced(function* () {
    while (!actual) {
      if (live.monotonicTimeNanosUnsafe() >= deadline) return stall()
      const events = yield* Effect.raceFirst(
        readThread(db, id, { class: 'process', after }),
        inactivity,
      )
      if (!events) return stall()
      const now = live.monotonicTimeNanosUnsafe()
      if (!events.length) return now >= deadline ? stall() : undefined
      for (const event of events) {
        after = event.cursor
        const previous = state
        if (event.type === 'task.blocked') state = 'blocked'
        if (event.type === 'task.unblocked' || event.type === 'gate.answered')
          state = 'open'
        if (event.type === 'gate.opened') state = 'waiting'
        if (
          previous !== state ||
          event.type === 'stage.entered' ||
          event.type === 'run.started' ||
          event.type === 'run.ended' ||
          event.type === 'gate.opened' ||
          event.type === 'gate.answered'
        ) {
          last = event.type
          deadline = now + limit
        }
        if (event.type === 'stage.entered')
          path.push((event.payload as PayloadOf<'stage.entered'>).stage)
        if (realActions && event.type === 'run.queued' && event.run)
          runs.set(event.run, (event.payload as PayloadOf<'run.queued'>).stage)
        if (realActions && event.type === 'run.ended' && event.run) {
          const stage = runs.get(event.run)
          if (stage)
            results.set(stage, (event.payload as PayloadOf<'run.ended'>).result)
        }
        if (realActions && event.type === 'artifact.added') {
          const file = event.payload as PayloadOf<'artifact.added'>
          if ('path' in file) {
            const files = artifacts.get(file.stage) ?? []
            files.push({
              path: file.path,
              size: file.size,
              digest: file.digest,
            })
            artifacts.set(file.stage, files)
          }
        }
        if (event.type === 'task.finished') actual = { state: 'finished', path }
        if (event.type === 'gate.opened') {
          const { gate, digest } = event.payload as PayloadOf<'gate.opened'>
          const script = gates.get(gate)
          const answer = script?.answers[script.used]
          if (!script || answer === undefined) {
            actual = { state: 'waiting', path, stage: gate }
            break
          }
          const input = {
            ...person,
            task: id,
            gate,
            digest,
            board: 'api',
            shown: 'none',
          } as const
          const respond =
            typeof answer === 'string'
              ? decideGate({
                  ...input,
                  decision: answer === 'approve' ? 'approved' : 'rejected',
                })
              : signalGate({ ...input, payload: answer.payload })
          const reply = yield* Effect.raceFirst(respond, inactivity)
          if (!reply) return stall()
          if ('refused' in reply)
            return yield* new TaskRefusedError({
              input: 'gate',
              message: `${gate} opening ${script.used + 1}: ${reply.refused}`,
            })
          script.used++
        }
        if (event.type === 'task.needs_decision') {
          const { stage, reason } =
            event.payload as PayloadOf<'task.needs_decision'>
          actual = {
            state: 'needs_decision',
            path,
            ...(stage !== undefined && { stage }),
            reason,
          }
        }
      }
    }
    return report(actual, [])
  })
  function report(actual: Actual, problems: Problem[]) {
    for (let i = 0; i < Math.max(path.length, expected.path.length); i++) {
      if (path[i] !== expected.path[i]) {
        problems.push({ kind: 'path', position: i + 1 })
        break
      }
    }
    for (const kind of ['state', 'stage', 'reason'] as const) {
      if (expected[kind] !== undefined && expected[kind] !== actual[kind])
        problems.push({ kind })
    }
    for (const [gate, { answers, used }] of gates) {
      for (let opening = used + 1; opening <= answers.length; opening++)
        problems.push({ kind: 'unused', gate, opening })
    }
    const actions = []
    if (realActions)
      for (const [stage, entries] of Object.entries(example.stages)) {
        const value = entries[0]
        const result = results.get(stage)
        const files = artifacts.get(stage) ?? []
        const exit_code =
          isObject(result) && typeof result.exit_code === 'number'
            ? result.exit_code
            : undefined
        actions.push({ stage, exit_code, files })
        if (
          !value ||
          typeof value === 'string' ||
          !isDeepStrictEqual(result, {
            ...(isObject(value.result) ? value.result : {}),
            ok: true,
            exit_code: value.exit_code,
          })
        )
          problems.push({ kind: 'action_result', stage, entry: 1 })
        const outputs = new Map(example.outputs?.[stage]?.[0])
        if (
          outputs.size !== files.length ||
          files.some((file) => {
            const text = outputs.get(file.path)
            return text === undefined || sha256(text) !== file.digest
          })
        )
          problems.push({ kind: 'action_output', stage, entry: 1 })
      }
    return {
      expected,
      actual,
      problems: problems.concat(stages.problems()),
      ...(realActions && { actions }),
    }
  }
  return {
    id,
    script: stages.script,
    answer: stages.answer,
    form,
    observe,
    inactivity,
  }
})
