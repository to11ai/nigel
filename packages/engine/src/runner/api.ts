// The runner reaches the engine through one service, which repeats a call
// that got no answer (see A call that got no answer in
// docs/design/implementation.md#api-and-cli).

import { Context, Duration, Effect, Layer, Ref } from 'effect'
import { appendEvents } from '../runs/append.ts'
import { claimRun } from '../runs/claim.ts'
import { confirmOver } from '../runs/confirm.ts'
import { endAttempt } from '../runs/end.ts'
import { giveBack } from '../runs/give-back.ts'
import { heartbeat } from '../runs/heartbeat.ts'
import { pauseAttempt } from '../runs/pause.ts'
import { callTool } from '../runs/tool-call.ts'
import { NoAnswerError } from '../store/database.ts'
import { defaults } from '../store/defaults.ts'

// The function of the runner API for each call of a runner.
const ways = {
  claim: claimRun,
  heartbeat,
  append: appendEvents,
  callTool,
  end: endAttempt,
  giveBack,
  pause: pauseAttempt,
  confirm: confirmOver,
}

type Ways = typeof ways

/** The name of a call of a runner. */
export type RunnerCall = keyof Ways

type Input<K extends RunnerCall> = Parameters<Ways[K]>[0]
type Reply<K extends RunnerCall> = Effect.Success<ReturnType<Ways[K]>>
type Fault<K extends RunnerCall> = Effect.Error<ReturnType<Ways[K]>>

/**
 * A form of the runner API: each call is one try, which fails with
 * `NoAnswerError` when it got no answer.
 */
export type RunnerForm = {
  readonly [K in RunnerCall]: (
    input: Input<K>,
  ) => Effect.Effect<Reply<K>, Fault<K>>
}

/**
 * The calls of a runner as the service answers them. A call but the claim
 * has its answer or an error of the runner API that is an answer.
 */
export type RunnerCalls = {
  readonly [K in RunnerCall]: (
    input: Input<K>,
  ) => Effect.Effect<
    Reply<K>,
    K extends 'claim' ? Fault<K> : Exclude<Fault<K>, NoAnswerError>
  >
}

// Tries `call` until it gets an answer: after 1 s, then after twice the
// pause before, up to the longest. Why the cast: the type check cannot take
// `NoAnswerError` out of an error type that is a parameter.
const repeated = <A, E extends { readonly _tag: string }>(
  call: Effect.Effect<A, E>,
  pauseMs: number = defaults.noAnswer.firstPauseMs,
): Effect.Effect<A, Exclude<E, NoAnswerError>> =>
  Effect.catchIf(
    call,
    (fault): fault is Extract<E, NoAnswerError> =>
      fault instanceof NoAnswerError,
    () =>
      Effect.andThen(
        Effect.sleep(Duration.millis(pauseMs)),
        repeated(call, Math.min(pauseMs * 2, defaults.noAnswer.longestPauseMs)),
      ),
  ) as Effect.Effect<A, Exclude<E, NoAnswerError>>

/**
 * The runner API as the runner reaches it. Every call but the claim is
 * repeated with the arguments of its first try until it gets an answer. A
 * claim that got no answer fails with `NoAnswerError`. Why not repeated: the
 * next claim is a new one. Every other error is an answer and is not
 * repeated. The runner holds no repeat of its own.
 */
export class RunnerApi extends Context.Service<RunnerApi, RunnerCalls>()(
  '@nigel/engine/runner/RunnerApi',
) {
  /** Makes the service over a form. */
  static readonly make = (form: RunnerForm) =>
    RunnerApi.of({
      claim: form.claim,
      heartbeat: (input) => repeated(form.heartbeat(input)),
      append: (input) => repeated(form.append(input)),
      callTool: (input) => repeated(form.callTool(input)),
      end: (input) => repeated(form.end(input)),
      giveBack: (input) => repeated(form.giveBack(input)),
      pause: (input) => repeated(form.pause(input)),
      confirm: (input) => repeated(form.confirm(input)),
    })

  /** The service over the form that `form` makes. */
  static readonly layer = <R>(form: Effect.Effect<RunnerForm, never, R>) =>
    Layer.effect(RunnerApi, Effect.map(form, RunnerApi.make))
}

/**
 * The form that calls the functions of the runner API in the same process,
 * with the database and the clock that it is made with.
 */
export const inProcess = Effect.map(
  Effect.context<Effect.Services<ReturnType<Ways[RunnerCall]>>>(),
  (context): RunnerForm => ({
    claim: (input) => Effect.provideContext(ways.claim(input), context),
    heartbeat: (input) => Effect.provideContext(ways.heartbeat(input), context),
    append: (input) => Effect.provideContext(ways.append(input), context),
    callTool: (input) => Effect.provideContext(ways.callTool(input), context),
    end: (input) => Effect.provideContext(ways.end(input), context),
    giveBack: (input) => Effect.provideContext(ways.giveBack(input), context),
    pause: (input) => Effect.provideContext(ways.pause(input), context),
    confirm: (input) => Effect.provideContext(ways.confirm(input), context),
  }),
)

/** An answer that the form for tests loses. */
export interface LostAnswer {
  readonly call: RunnerCall
  /**
   * Before: the try is not carried out. After: it is carried out, and its
   * answer, a reply or an error, is lost.
   */
  readonly when: 'before' | 'after'
}

/**
 * The form for tests: it wraps `form` and loses the answers that `lost`
 * names. Each try of a call takes the first answer of the list that names
 * the call and loses it, and a call that the list no longer names is handed
 * on. A lost answer is a `NoAnswerError`.
 */
export const losing = Effect.fnUntraced(function* (
  form: RunnerForm,
  lost: ReadonlyArray<LostAnswer>,
) {
  const left = yield* Ref.make(lost)
  const tried = <A, E>(call: RunnerCall, attempt: Effect.Effect<A, E>) =>
    Effect.flatMap(
      Ref.modify(left, (answers) => {
        const index = answers.findIndex((answer) => answer.call === call)
        return [
          answers[index]?.when,
          answers.filter((_, place) => place !== index),
        ] as const
      }),
      (when): Effect.Effect<A, E | NoAnswerError> => {
        const noAnswer = new NoAnswerError({
          message: `the form for tests lost the answer of a call ${call} ${when} it was carried out`,
          cause: undefined,
        })
        if (when === 'before') return Effect.fail(noAnswer)
        if (when === 'after') {
          return attempt.pipe(
            Effect.catch(() => Effect.void),
            Effect.andThen(Effect.fail(noAnswer)),
          )
        }
        return attempt
      },
    )
  return {
    claim: (input) => tried('claim', form.claim(input)),
    heartbeat: (input) => tried('heartbeat', form.heartbeat(input)),
    append: (input) => tried('append', form.append(input)),
    callTool: (input) => tried('callTool', form.callTool(input)),
    end: (input) => tried('end', form.end(input)),
    giveBack: (input) => tried('giveBack', form.giveBack(input)),
    pause: (input) => tried('pause', form.pause(input)),
    confirm: (input) => tried('confirm', form.confirm(input)),
  } satisfies RunnerForm
})
