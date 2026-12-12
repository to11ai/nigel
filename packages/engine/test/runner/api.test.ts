import { assert, describe, it } from '@effect/vitest'
import { DateTime, Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'
import { createTask } from '../../src/engine/create.ts'
import { cancelTask } from '../../src/engine/move.ts'
import {
  inProcess,
  type LostAnswer,
  losing,
  RunnerApi,
  type RunnerCall,
  type RunnerForm,
} from '../../src/runner/api.ts'
import { attemptEvents, reportAttempt } from '../../src/runner/runner.ts'
import { maskerOf, outputStream } from '../../src/runner/step.ts'
import { Database, NoAnswerError } from '../../src/store/database.ts'
import { applyProcess, chain, eventsOf, newTask } from '../helpers/engine.ts'
import { runner, steer } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'

/** A try of a call, at the time of the test clock in milliseconds. */
interface Try {
  readonly call: RunnerCall
  readonly at: number
}

// The form that records each try of a call in `tries` and hands it on.
const recorded = (form: RunnerForm, tries: Array<Try>): RunnerForm => {
  const record = <A, E>(call: RunnerCall, effect: Effect.Effect<A, E>) =>
    Effect.andThen(
      Effect.map(DateTime.now, (now) => {
        tries.push({ call, at: DateTime.toEpochMillis(now) })
      }),
      effect,
    )
  return {
    claim: (input) => record('claim', form.claim(input)),
    heartbeat: (input) => record('heartbeat', form.heartbeat(input)),
    append: (input) => record('append', form.append(input)),
    callTool: (input) => record('callTool', form.callTool(input)),
    end: (input) => record('end', form.end(input)),
    giveBack: (input) => record('giveBack', form.giveBack(input)),
    pause: (input) => record('pause', form.pause(input)),
    confirm: (input) => record('confirm', form.confirm(input)),
  }
}

// The service over the form in the process that loses the answers that
// `lost` names. It gives the service and each try that the service made.
const service = (lost: ReadonlyArray<LostAnswer>) =>
  Effect.gen(function* () {
    const tries: Array<Try> = []
    const form = recorded(yield* losing(yield* inProcess, lost), tries)
    const api = yield* Effect.provide(
      Effect.service(RunnerApi),
      RunnerApi.layer(Effect.succeed(form)),
    )
    return { api, tries }
  })

// A task at the agent stage `plan` of `chain`, whose run the service
// claimed.
const claimedBy = (api: RunnerApi['Service']) =>
  Effect.gen(function* () {
    const { project } = yield* applyProcess(chain)
    const { id: task } = yield* createTask(newTask(project))
    const claimed = yield* api.claim(runner)
    assert.isDefined(claimed)
    return { task, run: claimed.run }
  })

// Runs `call` and moves the test clock a second at a time until the call
// has its answer. Why in steps: a try waits for the database in real time,
// and the clock moves past a pause only after the pause began.
const answered = <A, E>(call: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(call)
    while (fiber.pollUnsafe() === undefined) {
      yield* TestClock.withLive(Effect.sleep('5 millis'))
      yield* TestClock.adjust('1 second')
    }
    return yield* Fiber.join(fiber)
  })

const callsOf = (tries: ReadonlyArray<Try>, call: RunnerCall) =>
  tries.filter((tried) => tried.call === call).length

describe('the runner API as a service', () => {
  it.effect(
    'repeats a call that got no answer after 1 s, then after twice the pause before, 15 s at most',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { api, tries } = yield* service(
            Array.from({ length: 6 }, () => ({
              call: 'heartbeat' as const,
              when: 'before' as const,
            })),
          )
          const { run } = yield* claimedBy(api)
          const beat = yield* Effect.forkChild(
            api.heartbeat({ attempts: [{ run, attempt: 1, activeMs: 1 }] }),
          )
          // Why: the first try comes before the clock moves.
          yield* TestClock.withLive(Effect.sleep('5 millis'))
          const beats = () =>
            tries.filter(({ call }) => call === 'heartbeat').map(({ at }) => at)
          // Each pause passes one millisecond short, and no try comes.
          for (const [made, pause] of [
            1000, 2000, 4000, 8000, 15_000, 15_000,
          ].entries()) {
            yield* TestClock.adjust(pause - 1)
            assert.strictEqual(beats().length, made + 1)
            yield* TestClock.adjust(1)
          }
          assert.deepStrictEqual(yield* Fiber.join(beat), [
            { run, attempt: 1, alive: true, steering: [] },
          ])
          assert.deepStrictEqual(
            beats(),
            [0, 1000, 3000, 7000, 15_000, 30_000, 45_000],
          )
        }),
      ),
  )

  it.effect.each(['before', 'after'] as const)(
    'does not repeat a claim whose answer was lost %s it was carried out',
    (when) =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          yield* createTask(newTask(project))
          const { api, tries } = yield* service([{ call: 'claim', when }])
          assert.instanceOf(
            yield* Effect.flip(api.claim(runner)),
            NoAnswerError,
          )
          assert.strictEqual(callsOf(tries, 'claim'), 1)
          const [row] = yield* (yield* Database).query('select state from runs')
          assert.strictEqual(
            row?.state,
            when === 'before' ? 'queued' : 'running',
          )
        }),
      ),
  )

  it.effect(
    'does not repeat a call that the runner API answered with an error',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { api, tries } = yield* service([])
          const { run } = yield* claimedBy(api)
          assert.deepInclude(
            yield* Effect.flip(
              api.end({
                run,
                attempt: 1,
                activeMs: 1,
                outcome: { state: 'failed', reason: 'no_such_reason' },
              }),
            ),
            { _tag: 'RunnerInputError', input: 'reason' },
          )
          assert.deepInclude(
            yield* Effect.flip(api.giveBack({ run, attempt: 2, activeMs: 1 })),
            { _tag: 'NotFoundError' },
          )
          assert.strictEqual(callsOf(tries, 'end'), 1)
          assert.strictEqual(callsOf(tries, 'giveBack'), 1)
        }),
      ),
  )

  it.effect(
    'stores a batch once whose first answer was lost after it was stored',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { api, tries } = yield* service([
            { call: 'append', when: 'after' },
          ])
          const { task, run } = yield* claimedBy(api)
          const stored = yield* answered(
            api.append({
              run,
              attempt: 1,
              key: 'k1',
              events: [{ type: 'agent.message', payload: { text: 'hi' } }],
            }),
          )
          // The repeat finds the batch stored under its key.
          assert.deepStrictEqual(stored, { stored: false })
          assert.strictEqual(callsOf(tries, 'append'), 2)
          const messages = (yield* eventsOf(task)).filter(
            ({ type }) => type === 'agent.message',
          )
          assert.deepStrictEqual(
            messages.map(({ payload }) => payload),
            [{ text: 'hi' }],
          )
        }),
      ),
  )

  it.effect(
    'carries out a tool call once, and its repeat gets the kept reply',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { api, tries } = yield* service([
            { call: 'callTool', when: 'after' },
          ])
          const { task, run } = yield* claimedBy(api)
          const reply = yield* answered(
            api.callTool({
              run,
              attempt: 1,
              id: 'call-1',
              tool: 'post_update',
              arguments: { text: 'halfway' },
            }),
          )
          assert.deepInclude(reply, { ok: true })
          assert.strictEqual(callsOf(tries, 'callTool'), 2)
          const updates = (yield* eventsOf(task)).filter(
            ({ type }) => type === 'update.posted',
          )
          assert.strictEqual(updates.length, 1)
        }),
      ),
  )

  for (const outcome of [
    'giveBack',
    { state: 'failed', reason: 'outcome_unknown' },
  ] as const) {
    it.effect(
      `flushes stopped command output before ${outcome === 'giveBack' ? 'give-back' : 'outcome_unknown'}`,
      () =>
        withStore(() =>
          Effect.gen(function* () {
            const { api } = yield* service([])
            const { task, run } = yield* claimedBy(api)
            const events = attemptEvents(api, run, 1)
            const output = outputStream(maskerOf([]), {
              command: 'prepare',
              phase: 'setup',
              stream: 'out',
            })
            yield* events.writeOutput(
              output.read(Buffer.from(`${'a'.repeat(1024 * 1024)}end`)),
            )
            yield* reportAttempt(
              api,
              { run, attempt: 1, activeMs: 42 },
              outcome,
              events,
            )
            const thread = yield* eventsOf(task)
            const report = thread.findIndex(
              (e) =>
                e.type ===
                (outcome === 'giveBack' ? 'run.released' : 'run.ended'),
            )
            assert.isAbove(report, 0)
            const sent = thread
              .slice(0, report)
              .filter((e) => e.type === 'setup.output')
            assert.deepStrictEqual(sent[48]?.payload, { left_out: 3 })
            assert.deepInclude(sent.at(-1)?.payload, {
              text: `${'a'.repeat(16381)}end`,
            })
          }),
        ),
    )
  }

  it.effect('confirms a refused repeat without giving the run back twice', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { api, tries } = yield* service([
          { call: 'giveBack', when: 'after' },
        ])
        const { task, run } = yield* claimedBy(api)
        yield* answered(
          reportAttempt(
            api,
            { run, attempt: 1, activeMs: 42 },
            'giveBack',
            attemptEvents(api, run, 1),
          ),
        )
        assert.strictEqual(callsOf(tries, 'giveBack'), 2)
        assert.strictEqual(callsOf(tries, 'confirm'), 1)
        const events = yield* eventsOf(task)
        assert.lengthOf(
          events.filter((e) => e.type === 'run.released'),
          1,
        )
        assert.deepInclude(yield* api.claim(runner), { run, attempt: 2 })
      }),
    ),
  )

  it.effect.each(['end', 'giveBack'] as const)(
    'answers the repeat of %s whose first try went through with the refusal of an ended attempt',
    (call) =>
      withStore(() =>
        Effect.gen(function* () {
          const { api, tries } = yield* service([{ call, when: 'after' }])
          const { run } = yield* claimedBy(api)
          const refused = yield* answered(
            Effect.flip(
              call === 'end'
                ? api.end({
                    run,
                    attempt: 1,
                    activeMs: 1,
                    outcome: { state: 'failed', reason: 'setup_failed' },
                  })
                : api.giveBack({ run, attempt: 1, activeMs: 1 }),
            ),
          )
          assert.deepInclude(refused, {
            _tag: 'AttemptRefusedError',
            why: 'ended',
          })
          assert.strictEqual(callsOf(tries, call), 2)
        }),
      ),
  )

  it.effect(
    'pauses a waiting attempt once, and its repeat is refused as an ended attempt',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { api, tries } = yield* service([
            { call: 'pause', when: 'after' },
          ])
          const { task, run } = yield* claimedBy(api)
          yield* api.callTool({
            run,
            attempt: 1,
            id: 'ask-1',
            tool: 'ask',
            arguments: { questions: [{ text: 'Which port?' }] },
          })
          const refused = yield* answered(
            Effect.flip(
              api.pause({
                run,
                attempt: 1,
                activeMs: 1,
                reason: 'warm_period',
              }),
            ),
          )
          assert.deepInclude(refused, {
            _tag: 'AttemptRefusedError',
            why: 'ended',
          })
          assert.strictEqual(callsOf(tries, 'pause'), 2)
          const paused = (yield* eventsOf(task)).filter(
            ({ type }) => type === 'run.paused',
          )
          assert.strictEqual(paused.length, 1)
        }),
      ),
  )

  it.effect(
    'answers the repeat of a confirmation whose first try went through as it did',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { api, tries } = yield* service([
            { call: 'confirm', when: 'after' },
          ])
          const { task, run } = yield* claimedBy(api)
          yield* cancelTask({ task, writer: 'person', actor: alice })
          const confirmed = yield* answered(
            api.confirm({ run, attempt: 1, activeMs: 1 }),
          )
          assert.deepStrictEqual(confirmed, {
            held: true,
            keep: true,
          })
          assert.strictEqual(callsOf(tries, 'confirm'), 2)
          const over = (yield* eventsOf(task)).filter(
            ({ type }) => type === 'run.over',
          )
          assert.strictEqual(over.length, 1)
        }),
      ),
  )

  it.effect(
    'gives the steering messages again to a heartbeat that is repeated',
    () =>
      withStore(({ owner }) =>
        Effect.gen(function* () {
          const { api, tries } = yield* service([
            { call: 'heartbeat', when: 'after' },
          ])
          const { task, run } = yield* claimedBy(api)
          yield* steer(owner, {
            task,
            run,
            number: 1,
            kind: 'comment',
            text: 'Comment from alice: hi',
          })
          const beat = yield* answered(
            api.heartbeat({ attempts: [{ run, attempt: 1, activeMs: 1 }] }),
          )
          assert.deepStrictEqual(beat, [
            {
              run,
              attempt: 1,
              alive: true,
              steering: [
                { id: 1, kind: 'comment', text: 'Comment from alice: hi' },
              ],
            },
          ])
          assert.strictEqual(callsOf(tries, 'heartbeat'), 2)
        }),
      ),
  )
})
