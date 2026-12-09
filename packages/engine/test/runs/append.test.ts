import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import { moveTask } from '../../src/engine/move.ts'
import { type AppendedEvent, appendEvents } from '../../src/runs/append.ts'
import { Database } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import { readThread } from '../../src/store/thread.ts'
import { applyProcess, chain, newTask } from '../helpers/engine.ts'
import { claimed, passing, report } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'

// The events of a thread from a position on, with who wrote them.
const writtenFrom = (task: string, from: number) =>
  Effect.gen(function* () {
    const events = yield* readThread(yield* Database, task)
    return events
      .slice(from)
      .map(({ type, class: kind, payload, actor, trust, attempt }) => ({
        type,
        class: kind,
        payload,
        actor,
        trust,
        attempt,
      }))
  })

const countOf = (task: string) =>
  Effect.gen(function* () {
    return (yield* readThread(yield* Database, task)).length
  })

const usageOf = (run: string) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      'select usage from runs where id = $1',
      [run],
    )
    return row?.usage
  })

// A task at its agent stage `plan`, whose run a runner claimed.
const claimedPlan = Effect.gen(function* () {
  const { project } = yield* applyProcess(chain)
  const { id } = yield* createTask(newTask(project))
  const attempt = yield* claimed
  assert.strictEqual(attempt.task, id)
  return attempt
})

const append = (
  of: { readonly run: string; readonly attempt: number },
  key: string,
  events: ReadonlyArray<AppendedEvent>,
) => appendEvents({ run: of.run, attempt: of.attempt, key, events })

const message = (text: string): AppendedEvent => ({
  type: 'agent.message',
  payload: { text },
})

const planner = { kind: 'agent', id: 'planner' }
const runner = { kind: 'runner', id: 'runner-1' }

describe('a batch of a runner', () => {
  it.effect('is stored once for its run and its key', () =>
    withStore(() =>
      Effect.gen(function* () {
        const plan = yield* claimedPlan
        const from = yield* countOf(plan.task)
        const batch = [message('one'), message('two')]
        assert.deepStrictEqual(yield* append(plan, 'k1', batch), {
          stored: true,
        })
        assert.deepStrictEqual(yield* append(plan, 'k1', batch), {
          stored: false,
        })
        yield* append(plan, 'k2', [message('three')])
        const texts = (yield* writtenFrom(plan.task, from)).map(
          ({ payload }) => (payload as { text: string }).text,
        )
        assert.deepStrictEqual(texts, ['one', 'two', 'three'])
      }),
    ),
  )

  it.effect(
    'sets the actor and the level from the type and the attempt, whatever the payload says',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const plan = yield* claimedPlan
          const from = yield* countOf(plan.task)
          yield* append(plan, 'k1', [
            {
              type: 'setup.output',
              payload: {
                command: 'npm ci',
                phase: 'setup',
                stream: 'out',
                text: 'added 3 packages',
              },
            },
            message('I read the code.'),
            {
              type: 'tool.call',
              payload: {
                id: 't1',
                kind: 'execute',
                title: 'npm test',
                status: 'started',
              },
            },
            { type: 'usage', payload: { tokens: [] } },
            { type: 'harness.notice', payload: { text: 'model changed' } },
            {
              type: 'run.tools',
              payload: {
                // Neither the runner nor the attempt is taken from here.
                runner: 'someone-else',
                attempt: 7,
                servers: [
                  {
                    name: 'nigel',
                    tools: [{ name: 'submit_result', digest: 'a'.repeat(64) }],
                  },
                ],
              },
            },
            {
              type: 'session.compacted',
              payload: { attempt: 7, summary: 'what was done so far' },
            },
          ])
          const written = yield* writtenFrom(plan.task, from)
          assert.deepStrictEqual<unknown>(
            written.map(({ type, class: kind, actor, trust, attempt }) => ({
              type,
              kind,
              actor,
              trust,
              attempt,
            })),
            [
              ['setup.output', 'stream', runner, 'external'],
              ['agent.message', 'stream', planner, 'agent'],
              ['tool.call', 'stream', planner, 'agent'],
              ['usage', 'stream', planner, 'agent'],
              ['harness.notice', 'stream', runner, 'external'],
              ['run.tools', 'process', runner, 'external'],
              ['session.compacted', 'process', planner, 'agent'],
            ].map(([type, kind, actor, trust]) => ({
              type,
              kind,
              actor,
              trust,
              attempt: 1,
            })),
          )
          assert.deepInclude(written[5]?.payload, {
            runner: 'runner-1',
            attempt: 1,
          })
          assert.deepStrictEqual(written[6]?.payload, {
            attempt: 1,
            summary: 'what was done so far',
          })
        }),
      ),
  )

  it.effect.each([
    [
      'a type that a runner does not append',
      { type: 'run.ended', payload: {} },
    ],
    ['a type that is not registered', { type: 'agent.thought', payload: {} }],
    [
      'a payload that does not fit its type',
      { type: 'agent.message', payload: { text: 1 } },
    ],
    [
      'a payload that the canonical form refuses',
      { type: 'agent.message', payload: { text: 'half \ud800 of a pair' } },
    ],
    [
      'an agent message above 64 KB',
      message('x'.repeat(defaults.runs.textBytes + 1)),
    ],
    [
      'a summary above 64 KB',
      {
        type: 'session.compacted',
        payload: { summary: 'é'.repeat(defaults.runs.textBytes / 2 + 1) },
      },
    ],
    [
      'an output event above 16 KB',
      {
        type: 'action.output',
        payload: {
          command: 'npm test',
          stream: 'error',
          text: 'x'.repeat(defaults.runs.eventBytes + 1),
        },
      },
    ],
    [
      'a tool call event above 16 KB',
      {
        type: 'tool.call',
        payload: {
          id: 't1',
          kind: 'execute',
          title: 'x'.repeat(defaults.runs.eventBytes),
          status: 'started',
        },
      },
    ],
  ] as const)(
    'refuses the whole batch for %s, and names the event',
    ([, refused]) =>
      withStore(() =>
        Effect.gen(function* () {
          const plan = yield* claimedPlan
          const before = yield* countOf(plan.task)
          const error = yield* Effect.flip(
            append(plan, 'k1', [
              message('kept back'),
              refused as unknown as AppendedEvent,
            ]),
          )
          assert.deepInclude(error, {
            _tag: 'RunnerInputError',
            input: 'events',
            event: 1,
          })
          assert.strictEqual(yield* countOf(plan.task), before)
          // The key was not stored either: a batch that fits is taken under it.
          assert.deepStrictEqual(
            yield* append(plan, 'k1', [message('kept back')]),
            { stored: true },
          )
        }),
      ),
  )

  it.effect('takes a message of exactly 64 KB and an output of 16 KB', () =>
    withStore(() =>
      Effect.gen(function* () {
        const plan = yield* claimedPlan
        yield* append(plan, 'k1', [
          message('é'.repeat(defaults.runs.textBytes / 2)),
          {
            type: 'setup.output',
            payload: {
              command: 'npm ci',
              phase: 'start',
              stream: 'error',
              text: 'x'.repeat(defaults.runs.eventBytes),
            },
          },
        ])
      }),
    ),
  )

  it.effect(
    'takes the mark of output that was left out, for a setup command and for an action',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const { id } = yield* createTask(newTask(project))
          yield* moveTask({
            task: id,
            stage: 'triage',
            writer: 'person',
            actor: alice,
          })
          const action = yield* claimed
          const from = yield* countOf(id)
          yield* append(action, 'k1', [
            { type: 'setup.output', payload: { left_out: 5 } },
            {
              type: 'action.output',
              payload: {
                command: 'npm run triage',
                stream: 'out',
                text: 'BEGIN',
              },
            },
            { type: 'action.output', payload: { left_out: 2_097_152 } },
          ])
          assert.deepStrictEqual<unknown>(
            (yield* writtenFrom(id, from)).map(
              ({ type, payload, actor, trust }) => ({
                type,
                payload,
                actor,
                trust,
              }),
            ),
            [
              { type: 'setup.output', payload: { left_out: 5 } },
              {
                type: 'action.output',
                payload: {
                  command: 'npm run triage',
                  stream: 'out',
                  text: 'BEGIN',
                },
              },
              { type: 'action.output', payload: { left_out: 2_097_152 } },
            ].map((event) => ({ ...event, actor: runner, trust: 'external' })),
          )
          // A mark that holds a text as well is no mark, and the batch is refused.
          const error = yield* Effect.flip(
            append(action, 'k2', [
              {
                type: 'action.output',
                payload: {
                  command: 'npm run triage',
                  stream: 'out',
                  text: 'END',
                  left_out: 1,
                },
              },
            ]),
          )
          assert.deepInclude(error, { _tag: 'RunnerInputError', event: 0 })
        }),
      ),
  )

  it.effect('refuses an agent event for an action run', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const { id } = yield* createTask(newTask(project))
        yield* moveTask({
          task: id,
          stage: 'triage',
          writer: 'person',
          actor: alice,
        })
        const action = yield* claimed
        assert.strictEqual(action.kind, 'action')
        const error = yield* Effect.flip(
          append(action, 'k1', [message('an action has no agent')]),
        )
        assert.deepInclude(error, {
          _tag: 'RunnerInputError',
          input: 'events',
          event: 0,
        })
      }),
    ),
  )

  it.effect('goes through the fence of the attempt', () =>
    withStore(() =>
      Effect.gen(function* () {
        const plan = yield* claimedPlan
        yield* report(plan, { state: 'failed', reason: 'setup_failed' })
        const error = yield* Effect.flip(
          append(plan, 'k1', [message('too late')]),
        )
        assert.deepInclude(error, { _tag: 'AttemptRefusedError', why: 'ended' })
      }),
    ),
  )

  it.effect(
    'leaves out the agent messages and tool calls of an attempt above the limit, and stores the rest',
    () =>
      withStore((database) =>
        Effect.gen(function* () {
          const plan = yield* claimedPlan
          const limit = defaults.runs.messages
          // Why by hand: 50,000 events take minutes to append.
          yield* database.owner.query(
            'update runs set messages = $2 where id = $1',
            [plan.run, limit - 2],
          )
          const from = yield* countOf(plan.task)
          yield* append(plan, 'k1', [
            message('one'),
            { type: 'harness.notice', payload: { text: 'a notice' } },
            {
              type: 'tool.call',
              payload: {
                id: 't1',
                kind: 'read',
                title: 'README.md',
                status: 'completed',
              },
            },
            message('left out'),
          ])
          yield* append(plan, 'k2', [
            message('left out too'),
            { type: 'harness.notice', payload: { text: 'Left out: 2' } },
          ])
          // A batch that keeps no event stores nothing.
          assert.deepStrictEqual(
            yield* append(plan, 'k4', [message('left out again')]),
            { stored: false },
          )
          assert.deepStrictEqual(
            (yield* writtenFrom(plan.task, from)).map(({ type }) => type),
            ['agent.message', 'harness.notice', 'tool.call', 'harness.notice'],
          )
          // The next attempt counts from 0.
          yield* passing('70 seconds')
          const next = yield* claimed
          assert.strictEqual(next.attempt, 2)
          yield* append(next, 'k3', [message('a new attempt')])
          assert.strictEqual(
            (yield* writtenFrom(plan.task, from)).at(-1)?.type,
            'agent.message',
          )
        }),
      ),
  )

  it.effect(
    'adds up the usage of the attempt, and the event that ends it carries it',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const plan = yield* claimedPlan
          yield* append(plan, 'k1', [
            {
              type: 'usage',
              payload: {
                context: { used: 1000, size: 200_000 },
                tokens: [
                  { model: 'opus', kind: 'input', count: 100 },
                  { model: 'opus', kind: 'output', count: 20 },
                ],
                cost: { usd: 0.5, source: 'harness' },
              },
            },
          ])
          yield* append(plan, 'k2', [
            {
              type: 'usage',
              payload: {
                tokens: [
                  { model: 'opus', kind: 'input', count: 7 },
                  { model: 'haiku', kind: 'input', count: 3 },
                ],
              },
            },
            {
              type: 'usage',
              payload: {
                context: { used: 3000, size: 200_000 },
                cost: { usd: 0.75, source: 'harness' },
              },
            },
          ])
          const expected = {
            context: { used: 3000, size: 200_000 },
            tokens: [
              { model: 'opus', kind: 'input', count: 107 },
              { model: 'opus', kind: 'output', count: 20 },
              { model: 'haiku', kind: 'input', count: 3 },
            ],
            cost: { usd: 0.75, source: 'harness' },
          }
          assert.deepStrictEqual(yield* usageOf(plan.run), expected)
          const from = yield* countOf(plan.task)
          yield* report(plan, { state: 'failed', reason: 'setup_failed' })
          const [ended] = yield* writtenFrom(plan.task, from)
          assert.deepInclude(ended?.payload, { usage: expected })
        }),
      ),
  )

  it.effect('leaves out what a harness does not report', () =>
    withStore(() =>
      Effect.gen(function* () {
        const plan = yield* claimedPlan
        yield* append(plan, 'k1', [
          {
            type: 'usage',
            payload: { tokens: [{ model: 'opus', kind: 'input', count: 5 }] },
          },
        ])
        assert.deepStrictEqual(yield* usageOf(plan.run), {
          tokens: [{ model: 'opus', kind: 'input', count: 5 }],
        })
      }),
    ),
  )

  it.effect(
    'a lost lease carries the usage, and the next claim sets it back',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const plan = yield* claimedPlan
          const usage = {
            tokens: [{ model: 'opus', kind: 'input', count: 5 }],
          }
          yield* append(plan, 'k1', [{ type: 'usage', payload: usage }])
          const from = yield* countOf(plan.task)
          yield* passing('70 seconds')
          const [expired] = yield* writtenFrom(plan.task, from)
          assert.strictEqual(expired?.type, 'run.lease_expired')
          assert.deepInclude(expired?.payload, { usage })
          yield* claimed
          assert.deepStrictEqual(yield* usageOf(plan.run), { tokens: [] })
        }),
      ),
  )

  it.effect(
    'is in the chain of its attempt, which the event that ends the attempt closes',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const plan = yield* claimedPlan
          yield* append(plan, 'k1', [message('one'), message('two')])
          const events = yield* readThread(yield* Database, plan.task)
          const started = events.find(({ type }) => type === 'run.started')
          const [first, second] = events.filter(
            ({ class: kind }) => kind === 'stream',
          )
          assert.strictEqual(first?.prev_hash, started?.hash)
          assert.strictEqual(second?.prev_hash, first?.hash)
          yield* report(plan, { state: 'failed', reason: 'setup_failed' })
          const ended = (yield* readThread(yield* Database, plan.task)).find(
            ({ type }) => type === 'run.ended',
          )
          assert.deepInclude(ended?.payload, {
            stream_events: 2,
            stream_hash: second?.hash,
          })
        }),
      ),
  )
})
