import { ok } from 'node:assert/strict'
import { dirname, resolve } from 'node:path'
import { assert, beforeAll, beforeEach, describe, it } from '@effect/vitest'
import { type Context, Effect, Layer, Queue } from 'effect'
import { TestClock } from 'effect/testing'
import { stageScript, startCase } from '../../src/cases/agent.ts'
import { checkSuite } from '../../src/definition/cases.ts'
import { type FoldedRun, foldEvents } from '../../src/engine/fold.ts'
import { moveTask } from '../../src/engine/move.ts'
import type { RunnerForm } from '../../src/runner/api.ts'
import { Database } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import { approve } from '../helpers/engine.ts'
import { runWithFakes } from '../helpers/execution.ts'
import { awaiting } from '../helpers/receipts.ts'
import { applyFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'
import {
  currentTiming,
  mark,
  observed,
  type Timing,
} from '../helpers/timing.ts'
import { factoryRunner } from './progress.ts'

const root = resolve(import.meta.dirname, '../../../..')
const checked = checkSuite(resolve(root, '.nigel'), { root })
let suite: NonNullable<Effect.Success<typeof checked>['suite']>
beforeAll(async () => {
  const result = await Effect.runPromise(checked)
  assert.isDefined(result.suite, JSON.stringify(result.problems))
  suite = result.suite
})

const reviewHistory = Effect.fnUntraced(function* (
  task: string,
  after?: string,
) {
  const db = yield* Database
  const events = yield* readThread(db, task, { after })
  while (events.length && events.length % defaults.thread.page === 0) {
    const page = yield* readThread(db, task, { after: events.at(-1)?.cursor })
    if (!page.length) break
    events.push(...page)
  }
  return events
})

const reviewSteps = Effect.fnUntraced(function* ({
  id,
  form,
}: Effect.Success<ReturnType<typeof startCase>>) {
  const completed = yield* Queue.unbounded<string>()
  const receipt = ({ run, attempt }: { run: string; attempt: number }) =>
    Queue.offer(completed, `${run}:${attempt}`)
  const receipts: Partial<RunnerForm> = {
    end: (input) => Effect.tap(form.end(input), () => receipt(input)),
    confirm: (input) => Effect.tap(form.confirm(input), () => receipt(input)),
  }
  const events = yield* reviewHistory(id)
  let initial = true
  const next = Effect.fnUntraced(function* (
    step: Parameters<typeof observed>[0],
    stage:
      | 'no_plan'
      | 'correct'
      | 'before_verdict'
      | 'confirm_without_plan'
      | 'review_verdict'
      | 'eligibility',
    phases?: Parameters<typeof observed>[2],
  ) {
    const stopped = observed(
      step,
      (task) => {
        if (
          (stage === 'correct' && task.stage === stage) ||
          (stage === 'before_verdict' && task.stage === 'review_verdict')
        ) {
          assert.equal(task.state, 'open')
          return true
        }
        if (task.state === 'open') return false
        if (stage === 'no_plan' || stage === 'confirm_without_plan')
          assert.deepInclude(task, { state: 'waiting', stage }, step)
        else
          assert.deepInclude(
            task,
            { state: 'needs_decision', stage, reason: 'stopped' },
            step,
          )
        return true
      },
      phases,
    )
    while (true) {
      if (!initial)
        events.push(...(yield* reviewHistory(id, events.at(-1)?.cursor)))
      const state = foldEvents(events)
      if (stopped(state)) return state
      const latest = Object.entries(state.runs).at(-1)
      assert.isDefined(latest)
      const [run, queued] = latest
      assert.equal(queued.state, 'queued', step)
      const key = `${run}:${(queued.attempt ?? 0) + 1}`
      // Why: the runner claims immediately at startup, then on a fixed schedule.
      if (!initial)
        yield* /* virtual timer: claim this committed queue entry */ TestClock.adjust(
          defaults.runner.claimMs,
        )
      initial = false
      assert.equal(
        yield* awaiting(
          `${step} ${queued.stage} ${key}`,
          Queue.take(completed),
        ),
        key,
      )
    }
  })
  return { receipts, events, next }
})

const specialists = ['adversarial', 'ux', 'comment', 'ci_security', 'integrity']
const reports = ['standards', 'requirements', ...specialists, 'security']

const correction = Effect.fnUntraced(function* (
  round: 'first' | 'replacement',
) {
  const example = suite.cases.find((c) => c.name === 'correction')
  assert.isDefined(example)
  const { project } = yield* applyFiles(suite.files)
  const run = yield* startCase(project, example)
  const { receipts, events, next } = yield* reviewSteps(run)
  const replies = new Map<string, string>()
  const returning = new Set<string>()
  const { sessions, sandboxes } = yield* runWithFakes(
    (turn, message, session) => {
      const steps = run.script(turn, message, session)
      if (session.env.HANDOFF === 'true') {
        returning.add(String(session.env.NIGEL_RUN_ID))
        return [{ type: 'call', name: 'get_task', args: {} }, ...steps]
      }
      if (round === 'first' && session.env.HANDOFF === 'false') {
        const subjects = reports.map((name) => `${name}.json`)
        const role = session.env.NIGEL_STAGE?.replace(/_review$/, '')
        if (role && specialists.includes(role)) {
          const workspace = dirname(String(session.env.NIGEL_FILES))
          subjects.push(
            ...reports.map((name) => `${workspace}/${name}.json`),
            `${workspace}/identity.json`,
            `${workspace}/nested/${role}.json`,
            `${workspace}/nested/../${role}.json`,
            `/other/workspace/${role}.json`,
          )
        }
        return [
          { type: 'call', name: 'get_task', args: {} },
          ...subjects.map((subject) => ({
            type: 'permission' as const,
            id: subject,
            kind: 'edit' as const,
            subject,
            title: 'Write',
            allow: [],
            deny: [],
          })),
          ...steps,
        ]
      }
      if (session.env.NIGEL_STAGE === 'implement')
        return [
          {
            type: 'call',
            name: 'add_follow_up',
            args: {
              key: 'example',
              title: 'Other example',
              reason: 'Outside this change',
            },
          },
          ...steps,
        ]
      return steps
    },
    {
      provider: (fake) => ({ ...fake, name: 'local' }),
      secrets: [
        ['ANTHROPIC_API_KEY', 'auth-value'],
        ['FACTORY_PUSH_TOKEN', 'push-value'],
      ],
      answer: (_, command) => run.answer(command),
      overrides: {
        ...receipts,
        callTool: (input) =>
          Effect.tap(run.form.callTool(input), (reply) =>
            Effect.gen(function* () {
              if (input.tool !== 'get_task') return
              replies.set(
                `${input.run}:${input.attempt}`,
                JSON.stringify(reply),
              )
              if (returning.has(input.run) && input.attempt === 1)
                yield* run.form.giveBack({
                  run: input.run,
                  attempt: input.attempt,
                  activeMs: 0,
                })
            }),
          ),
      },
    },
  )
  yield* next('correction.initialGate', 'no_plan')
  yield* run.observe()
  yield* next('correction.correct', 'correct')
  return { example, run, events, next, replies, sessions, sandboxes }
})

it.effect('each first reviewer can write only its own report', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { events, replies, sessions, sandboxes } =
        yield* correction('first')
      assert.lengthOf(
        events.filter((e) => e.type === 'follow_up.added'),
        1,
      )
      const first = sessions.filter((s) => s.env.HANDOFF === 'false')
      assert.lengthOf(first, reports.length)
      for (const [index, { env, messages }] of first.entries()) {
        const name = reports[index]
        const stage = name === 'security' ? name : `${name}_review`
        assert.equal(env.NIGEL_STAGE, stage)
        const reply = replies.get(`${env.NIGEL_RUN_ID}:1`)
        assert.isDefined(reply)
        assert.include(messages.join(''), 'brief.json')
        assert.include(messages.join(''), 'paths.txt')
        assert.notMatch(messages.join('') + reply, /Private |Other example/)
        const box = sandboxes.find((b) =>
          b.commands.some((c) => c.env.NIGEL_RUN_ID === env.NIGEL_RUN_ID),
        )
        assert.isDefined(box)
        assert.equal(
          new TextDecoder().decode(
            box.files.get(String(env.NIGEL_FILE_CATALOGUE)),
          ),
          '[]',
        )
        const expected = reports.map((role) =>
          role === name ? 'allow' : 'deny',
        )
        if (name && specialists.includes(name)) {
          assert.include(
            messages.join(''),
            `base/scripts/review-prompts/${stage}.md`,
          )
          expected.push(...expected, 'deny', 'deny', 'deny', 'deny')
        }
        assert.deepStrictEqual(
          events
            .filter(
              (e) =>
                e.run === env.NIGEL_RUN_ID && e.type === 'permission.decided',
            )
            .map((e) => (e.payload as { decision: string }).decision),
          expected,
          stage,
        )
      }
    }),
  ),
)

type Store = Effect.Services<ReturnType<Parameters<typeof withStore>[0]>>

// Why: re-entry needs a real first review. Keep its runner and clock in the
// setup scope until the test ends, without sharing any task between cases.
function firstReview<A, E>(setup: Effect.Effect<A, E, Store>) {
  let fixture: A
  let services: Context.Context<Store>
  beforeEach(() =>
    Effect.gen(function* () {
      const clock = yield* Layer.build(TestClock.layer())
      yield* withStore(() =>
        Effect.gen(function* () {
          services = yield* Effect.context<Store>()
          fixture = yield* setup
        }),
      ).pipe(Effect.provideContext(clock))
    }),
  )
  return <B, F>(test: (value: A) => Effect.Effect<B, F, Store>) =>
    Effect.provideContext(test(fixture), services)
}

describe('after a correction request', () => {
  const reenter = firstReview(correction('replacement'))
  it.effect(
    'a replacement attempt gets only its own correction and removal clears both copies',
    () =>
      reenter(({ example, run, events, next, replies, sessions, sandboxes }) =>
        Effect.gen(function* () {
          const final = yield* next(
            'correction.finalDecision',
            'review_verdict',
          )
          assert.deepInclude(final.visits, {
            standards_review: 2,
            ux_review: 2,
            integrity_review: 2,
            correct: 1,
            answer: 1,
            review_verdict: 2,
          })
          assert.deepStrictEqual((yield* run.observe())?.problems, [])
          assert.lengthOf(
            events.filter((e) => e.type === 'follow_up.added'),
            1,
          )
          const reviewers = sessions.filter((s) => s.env.HANDOFF === 'true')
          const roles = [
            'standards',
            'requirements',
            'ux',
            'integrity',
            'security',
          ]
          assert.lengthOf(reviewers, 2 * roles.length)
          for (const name of roles) {
            const stage = name === 'security' ? name : `${name}_review`
            const attempts = reviewers.filter(
              (s) => s.env.NIGEL_STAGE === stage,
            )
            assert.deepStrictEqual(
              attempts.map((s) => s.env.NIGEL_ATTEMPT),
              ['1', '2'],
            )
            assert.equal(
              attempts[0]?.env.NIGEL_IDEMPOTENCY_KEY,
              attempts[1]?.env.NIGEL_IDEMPOTENCY_KEY,
            )
            const path = `${name}-handoff.json`
            const artifact = events.find(
              (e) =>
                e.type === 'artifact.added' &&
                (e.payload as { path: string }).path === path,
            )
            assert.isDefined(artifact)
            for (const { env, messages } of attempts) {
              assert.equal(env.HEAD_COMMIT, 'c'.repeat(40))
              assert.equal(env.BUILD_ROUND, '2')
              assert.include(messages.join(''), 'brief.json')
              assert.include(messages.join(''), 'handoff.json')
              const box = sandboxes.find((b) =>
                b.commands.some(
                  (c) =>
                    c.env.NIGEL_RUN_ID === env.NIGEL_RUN_ID &&
                    c.env.NIGEL_ATTEMPT === env.NIGEL_ATTEMPT,
                ),
              )
              assert.isDefined(box)
              const read = (file: string) =>
                new TextDecoder().decode(box.files.get(file))
              assert.deepStrictEqual(
                [...box.files.keys()].filter((p) =>
                  p.startsWith(`${env.NIGEL_FILES}/`),
                ),
                [`${env.NIGEL_FILES}/${path}`],
              )
              assert.equal(
                read(`${env.NIGEL_FILES}/${path}`),
                example.outputs?.[`prepare_${name}`]?.[0]?.[0]?.[1],
              )
              assert.equal(
                JSON.parse(read(`${env.NIGEL_FILES}/${path}`)).source,
                `claude:${stage}`,
              )
              const reply = replies.get(
                `${env.NIGEL_RUN_ID}:${env.NIGEL_ATTEMPT}`,
              )
              assert.isDefined(reply)
              for (const text of [
                messages.join(''),
                reply,
                read(String(env.NIGEL_FILE_CATALOGUE)),
              ]) {
                assert.include(text, path)
                assert.notMatch(
                  text,
                  /Private |answers\.json|findings\.json|Other example/,
                )
                for (const other of roles.filter((role) => role !== name))
                  assert.notInclude(text, `prepare_${other}`)
              }
              const spec = events.find(
                (e) =>
                  e.type === 'run.spec' &&
                  e.run === env.NIGEL_RUN_ID &&
                  e.attempt === Number(env.NIGEL_ATTEMPT),
              )
              assert.isDefined(spec)
              assert.include(
                (spec.payload as { events: string[] }).events,
                artifact.cursor,
              )
            }
            if (name === 'standards') {
              yield* removePayload(
                run.id,
                artifact.cursor,
                'Private handoff',
                alice,
              )
              const after = yield* reviewHistory(run.id)
              const removal = after.findLast(
                (e) => e.type === 'payload.removed',
              )
              assert.isDefined(removal)
              const { prompts } = removal.payload as {
                prompts: { run: string; attempt: number }[]
              }
              assert.sameDeepMembers(
                prompts,
                attempts.map(({ env }) => ({
                  run: env.NIGEL_RUN_ID,
                  attempt: Number(env.NIGEL_ATTEMPT),
                })),
              )
              assert.include(JSON.stringify(after), 'requirements-handoff.json')
            }
          }
        }),
      ),
  )
})

const pendingSecurity = Effect.gen(function* () {
  const sensitive = suite.cases.find((c) => c.name === 'sensitive')
  assert.isDefined(sensitive)
  const { project } = yield* applyFiles(suite.files)
  const run = yield* startCase(project, sensitive)
  const { receipts, events, next } = yield* reviewSteps(run)
  const replies = new Map<string, string>()
  let script = { script: run.script, answer: run.answer }
  const { sessions, sandboxes, phases } = yield* factoryRunner(
    (turn, message, session) => {
      const steps = script.script(turn, message, session)
      const stage = session.env.NIGEL_STAGE
      if (stage === 'implement')
        return [
          {
            type: 'call',
            name: 'post_update',
            args: { text: 'Builder rationale' },
          },
          { type: 'write', path: 'draft.txt', text: 'Private draft' },
          {
            type: 'call',
            name: 'add_artifact',
            args: { path: 'draft.txt' },
          },
          ...steps,
        ]
      if (stage?.endsWith('_review') || stage === 'security') {
        const peer =
          stage === 'standards_review' ? 'requirements.json' : 'standards.json'
        return [
          ...(
            [
              ['read', 'references/ve.txt'],
              ['read', 'base/unchanged.ts'],
              ['execute', 'git grep verifyExpiry'],
              ['edit', 'base/unchanged.ts'],
              ['edit', 'standards.json'],
              ['edit', 'requirements.json'],
              ['edit', 'security.json'],
            ] as const
          ).map(([kind, subject]) => ({
            type: 'permission' as const,
            id: `${kind}:${subject}`,
            kind,
            subject,
            title: subject,
            allow:
              subject === peer
                ? [
                    {
                      type: 'write' as const,
                      path: peer,
                      text: 'Forged report',
                    },
                  ]
                : [],
            deny: [],
          })),
          { type: 'call', name: 'add_artifact', args: { path: peer } },
          { type: 'call', name: 'get_task', args: {} },
          ...steps,
        ]
      }
      return steps
    },
    {
      provider: (fake) => ({ ...fake, name: 'local' }),
      secrets: [
        ['ANTHROPIC_API_KEY', 'auth-value'],
        ['FACTORY_PUSH_TOKEN', 'push-value'],
      ],
      answer: (_, command) => script.answer(command),
      overrides: {
        ...receipts,
        callTool: (input) =>
          Effect.tap(run.form.callTool(input), (reply) =>
            Effect.sync(() => {
              if (input.tool === 'get_task')
                replies.set(
                  `${input.run}:${input.attempt}`,
                  JSON.stringify(reply),
                )
            }),
          ),
      },
    },
  )
  yield* next('reviews.initialGate', 'no_plan')
  yield* run.observe()
  yield* next('reviews.initialStop', 'before_verdict')
  return {
    sensitive,
    run,
    events,
    next,
    replies,
    sessions,
    sandboxes,
    phases,
    useScript(value: typeof script) {
      script = value
    },
  }
})

describe('after a security finding', () => {
  const reenter = firstReview(pendingSecurity)
  it.effect(
    'independent reviews recheck security findings, then skip security after a clean report',
    () =>
      reenter(
        ({
          sensitive,
          run,
          events,
          next,
          replies,
          sessions,
          sandboxes,
          phases,
          useScript,
        }) =>
          Effect.gen(function* () {
            const firstStop = yield* next(
              'reviews.initialStop',
              'review_verdict',
            )
            assert.deepInclude(firstStop.visits, {
              review_verdict: 1,
              security: 1,
            })
            assert.deepStrictEqual((yield* run.observe())?.problems, [])
            const small = suite.cases.find((c) => c.name === 'small')
            assert.isDefined(small)
            const original = sensitive.outputs?.security?.[0]?.[0]?.[1]
            assert.isDefined(original)
            const clean = JSON.stringify({
              ...JSON.parse(original),
              entry: 2,
              findings: [],
            })
            const check = small.stages.check?.[0]
            ok(typeof check === 'object' && typeof check.result === 'object')
            for (const entry of [2, 3, 4] as const) {
              useScript(
                stageScript(
                  {
                    ...small.stages,
                    ...(entry === 2
                      ? {
                          review_verdict: [
                            {
                              exit_code: 0,
                              result: {
                                verdict: 'ask',
                                sources: [],
                                securityPending: true,
                              },
                            },
                          ],
                        }
                      : {}),
                    check: [
                      { exit_code: 0, result: { ...check.result, entry } },
                    ],
                    security: [
                      { status: 'complete', summary: 'Owner verified.' },
                    ],
                    check_security: [
                      {
                        exit_code: 0,
                        result: { valid: true, pending: false, review: entry },
                      },
                    ],
                  },
                  { ...small.outputs, security: [[['security.json', clean]]] },
                ),
              )
              yield* moveTask({
                task: run.id,
                stage: entry === 2 ? 'implement' : 'check',
                writer: 'person',
                actor: alice,
              })
              if (entry !== 2) {
                const gate = yield* next(
                  `reviews.entry${entry}Gate`,
                  'confirm_without_plan',
                )
                assert.equal(gate.visits.confirm_without_plan, entry - 2)
                yield* approve(run.id, 'confirm_without_plan')
              }
              const stop = yield* next(
                `reviews.entry${entry}Stop`,
                entry === 2 ? 'review_verdict' : 'eligibility',
                entry === 2 ? phases : undefined,
              )
              assert.deepInclude(stop.visits, {
                build: entry,
                review_verdict: entry,
                security: Math.min(entry, 3),
                ...(entry > 2 && { eligibility: entry - 2 }),
              })
            }
            for (const marker of [
              'Builder rationale',
              'draft.txt',
              'No rule violations',
              'The example is correct',
              'Approval boundary unclear',
              'Owner verified',
            ])
              assert.include(JSON.stringify(events), marker)
            const reviews = sessions.filter(
              (s) =>
                s.env.NIGEL_STAGE?.endsWith('_review') ||
                s.env.NIGEL_STAGE === 'security',
            )
            assert.deepStrictEqual(
              reviews.map((s) => s.env.NIGEL_STAGE),
              [
                'standards_review',
                'requirements_review',
                'security',
                'standards_review',
                'requirements_review',
                'security',
                'standards_review',
                'requirements_review',
                'security',
                'standards_review',
                'requirements_review',
              ],
            )
            const boxFor = (run: string) => {
              const box = sandboxes.find((b) =>
                b.commands.some((c) => c.env.NIGEL_RUN_ID === run),
              )
              assert.isDefined(box)
              return box
            }
            for (const { messages, env } of reviews) {
              const id = env.NIGEL_RUN_ID
              assert.isDefined(id)
              assert.equal(
                env.BASE_COMMIT,
                'abcdef0123456789abcdef0123456789abcdef01',
              )
              assert.equal(
                env.HEAD_COMMIT,
                'bcdef0123456789abcdef0123456789abcdef012',
              )
              assert.equal(env.BUILD_ENTRY, env.CHECK_ENTRY)
              const decisions = events
                .filter((e) => e.run === id && e.type === 'permission.decided')
                .map((e) => (e.payload as { decision: string }).decision)
              assert.deepStrictEqual(decisions, [
                'allow',
                'allow',
                'deny',
                'deny',
                ...['standards_review', 'requirements_review', 'security'].map(
                  (stage) => (stage === env.NIGEL_STAGE ? 'allow' : 'deny'),
                ),
              ])
              const reply = replies.get(`${id}:${env.NIGEL_ATTEMPT}`)
              assert.isDefined(reply)
              for (const text of [messages.join(''), reply]) {
                assert.include(text, 'Use approval in the example.')
                assert.include(
                  text,
                  env.BUILD_ENTRY === '1' ? 'SECURITY.md' : 'README.md',
                )
                assert.include(text, 'passed')
                assert.notMatch(
                  text,
                  /Builder rationale|draft\.txt|No rule violations|The example is correct|Approval boundary unclear|Owner verified/,
                )
              }
              const box = boxFor(id)
              assert.isDefined(env.NIGEL_FILE_CATALOGUE)
              assert.equal(
                new TextDecoder().decode(
                  box.files.get(env.NIGEL_FILE_CATALOGUE),
                ),
                '[]',
              )
              assert.isFalse(
                [...box.files.keys()].some((path) =>
                  path.startsWith(`${env.NIGEL_FILES}/`),
                ),
              )
              const spec = events.find(
                (e) => e.type === 'run.spec' && e.run === id,
              )
              assert.isDefined(spec)
              const { events: sources } = spec.payload as { events: string[] }
              const inputs = sources.map((cursor) => {
                const event = events.find((e) => e.cursor === cursor)
                assert.isDefined(event)
                if (!event.run) return event.type
                const stage = boxFor(event.run).commands.at(-1)?.env.NIGEL_STAGE
                return `${stage}:${event.type}`
              })
              assert.deepStrictEqual(inputs, [
                'task.created',
                'triage:result.submitted',
                'triage:run.ended',
                ...(env.BUILD_ENTRY === '1' ? [] : ['gate.answered']),
                'check:run.ended',
                'measure:run.ended',
                ...(env.BUILD_ENTRY === '1' ? ['gate.answered'] : []),
                'evaluate:run.ended',
              ])
            }
            const verdicts = sandboxes.filter((b) =>
              b.commands.some((c) => c.env.NIGEL_STAGE === 'review_verdict'),
            )
            assert.lengthOf(verdicts, 4)
            const checks = sandboxes.filter((b) =>
              b.commands.some((c) => c.env.NIGEL_STAGE === 'check_security'),
            )
            assert.deepStrictEqual(
              checks.map((box) => {
                const folder = box.commands.at(-1)?.env.NIGEL_FILES
                return new TextDecoder().decode(
                  box.files.get(`${folder}/security.json`),
                )
              }),
              [original, clean, clean],
            )
            assert.deepStrictEqual(
              verdicts.map((box) => box.commands.at(-1)?.env.SECURITY_REQUIRED),
              ['true', 'true', 'true', 'false'],
            )
            for (const source of ['standards', 'requirements']) {
              const stage = `${source}_review`
              const reports = events.filter(
                (e) =>
                  e.type === 'artifact.added' &&
                  (e.payload as { path: string }).path === `${source}.json`,
              )
              assert.lengthOf(reports, 4)
              for (const report of reports)
                assert.deepInclude(report.payload, { stage })
              for (const [index, verdict] of verdicts.entries()) {
                const expected: string | undefined = (
                  index === 0 ? sensitive : small
                ).outputs?.[stage]?.[0]?.[0]?.[1]
                assert.isDefined(expected)
                assert.deepInclude(JSON.parse(expected), {
                  version: 2,
                  source: stage,
                })
                const folder = verdict.commands.at(-1)?.env.NIGEL_FILES
                const file = verdict.files.get(`${folder}/${source}.json`)
                assert.deepStrictEqual(file, new TextEncoder().encode(expected))
              }
            }
          }),
      ),
  )
})

it('the security checkpoint samples only its own entry and attempt', () => {
  const security: FoldedRun = {
    stage: 'security',
    entry: 2,
    kind: 'agent',
    state: 'running',
    attempt: 2,
    reason: null,
    activeMs: 0,
    result: null,
    over: false,
    holder: null,
    usage: null,
    lostAttempts: 1,
    giveBacks: 0,
    nextTry: null,
    timeLimitOf: null,
    retried: false,
  }
  const task = {
    ...foldEvents([]),
    stage: 'security',
    visits: { security: 2, review_verdict: 1 },
    runs: {
      previous: {
        ...security,
        stage: 'review_verdict',
        entry: 1,
        state: 'succeeded',
      },
      peer: { ...security, stage: 'requirements_review' },
      current: security,
    },
  }
  const timing: Timing = { spans: [], omitted: 0 }
  currentTiming.run(timing, () => {
    const phases = new Map<string, 'returned' | 'submitting'>([
      ['current:1', 'returned'],
      ['peer:2', 'submitting'],
    ] as const)
    mark('reviews.entry2Stop', task, phases)
    assert.deepStrictEqual(timing.checkpoint?.progress, {
      entry: 2,
      phase: null,
      verdict: null,
      observation: null,
    })
    phases.set('current:2', 'submitting')
    mark('reviews.entry2Stop', task, phases)
    phases.set('current:2', 'returned')
    assert.equal(timing.checkpoint?.progress?.phase, 'submitting')
    mark('reviews.entry2Stop', { ...task, visits: { security: 3 } }, phases)
    assert.isNull(timing.checkpoint?.progress?.phase)
    assert.isTrue(
      observed(
        'reviews.entry2Stop',
        (t) => t.state === 'needs_decision',
        phases,
      )({ ...task, state: 'needs_decision' }),
    )
    assert.isUndefined(timing.checkpoint)
  })
})
