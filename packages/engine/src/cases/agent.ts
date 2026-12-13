import { Effect } from 'effect'
import type { DefinitionCase } from '../definition/cases.ts'
import { decideGate, signalGate } from '../engine/answer.ts'
import { createTask } from '../engine/create.ts'
import { TaskRefusedError } from '../engine/errors.ts'
import type { SessionRecord, Step } from '../harness/fake.ts'
import { inProcess, type RunnerForm } from '../runner/api.ts'
import type { Command, CommandAnswer } from '../sandbox/fake.ts'
import { Database } from '../store/database.ts'
import type { PayloadOf } from '../store/event-types.ts'
import { readThread } from '../store/thread.ts'

type Problem =
  | {
      kind: 'missing' | 'unused' | 'unused_output'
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
    for (const [path, text] of Object.entries(output ?? {}))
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
) {
  const person = {
    writer: 'person',
    actor: { kind: 'user', id: 'test', name: 'test' },
  } as const
  const { id } = yield* createTask({
    ...example.task,
    project,
    ...person,
  })
  const stages = stageScript(example.stages, example.outputs)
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
  let actual: DefinitionCase['expect'] | undefined
  const observe = Effect.fnUntraced(function* () {
    while (!actual) {
      const events = yield* readThread(db, id, { class: 'process', after })
      if (!events.length) return undefined
      for (const event of events) {
        after = event.cursor
        if (event.type === 'stage.entered')
          path.push((event.payload as PayloadOf<'stage.entered'>).stage)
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
          const reply = yield* typeof answer === 'string'
            ? decideGate({
                ...input,
                decision: answer === 'approve' ? 'approved' : 'rejected',
              })
            : signalGate({ ...input, payload: answer.payload })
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
    const problems: Problem[] = []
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
    return { expected, actual, problems: problems.concat(stages.problems()) }
  })
  return { id, script: stages.script, answer: stages.answer, form, observe }
})
