// An agent calls an engine tool, and the tool server sends the call with
// its attempt and its id (see The engine tools in
// docs/design/tasks-and-process.md#what-an-agent-can-do).

import { Effect, Schema } from 'effect'
import type { AgentStage } from '../definition/stage.ts'
import { skipRunQuestions } from '../engine/end-questions.ts'
import { recordEnd } from '../engine/end-run.ts'
import { engine } from '../engine/enter.ts'
import { AskablePeople } from '../engine/people.ts'
import { type EngineToolReply, engineTools } from '../engine/tools.ts'
import { defaults } from '../store/defaults.ts'
import type { Actor } from '../store/event.ts'
import type { PayloadOf } from '../store/event-types.ts'
import { Name, Text } from '../store/input.ts'
import { isObject, isRemovalMark } from '../store/structure.ts'
import { type TaskContext, withTask } from '../store/with-task.ts'
import { declaredStage, schemaErrors } from './end.ts'
import { RunnerInputError } from './errors.ts'
import {
  checkAttempt,
  type LockedRun,
  redirectPending,
  taskOfRun,
} from './fence.ts'
import { ReadFile, runnerInput, validFile } from './input.ts'
import { formErrors, type ResultError } from './result-form.ts'

// Why the id first: a call whose id holds a zero character is refused by
// its id, also when it names a run that is not there.
const ToolCall = Schema.Struct({
  /** The id that the tool server gives the call and each repeat of it. */
  id: Text,
  run: Name.run,
  attempt: Schema.Number,
  // Why plain: the call compares the name with the names of the tools, and
  // the tool decodes its arguments.
  tool: Schema.String,
  arguments: Schema.Unknown,
  /**
   * The file that the runner read for the path among the arguments: the
   * SHA-256 of its bytes in hex and its size in bytes. Why from the runner:
   * the engine takes neither from the agent.
   */
  file: Schema.optionalKey(ReadFile),
})

/** A call of an engine tool for an attempt. */
export type ToolCall = typeof ToolCall.Type

/** What a tool call answers the agent. */
export type ToolReply =
  | EngineToolReply
  | {
      readonly ok: false
      readonly fault: 'result_invalid'
      readonly message: string
      readonly errors: ReadonlyArray<ResultError>
    }
  | {
      readonly ok: false
      readonly fault: 'unknown_tool' | 'limit' | 'redirect_pending'
      readonly message: string
    }

/** The schema of the result of an agent stage that declares none. */
export const noFields = { type: 'object', additionalProperties: false }

/**
 * Carries out a tool call behind the fence of its attempt, in one change to
 * the task of the run. A call whose id is kept gives the kept reply and
 * writes nothing, also after its attempt ended. A call that appends an event keeps its reply under its
 * run and its id in the same change; one that appends nothing keeps
 * nothing. An unknown tool and arguments that do not fit are a reply that
 * names the fault. A call with an empty id, or with an id that holds a
 * zero character, is a `RunnerInputError`, and so is a call with a file
 * whose digest or size has another form.
 */
export const callTool = runnerInput(ToolCall, (call) =>
  Effect.gen(function* () {
    if (call.id === '') {
      return yield* new RunnerInputError({
        input: 'id',
        message: 'a tool call has an id, which is not empty',
      })
    }
    const { file } = call
    if (file !== undefined && !validFile(file)) {
      return yield* new RunnerInputError({
        input: 'file',
        message:
          'the file of a tool call has the SHA-256 of its bytes as 64 hex characters in lower case and its size as a whole number of bytes',
      })
    }
    const task = yield* taskOfRun(call.run)
    // Why before withTask: reading who can be asked can wait.
    const people =
      call.tool === 'ask'
        ? new Set(yield* (yield* AskablePeople).names(task))
        : undefined
    return yield* withTask(task, (context) =>
      Effect.gen(function* () {
        // Why before the fence: a repeat is the same call and no later
        // write, also when the call ended the attempt.
        const kept = yield* keptReply(context, call.run, call.id)
        if (kept !== undefined) return kept
        const run = yield* checkAttempt(context, call.run, call.attempt)
        const tool = Object.hasOwn(engineTools, call.tool)
          ? engineTools[call.tool]
          : undefined
        if (
          (call.tool !== 'submit_result' && tool === undefined) ||
          run.kind !== 'agent'
        ) {
          return {
            ok: false,
            fault: 'unknown_tool',
            message:
              run.kind === 'agent'
                ? `nigel has no tool ${call.tool}`
                : 'an action run calls no engine tool',
          } satisfies ToolReply
        }
        // Why before every check of the tool: the agent works on an instruction
        // that an owner just replaced. A result would carry the task on with
        // that work, a question would ask about it, and a refused result
        // would count.
        if (
          (call.tool === 'submit_result' || call.tool === 'ask') &&
          (yield* redirectPending(context, run.id))
        ) {
          return {
            ok: false,
            fault: 'redirect_pending',
            message:
              'An owner redirected you, and the new instruction has not reached you yet. End your turn now. It comes in your next turn, and nothing is taken before.',
          } satisfies ToolReply
        }
        if (tool !== undefined) {
          const declared = yield* declaredStage(context, run.stage)
          const { reply, appended } = yield* tool(
            context,
            {
              id: run.id,
              stage: run.stage,
              attempt: call.attempt,
              actor: { kind: 'agent', id: String(declared?.agent) },
              selectors: declared?.files as AgentStage['files'],
              resultSources: run.resultSources,
              result: run.result,
              people,
              ...(file === undefined ? {} : { file }),
            },
            call.arguments,
          ).pipe(
            // Why a fault of the engine: a tool mends every text that it
            // takes, so the canonical form takes its payload.
            Effect.catchTag('CanonicalError', (error) => Effect.die(error)),
          )
          if (appended) yield* keepReply(context, run.id, call.id, reply, null)
          return reply satisfies ToolReply
        }
        const args = call.arguments
        if (
          !isObject(args) ||
          Object.keys(args).length !== 1 ||
          !Object.hasOwn(args, 'result')
        ) {
          return {
            ok: false,
            fault: 'arguments',
            message:
              'submit_result takes one argument, result, which holds the result',
          } satisfies ToolReply
        }
        return yield* submitResult(context, run, call, args.result)
      }),
    )
  }),
)

// Checks the result in the order of the design: its form, then its schema,
// or an object without fields when the stage declares none. A valid result
// is kept on the run. A refused one appends `result.rejected`, and the last
// refused result of the run fails it in the same change. A run that handed
// in the most valid results is refused every further result, and nothing is
// appended or kept.
const submitResult = Effect.fnUntraced(function* (
  context: TaskContext,
  run: LockedRun,
  call: ToolCall,
  result: unknown,
) {
  const { tx, task, append } = context
  const attempt = call.attempt
  // Why a limit: each valid result is a process event that is never
  // deleted, and an agent in a loop would add one with each call.
  const [submitted] = yield* tx.query(
    `select count(*)::int as n from events
      where task = $1 and run = $2 and type = 'result.submitted'`,
    [task.id, run.id],
  )
  const limit = defaults.run.validResults
  if (Number(submitted?.n) >= limit) {
    const kept = run.result === null ? '' : ', and the newest one is kept'
    return {
      ok: false,
      fault: 'limit',
      message: `A run hands in at most ${limit} valid results${kept}. End your turn.`,
    } satisfies ToolReply
  }
  const declared = yield* declaredStage(context, run.stage)
  const actor: Actor = { kind: 'agent', id: String(declared?.agent) }
  const form = yield* formErrors(result, 'you push')
  const errors =
    form.length > 0
      ? form
      : yield* schemaErrors(run.stage, declared?.result ?? noFields, result)
  if (errors.length === 0) {
    yield* tx.query(
      `update runs set result = $2, state = 'running' where id = $1`,
      [run.id, JSON.stringify(result)],
    )
    yield* append({
      type: 'result.submitted',
      payload: {
        stage: run.stage,
        result: result as PayloadOf<'result.submitted'>['result'],
      },
      actor,
      trust: 'agent',
      run: run.id,
      attempt,
    })
    yield* skipRunQuestions(context, run.id, 'result')
    const reply = {
      ok: true,
      message:
        'The result is kept. End your turn. A later valid result would take its place.',
    } satisfies ToolReply
    yield* keepReply(context, run.id, call.id, reply, null)
    return reply
  }
  const rejected = yield* append({
    type: 'result.rejected',
    payload: { errors },
    actor,
    trust: 'agent',
    run: run.id,
    attempt,
  })
  const [counted] = yield* tx.query(
    `select count(*)::int as n from events
      where task = $1 and run = $2 and type = 'result.rejected'`,
    [task.id, run.id],
  )
  const last = Number(counted?.n) >= defaults.run.refusedResults
  const reply = {
    ok: false,
    fault: 'result_invalid',
    message: last
      ? `The result does not fit. This was the ${ordinal(defaults.run.refusedResults)} refused result of the run, and the run failed.`
      : 'The result does not fit. Fix it and hand it in again.',
  } as const
  yield* keepReply(context, run.id, call.id, reply, rejected.cursor)
  if (last) {
    // Why held: the runner still holds the attempt, so the run is not yet
    // known to be over.
    yield* recordEnd(context, {
      run: run.id,
      attempt,
      outcome: { state: 'failed', reason: 'result_invalid' },
      actor: engine,
      held: true,
    })
  }
  return { ...reply, errors } satisfies ToolReply
})

const ordinal = (n: number) =>
  ({ 1: 'first', 2: 'second', 3: 'third' })[n] ?? `${n}th`

// Keeps the reply of a call under its run and its id. A refused result
// keeps the cursor of its `result.rejected` in place of its errors.
const keepReply = (
  context: TaskContext,
  run: string,
  id: string,
  // Why without errors: they are read from the result.rejected.
  reply: Omit<ToolReply, 'errors'>,
  rejected: string | null,
) =>
  context.tx.query(
    `insert into tool_replies (run, id, reply, rejected)
     values ($1, $2, $3, $4)`,
    [run, id, JSON.stringify(reply), rejected],
  )

// The kept reply of a call, or nothing. The errors of a refused result are
// read from its `result.rejected`, so a removal of that payload empties
// them.
const keptReply = Effect.fnUntraced(function* (
  context: TaskContext,
  run: string,
  id: string,
) {
  const { tx, task } = context
  const [row] = yield* tx.query(
    'select reply, rejected from tool_replies where run = $1 and id = $2',
    [run, id],
  )
  if (row === undefined) return undefined
  const reply = row.reply as ToolReply
  if (row.rejected === null) return reply
  const [event] = yield* tx.query(
    'select payload from events where task = $1 and cursor = $2',
    [task.id, row.rejected],
  )
  const payload: unknown = event?.payload
  const errors =
    isObject(payload) &&
    !isRemovalMark(payload) &&
    Array.isArray(payload.errors)
      ? (payload.errors as ReadonlyArray<ResultError>)
      : []
  return { ...reply, errors } as ToolReply
})
