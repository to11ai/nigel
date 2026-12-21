import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { createTask } from '../../src/engine/create.ts'
import { foldTask, inspectUsage } from '../../src/engine/fold.ts'
import { cancelTask, moveTask } from '../../src/engine/move.ts'
import { Admission } from '../../src/runs/admission.ts'
import { type AppendedEvent, appendEvents } from '../../src/runs/append.ts'
import { giveBack } from '../../src/runs/give-back.ts'
import { Database } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import { migrate, readMigrations } from '../../src/store/migrate.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import { testTransactionClock } from '../helpers/clock.ts'
import { testDatabaseUpTo } from '../helpers/database.ts'
import { applyProcess, chain, newTask } from '../helpers/engine.ts'
import {
  call,
  claim,
  claimed,
  passing,
  report,
  submit,
} from '../helpers/runner.ts'
import { alice, testPeople, withStore } from '../helpers/store.ts'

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

// Why a query: a read of a thread gives one page.
const countOf = (task: string) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      'select count(*)::int as events from events where task = $1',
      [task],
    )
    return Number(row?.events)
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

  it.effect('keeps batch keys only until the attempt ends', () =>
    withStore(() =>
      Effect.gen(function* () {
        const first = yield* claimedPlan
        const batch = [message('one')]
        const keys = (yield* Database).query(
          'select key from batches where run = $1',
          [first.run],
        )
        yield* append(first, 'k1', batch)
        yield* append(first, 'k2', batch)
        assert.lengthOf(yield* keys, 2)
        yield* giveBack({ run: first.run, attempt: first.attempt, activeMs: 0 })
        assert.isEmpty(yield* keys)
        const next = yield* claimed
        assert.strictEqual(next.run, first.run)
        assert.isTrue((yield* append(next, 'k1', batch)).stored)
        assert.deepInclude(yield* Effect.flip(append(first, 'k1', batch)), {
          _tag: 'AttemptRefusedError',
          why: 'superseded',
        })
        yield* call(next, 'ask', { questions: [{ text: 'Which port?' }] })
        const db = yield* Database
        assert.deepStrictEqual(
          yield* db.query(
            `select has_table_privilege('batches', 'DELETE') as allowed`,
          ),
          [{ allowed: false }],
        )
        assert.isFalse((yield* append(next, 'k1', batch)).stored)
        yield* cancelTask({ task: next.task, writer: 'person', actor: alice })
        assert.isEmpty(yield* keys)
      }),
    ),
  )

  it.effect('an upgrade discards only keys of inactive runs', () =>
    Effect.gen(function* () {
      const { app, owner } = yield* testDatabaseUpTo('0052_gate_files.sql')
      yield* Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const batch = [message('one')]
        yield* createTask(newTask(project))
        const live = yield* claimed
        yield* append(live, 'k1', batch)
        yield* createTask(newTask(project))
        const ended = yield* claimed
        yield* append(ended, 'k1', batch)
        yield* giveBack({ run: ended.run, attempt: ended.attempt, activeMs: 0 })
        yield* migrate(yield* readMigrations).pipe(
          Effect.provideService(Database, owner),
        )
        assert.deepStrictEqual(yield* app.query('select run from batches'), [
          { run: live.run },
        ])
        const retry = yield* claimed
        yield* append(retry, 'k1', batch)
        yield* report(retry, { state: 'failed', reason: 'setup_failed' })
        assert.isFalse((yield* append(live, 'k1', batch)).stored)
      }).pipe(
        Effect.provideService(Database, app),
        Effect.provide([testTransactionClock, testPeople, Admission.layer]),
      )
    }),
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
            { type: 'session.compacted', payload: {} },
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
          assert.deepStrictEqual(written[7]?.payload, { attempt: 1 })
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
    [
      'a member that the attempt fills, sent above 2 MB',
      {
        type: 'run.tools',
        payload: {
          runner: Array.from(
            { length: defaults.thread.payload / 1024 + 1 },
            () => 'x'.repeat(1024),
          ),
          servers: [],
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

  it.effect(
    'refuses a batch with more events than one batch holds, and takes one that is full',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const plan = yield* claimedPlan
          const before = yield* countOf(plan.task)
          const full = Array.from(
            { length: defaults.runs.batchEvents },
            () => ({
              type: 'harness.notice',
              payload: { text: 'a notice' },
            }),
          )
          const error = yield* Effect.flip(
            append(plan, 'k1', [...full, message('one too many')]),
          )
          assert.deepInclude(error, {
            _tag: 'RunnerInputError',
            input: 'events',
          })
          assert.notProperty(error, 'event')
          assert.strictEqual(yield* countOf(plan.task), before)
          assert.deepStrictEqual(yield* append(plan, 'k1', full), {
            stored: true,
          })
          assert.strictEqual(
            yield* countOf(plan.task),
            before + defaults.runs.batchEvents,
          )
        }),
      ),
  )

  it.effect(
    'bounds a batch by its number of events and by the size of each before it looks for a zero character',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const plan = yield* claimedPlan
          const before = yield* countOf(plan.task)
          const zero = 'a\u0000b'
          const tooMany = yield* Effect.flip(
            append(plan, 'k1', [
              message(zero),
              ...Array.from({ length: defaults.runs.batchEvents }, () =>
                message('one'),
              ),
            ]),
          )
          assert.deepInclude(tooMany, {
            _tag: 'RunnerInputError',
            input: 'events',
          })
          assert.notProperty(tooMany, 'event')
          // The large event comes after the one with a zero character, and
          // is still refused first.
          assert.deepInclude(
            yield* Effect.flip(
              append(plan, 'k1', [
                message(zero),
                message('x'.repeat(defaults.runs.textBytes + 1)),
              ]),
            ),
            { _tag: 'RunnerInputError', input: 'events', event: 1 },
          )
          assert.strictEqual(yield* countOf(plan.task), before)
        }),
      ),
  )

  it.effect(
    'refuses a key that is longer than a key may be, counted in bytes, and an empty one',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const plan = yield* claimedPlan
          const before = yield* countOf(plan.task)
          // Two bytes for each letter in UTF-8.
          const longest = 'é'.repeat(defaults.runs.keyBytes / 2)
          for (const key of ['', `${longest}x`]) {
            const error = yield* Effect.flip(
              append(plan, key, [message('one')]),
            )
            assert.deepInclude(error, {
              _tag: 'RunnerInputError',
              input: 'key',
            })
          }
          assert.strictEqual(yield* countOf(plan.task), before)
          assert.deepStrictEqual(
            yield* append(plan, longest, [message('one')]),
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

  it.effect(
    'refuses an event that is too large before it reads anything of the run',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const plan = yield* claimedPlan
          yield* report(plan, { state: 'failed', reason: 'setup_failed' })
          // The attempt has ended, so the fence refuses a batch that fits.
          assert.deepInclude(
            yield* Effect.flip(append(plan, 'k1', [message('fits')])),
            { _tag: 'AttemptRefusedError', why: 'ended' },
          )
          for (const large of [
            message('x'.repeat(defaults.runs.textBytes + 1)),
            {
              type: 'harness.notice',
              payload: { text: 'x'.repeat(defaults.thread.payload) },
            },
            {
              type: 'tool.call',
              payload: {
                id: 't1',
                kind: 'execute',
                title: 'x'.repeat(defaults.runs.eventBytes),
                status: 'started',
              },
            },
          ]) {
            assert.deepInclude(
              yield* Effect.flip(append(plan, 'k1', [message('fits'), large])),
              { _tag: 'RunnerInputError', input: 'events', event: 1 },
            )
          }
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

  it.effect(
    'refuses a usage event that makes the usage of the attempt too large, and the attempt still ends',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const plan = yield* claimedPlan
          const pairs = (prefix: string) => ({
            type: 'usage',
            payload: {
              tokens: Array.from({ length: 1000 }, (_, index) => ({
                model: `${prefix}-${index}`,
                kind: 'input',
                count: 1,
              })),
            },
          })
          // The first thousand pairs stay below the limit.
          yield* append(plan, 'k1', [pairs('model')])
          const kept = yield* usageOf(plan.run)
          const before = yield* countOf(plan.task)
          const error = yield* Effect.flip(
            append(plan, 'k2', [message('kept back'), pairs('other')]),
          )
          assert.deepInclude(error, {
            _tag: 'RunnerInputError',
            input: 'events',
            event: 1,
          })
          assert.strictEqual(yield* countOf(plan.task), before)
          assert.deepStrictEqual(yield* usageOf(plan.run), kept)
          yield* report(plan, { state: 'failed', reason: 'setup_failed' })
          const ended = (yield* readThread(yield* Database, plan.task)).find(
            ({ type }) => type === 'run.ended',
          )
          assert.deepInclude(ended?.payload, { usage: kept })
        }),
      ),
  )

  it.effect(
    'refuses a usage event whose count adds up to a number that is not safe',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const plan = yield* claimedPlan
          const most = {
            type: 'usage',
            payload: {
              tokens: [
                {
                  model: 'opus',
                  kind: 'input',
                  count: Number.MAX_SAFE_INTEGER,
                },
              ],
            },
          }
          const before = yield* countOf(plan.task)
          const error = yield* Effect.flip(append(plan, 'k1', [most, most]))
          assert.deepInclude(error, {
            _tag: 'RunnerInputError',
            input: 'events',
            event: 1,
          })
          assert.strictEqual(yield* countOf(plan.task), before)
          yield* append(plan, 'k1', [most])
          yield* report(plan, { state: 'failed', reason: 'setup_failed' })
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
    'replays a lost helper separately from the same number on retry',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const db = yield* Database
          const { project } = yield* applyProcess(chain)
          const { id } = yield* createTask(newTask(project))
          const qualified = claim({ subAgents: ['claude-code'] })
          const first = yield* qualified
          assert.isDefined(first)
          const { run } = first
          const start = {
            type: 'sub_agent.started',
            payload: {
              execution: 1,
              parent: null,
              name: 'private name',
              model: 'private model',
            },
          }
          const finish = {
            type: 'sub_agent.finished',
            payload: { execution: 1, duration_ms: 734 },
          }
          yield* append(first, 'one', [start])
          const started = (yield* readThread(db, id)).find(
            (e) => e.type === start.type,
          )
          assert.isDefined(started)
          assert.strictEqual(
            (yield* foldTask(db, id)).subAgents[0]?.status,
            'running',
          )
          yield* passing('70 seconds')
          const second = yield* qualified
          assert.isDefined(second)
          const stale = yield* Effect.flip(append(first, 'late', [finish]))
          assert.strictEqual(stale._tag, 'AttemptRefusedError')
          yield* append(second, 'two', [start, finish])
          yield* removePayload(id, started.cursor, 'Private.', alice)
          const events = yield* readThread(db, id)
          assert.deepStrictEqual(
            events
              .filter((e) => e.type.startsWith('sub_agent.'))
              .map((e) => e.type),
            [start.type, start.type, finish.type],
          )
          const retry = events.find(
            (e) => e.type === start.type && e.attempt === 2,
          )
          assert.isDefined(retry)
          assert.deepStrictEqual((yield* foldTask(db, id)).subAgents, [
            {
              run,
              attempt: 1,
              execution: 1,
              parent: null,
              startedAt: started.at,
              status: 'unconfirmed',
            },
            {
              run,
              attempt: 2,
              ...start.payload,
              startedAt: retry.at,
              status: 'finished',
              durationMs: 734,
            },
          ])
        }),
      ),
  )

  it.effect(
    'replays both attempts after loss, counting each session cost once',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const plan = yield* claimedPlan
          const usage = {
            tokens: [{ model: 'opus', kind: 'input', count: 5 }],
            cost: { usd: 0.75, source: 'harness' as const },
          }
          yield* append(plan, 'k1', [
            { type: 'usage', payload: usage },
            { type: 'usage', payload: { cost: usage.cost } },
          ])
          const from = yield* countOf(plan.task)
          yield* passing('70 seconds')
          const [expired] = yield* writtenFrom(plan.task, from)
          assert.strictEqual(expired?.type, 'run.lease_expired')
          assert.deepInclude(expired?.payload, { usage })
          assert.deepStrictEqual(yield* usageOf(plan.run), usage)
          const next = yield* claimed
          assert.deepStrictEqual(yield* usageOf(plan.run), { tokens: [] })
          const second = {
            tokens: [
              { model: 'opus', kind: 'input', count: 12 },
              { model: 'opus', kind: 'cache_read', count: 9 },
              { model: 'haiku', kind: 'input', count: 3 },
            ],
            cost: { usd: 0.25, source: 'harness' as const },
          }
          yield* append(next, 'k2', [{ type: 'usage', payload: second }])
          yield* report(next, { state: 'failed', reason: 'setup_failed' })
          assert.deepStrictEqual(yield* usageOf(plan.run), second)
          const folded = yield* foldTask(yield* Database, plan.task)
          assert.deepStrictEqual(folded.usage, {
            attempts: [
              {
                run: plan.run,
                attempt: 1,
                source: 'harness',
                coverage: 'partial',
                usage,
              },
              {
                run: plan.run,
                attempt: 2,
                source: 'harness',
                coverage: 'complete',
                usage: second,
              },
            ],
            tokens: [
              { model: 'opus', kind: 'input', count: 17 },
              { model: 'opus', kind: 'cache_read', count: 9 },
              { model: 'haiku', kind: 'input', count: 3 },
            ],
            usd: 1,
          })
          assert.deepStrictEqual(yield* inspectUsage({ task: plan.task }), {
            activeMs: 1000,
            tokens: folded.usage.tokens,
            usd: 1,
            attempts: [
              {
                outcome: 'lost',
                activeMs: 0,
                source: 'harness',
                coverage: 'partial',
              },
              {
                outcome: 'failed',
                activeMs: 1000,
                source: 'harness',
                coverage: 'complete',
              },
            ],
          })
        }),
      ),
  )

  it.effect(
    'keeps a total beyond the safe integer range exact across attempts',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const first = yield* claimedPlan
          const tokens = (count: number) => [
            { model: 'opus', kind: 'input', count },
          ]
          yield* append(first, 'one', [
            {
              type: 'usage',
              payload: { tokens: tokens(Number.MAX_SAFE_INTEGER) },
            },
          ])
          yield* passing('70 seconds')
          const second = yield* claimed
          yield* append(second, 'two', [
            { type: 'usage', payload: { tokens: tokens(2) } },
          ])
          yield* report(second, { state: 'failed', reason: 'setup_failed' })
          const folded = yield* foldTask(yield* Database, first.task)
          assert.strictEqual(folded.usage.tokens[0]?.count, '9007199254740993')
        }),
      ),
  )

  it.effect('distinguishes a missing report from reported zero', () =>
    withStore(() =>
      Effect.gen(function* () {
        const plan = yield* claimedPlan
        yield* giveBack({ run: plan.run, attempt: plan.attempt, activeMs: 0 })
        const db = yield* Database
        const before = yield* foldTask(db, plan.task)
        assert.isNull(before.usage.usd)
        assert.deepInclude(before.usage.attempts[0], {
          coverage: 'unknown',
          source: null,
        })
        const next = yield* claimed
        yield* append(next, 'zero', [
          {
            type: 'usage',
            payload: {
              tokens: [{ model: 'opus', kind: 'input', count: 0 }],
              cost: { usd: 0, source: 'harness' },
            },
          },
        ])
        yield* report(next, { state: 'failed', reason: 'could_not_run' })
        const after = yield* foldTask(db, plan.task)
        assert.strictEqual(after.usage.usd, 0)
        assert.deepStrictEqual(after.usage.tokens, [
          { model: 'opus', kind: 'input', count: 0 },
        ])
        assert.deepInclude(after.usage.attempts[1], {
          coverage: 'complete',
          source: 'harness',
        })
        assert.deepStrictEqual(after.history.attempts, [
          {
            outcome: 'released',
            activeMs: 0,
            source: null,
            coverage: 'unknown',
          },
          {
            outcome: 'retried',
            activeMs: 1000,
            source: 'harness',
            coverage: 'complete',
          },
        ])
      }),
    ),
  )

  it.effect.each([
    [
      'a move',
      (task: string) =>
        moveTask({ task, stage: 'plan', writer: 'person', actor: alice }),
    ],
    [
      'a cancel',
      (task: string) => cancelTask({ task, writer: 'person', actor: alice }),
    ],
  ] as const)(
    '%s that ends a claimed attempt carries its usage, and the run keeps it',
    ([, change]) =>
      withStore(() =>
        Effect.gen(function* () {
          const plan = yield* claimedPlan
          const usage = {
            context: { used: 10, size: 100 },
            tokens: [{ model: 'opus', kind: 'input', count: 5 }],
            cost: { usd: 0.25, source: 'harness' },
          }
          yield* append(plan, 'k1', [{ type: 'usage', payload: usage }])
          const from = yield* countOf(plan.task)
          yield* change(plan.task)
          const ended = (yield* writtenFrom(plan.task, from)).find(
            ({ type }) => type === 'run.ended',
          )
          assert.strictEqual(ended?.attempt, plan.attempt)
          assert.deepInclude(ended?.payload, { state: 'cancelled', usage })
          assert.deepStrictEqual(yield* usageOf(plan.run), usage)
        }),
      ),
  )

  it.effect.each([
    [
      'a give-back',
      'run.released',
      (of: { readonly run: string; readonly attempt: number }) =>
        giveBack({ run: of.run, attempt: of.attempt, activeMs: 1000 }),
    ],
    [
      'a run that could not run',
      'run.retried',
      (of: { readonly run: string; readonly attempt: number }) =>
        report(of, { state: 'failed', reason: 'could_not_run' }),
    ],
  ] as const)(
    '%s carries the usage of the attempt, and the next claim sets it back',
    ([, type, end]) =>
      withStore(() =>
        Effect.gen(function* () {
          const plan = yield* claimedPlan
          const usage = {
            context: { used: 10, size: 100 },
            tokens: [{ model: 'opus', kind: 'input', count: 5 }],
            cost: { usd: 0.25, source: 'harness' },
          }
          yield* append(plan, 'k1', [{ type: 'usage', payload: usage }])
          const from = yield* countOf(plan.task)
          yield* end(plan)
          const [ended] = yield* writtenFrom(plan.task, from)
          assert.strictEqual(ended?.type, type)
          assert.deepInclude(ended?.payload, { usage })
          // The run is queued again and keeps the usage of the attempt that
          // ended, until the next claim.
          assert.deepStrictEqual(yield* usageOf(plan.run), usage)
          yield* TestClock.adjust('1 minute')
          const next = yield* claimed
          assert.strictEqual(next.attempt, 2)
          assert.deepStrictEqual(yield* usageOf(plan.run), { tokens: [] })
        }),
      ),
  )

  it.effect(
    'the third refused result ends the attempt with its usage, and the run keeps it',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const plan = yield* claimedPlan
          const usage = {
            tokens: [{ model: 'opus', kind: 'input', count: 5 }],
          }
          yield* append(plan, 'k1', [{ type: 'usage', payload: usage }])
          yield* submit(plan, { plan: 1 })
          yield* submit(plan, { plan: 2 })
          const from = yield* countOf(plan.task)
          yield* submit(plan, { plan: 3 })
          const ended = (yield* writtenFrom(plan.task, from)).find(
            ({ type }) => type === 'run.ended',
          )
          assert.deepInclude(ended?.payload, {
            state: 'failed',
            reason: 'result_invalid',
            usage,
          })
          assert.deepStrictEqual(yield* usageOf(plan.run), usage)
        }),
      ),
  )

  it.effect(
    'a cancel of a run that was queued again carries no usage: the lost lease counted it',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const plan = yield* claimedPlan
          const usage = {
            tokens: [{ model: 'opus', kind: 'input', count: 5 }],
          }
          yield* append(plan, 'k1', [{ type: 'usage', payload: usage }])
          yield* passing('70 seconds')
          const from = yield* countOf(plan.task)
          yield* cancelTask({
            task: plan.task,
            writer: 'person',
            actor: alice,
          })
          const ended = (yield* writtenFrom(plan.task, from)).find(
            ({ type }) => type === 'run.ended',
          )
          assert.deepInclude(ended?.payload, { state: 'cancelled' })
          assert.notProperty(ended?.payload, 'usage')
          const folded = yield* foldTask(yield* Database, plan.task)
          assert.lengthOf(folded.usage.attempts, 1)
          assert.lengthOf(folded.history.attempts, 1)
          assert.strictEqual(folded.history.attempts[0]?.outcome, 'lost')
          assert.deepStrictEqual(folded.usage.tokens, usage.tokens)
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
