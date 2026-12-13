import { Effect } from 'effect'
import type { DefinitionCase } from '../definition/cases.ts'
import { createTask } from '../engine/create.ts'
import type { SessionRecord, Step } from '../harness/fake.ts'
import type { Command, CommandAnswer } from '../sandbox/fake.ts'
import { Database } from '../store/database.ts'
import type { PayloadOf } from '../store/event-types.ts'
import { readThread } from '../store/thread.ts'

type Problem =
  | { kind: 'missing' | 'unused'; stage: string; entry: number }
  | { kind: 'path'; position: number }
  | { kind: 'state' | 'stage' | 'reason' }

/** Share one script across harnesses, sandboxes and replacement attempts. */
export function stageScript(stages: DefinitionCase['stages']) {
  const values = new Map(Object.entries(stages))
  const entries = new Map<string, Map<string, number>>()
  function take(env: SessionRecord['env']) {
    const stage = env.NIGEL_STAGE
    const key = env.NIGEL_IDEMPOTENCY_KEY
    if (!stage || !key) throw new Error('Missing stage or idempotency key')
    const keys = entries.get(stage) ?? new Map<string, number>()
    entries.set(stage, keys)
    const entry = keys.get(key) ?? keys.size + 1
    keys.set(key, entry)
    return { stage, entry, value: values.get(stage)?.[entry - 1] }
  }
  const script = (
    _turn: number,
    _message: string,
    { env }: Pick<SessionRecord, 'env'>,
  ): Step[] => {
    const { stage, entry, value: result } = take(env)
    if (result === undefined)
      return [
        { type: 'fail', text: `Missing result for ${stage} entry ${entry}` },
      ]
    return [{ type: 'call', name: 'submit_result', args: { result } }]
  }
  function answer({ env }: Command): CommandAnswer {
    // Setup and start can inherit a result variable from the definition.
    if (env.NIGEL_RESULT_FILE !== `${env.TMPDIR}/result.json`) return {}
    const { value } = take(env)
    if (!value) return { end: { kind: 'signaled', signal: 'SIGKILL' } }
    if (typeof value.exit_code !== 'number') throw new Error('Unchecked action')
    return {
      end: { kind: 'exited', code: value.exit_code },
      ...(value.result !== undefined && { result: value.result }),
    }
  }
  function problems() {
    const issues: Problem[] = []
    for (const stage of new Set([...entries.keys(), ...values.keys()])) {
      const supplied = values.get(stage)?.length ?? 0
      const used = entries.get(stage)?.size ?? 0
      for (let entry = supplied + 1; entry <= used; entry++)
        issues.push({ kind: 'missing', stage, entry })
      for (let entry = used + 1; entry <= supplied; entry++)
        issues.push({ kind: 'unused', stage, entry })
    }
    return issues
  }
  return { script, answer, problems }
}

/** Start a checked case. The caller runs the fakes and polls until the task stops. */
export const startCase = Effect.fn('startCase')(function* (
  project: string,
  example: DefinitionCase,
) {
  const { id } = yield* createTask({
    ...example.task,
    project,
    writer: 'person',
    actor: { kind: 'user', id: 'test', name: 'test' },
  })
  const stages = stageScript(example.stages)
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
          const { gate } = event.payload as PayloadOf<'gate.opened'>
          actual = { state: 'waiting', path, stage: gate }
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
    return { expected, actual, problems: problems.concat(stages.problems()) }
  })
  return { id, script: stages.script, answer: stages.answer, observe }
})
