import { resolve } from 'node:path'
import { assert, beforeAll, it } from '@effect/vitest'
import { Effect, Queue } from 'effect'
import { TestClock } from 'effect/testing'
import type { Step } from '../../../../scripts/checkpoint.ts'
import { fakeDestination } from '../../../../scripts/fixtures/fake-destination.ts'
import { stageScript, startCase } from '../../src/cases/agent.ts'
import { checkSuite, type DefinitionCase } from '../../src/definition/cases.ts'
import { runAction } from '../../src/engine/background.ts'
import { createTask } from '../../src/engine/create.ts'
import { type FoldedTask, foldEvents, foldTask } from '../../src/engine/fold.ts'
import { moveTask } from '../../src/engine/move.ts'
import { Database } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import {
  approve,
  eventsOf,
  newTask,
  readOpenGate,
  reject,
  signal,
} from '../helpers/engine.ts'
import { awaiting } from '../helpers/receipts.ts'
import { applyFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'
import {
  clearCheckpoint,
  currentTiming,
  mark,
  observed,
  type Timing,
} from '../helpers/timing.ts'
import { attemptKey, factoryRunner, reviewWait } from './progress.ts'

const everyStage = Symbol('every stage')
const isPaused = (t: FoldedTask) =>
  t.state === 'waiting' || t.state === 'needs_decision'

function confirmedResult(gate: { subject: unknown }) {
  const { result, files } = gate.subject as { result: object; files: object[] }
  assert.lengthOf(files, 1)
  assert.deepInclude(files[0], {
    path: 'findings.json',
    stage: 'review_verdict',
  })
  return result
}

// Why file scope: every case uses the same checkout. A new file run must
// read the definition, linked skills and examples again.
const root = resolve(import.meta.dirname, '../../../..')
const inputs = Effect.runSync(
  Effect.cached(
    Effect.map(
      checkSuite(resolve(root, '.nigel'), { root }),
      ({ suite, problems }) => {
        assert.isDefined(suite, JSON.stringify(problems))
        return {
          files: Object.freeze(suite.files),
          cases: Object.freeze(
            Object.fromEntries(
              suite.cases.map((c) => [c.name, JSON.stringify(c)]),
            ),
          ),
        }
      },
    ),
  ),
)

// Why: a shuffle can put the longest case first. Suite validation belongs
// to file setup, outside that case's safety ceiling.
beforeAll(async () => {
  await Effect.runPromise(inputs)
})

const start = Effect.fnUntraced(function* (
  name: string,
  revision?: ReturnType<typeof fakeDestination>['revision'],
) {
  const suite = yield* inputs
  const fixture = suite.cases[name]
  assert.isDefined(fixture)
  // Why: the small case repeats the checked IDs in stage results and embedded review files.
  const example: DefinitionCase = JSON.parse(
    revision
      ? fixture
          .replaceAll(base, revision.base)
          .replaceAll('bcdef0123456789abcdef0123456789abcdef012', revision.head)
          .replaceAll('cdef0123456789abcdef0123456789abcdef0123', revision.tree)
          .replaceAll('d'.repeat(40), revision.merge)
      : fixture,
  )
  const { project } = yield* applyFiles(suite.files)
  const run = yield* startCase(project, example)
  const id = run.id
  const db = yield* Database
  const reports = yield* Queue.unbounded<string | null>()
  const queued = db.query(
    `select id, stage, attempt from runs where task = $1 and state = 'queued'`,
    [id],
  )
  const initial = yield* queued
  let script = { script: run.script, answer: run.answer }
  const { sessions, sandboxes, phases, claims, watch } = yield* factoryRunner(
    (turn, message, session) => {
      const steps = script.script(turn, message, session)
      if (session.env.NIGEL_STAGE !== 'outcome') return steps
      return [
        {
          type: 'permission',
          id: 'example',
          kind: 'read',
          title: 'Inspect the example',
          subject: '/work/run/workspace/landed/README.md',
          deny: [{ type: 'fail', text: 'Cannot inspect the example' }],
          allow: [],
        },
        {
          type: 'permission',
          id: 'edit',
          kind: 'edit',
          title: 'Change the example',
          subject: 'landed/README.md',
          allow: [{ type: 'fail', text: 'Reviewer can edit the example' }],
          deny: [],
        },
        {
          type: 'permission',
          id: 'ask',
          kind: 'other',
          title: 'Ask a question',
          subject: 'mcp__nigel__ask',
          source: { server: 'nigel', tool: 'ask' },
          allow: [{ type: 'fail', text: 'Reviewer can ask for a verdict' }],
          deny: [],
        },
        {
          type: 'permission',
          id: 'submit',
          kind: 'other',
          title: 'Submit the verdict',
          subject: 'mcp__nigel__submit_result',
          source: { server: 'nigel', tool: 'submit_result' },
          allow: steps,
          deny: [{ type: 'fail', text: 'Cannot submit the verdict' }],
        },
      ]
    },
    {
      provider: (fake) => ({ ...fake, name: 'local' }),
      secrets: [
        ['ANTHROPIC_API_KEY', 'auth-value'],
        ['FACTORY_PUSH_TOKEN', 'push-value'],
        ['GH_TOKEN', 'read-value'],
      ],
      answer: (_, command) => script.answer(command),
    },
    reports,
  )
  // Why: the runner claims immediately at startup, then once per interval.
  // Only a committed queued run needs a tick. Hold time through its report.
  let first = true
  const drive = Effect.fnUntraced(function* (
    reached: (task: FoldedTask) => boolean,
    visit?: string | typeof everyStage,
    step?: Step,
  ) {
    let [next] = first ? initial : yield* queued
    const timing = currentTiming.getStore()
    while (next) {
      const { id: run, stage, attempt } = next
      if (step && timing)
        timing.checkpoint = {
          step,
          stage: String(stage),
          run: 'queued',
          attempt: attempt === null ? null : Number(attempt),
        }
      if (stage === visit || visit === everyStage) {
        const state = yield* foldTask(db, id)
        if (reached(state)) {
          if (step) clearCheckpoint()
          return state
        }
      }
      const key = attemptKey(String(run), Number(attempt) + 1)
      watch(key)
      if (!first)
        yield* /* virtual timer: claim the queued run */ TestClock.adjust(
          defaults.runner.claimMs,
        )
      first = false
      const report = yield* awaiting(`${stage} ${key}`, Queue.take(reports))
      if (report === null) break
      assert.equal(report, key)
      ;[next] = yield* queued
    }
    const task = yield* foldTask(db, id)
    if (step) mark(step, task)
    if (next) assert.equal(task.state, 'needs_decision')
    assert.isTrue(reached(task), `${task.stage}: ${task.state} ${task.reason}`)
    if (step) clearCheckpoint()
    return task
  })
  if (name === 'small')
    yield* drive((t) => t.visits.standards_review === 1, 'standards_review')
  const paused = drive(isPaused)
  const outcome = drive(
    (t) => t.state === 'finished' || t.state === 'needs_decision',
  )
  if (name === 'small') {
    const confirmation = yield* paused
    assert.equal(confirmation.stage, 'confirm_without_plan')
    assert.isUndefined(confirmation.visits.pull_request)
    assert.isUndefined(confirmation.visits.conformance)
    const gate = yield* readOpenGate(id, 'confirm_without_plan')
    assert.deepStrictEqual(confirmedResult(gate), confirmation.results.check)
    yield* approve(id, 'confirm_without_plan')
  }
  return {
    id,
    project,
    sessions,
    sandboxes,
    phases,
    claims,
    drive,
    pauseAt: (step: Step) => drive(isPaused, undefined, step),
    outcome,
    paused,
    replay(
      stages: DefinitionCase['stages'],
      outputs?: DefinitionCase['outputs'],
    ) {
      script = stageScript(
        { ...example.stages, ...stages },
        { ...example.outputs, ...outputs },
      )
    },
  }
})

it.effect(
  'an eligible request waits for the owner and a signal alone cannot finish it',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, paused, sandboxes } = yield* start('small')
        const waiting = yield* paused
        assert.deepInclude(waiting, { state: 'waiting', stage: 'merged' })
        const url = 'https://github.com/acme/api/pull/7'
        const actions = sandboxes.flatMap((box) =>
          box.commands.filter(
            ({ env }) =>
              env.NIGEL_RESULT_FILE &&
              ['pull_request', 'eligibility'].includes(env.NIGEL_STAGE ?? ''),
          ),
        )
        assert.deepStrictEqual(
          actions.map(({ env }) => [
            env.NIGEL_STAGE,
            env.READY,
            env.REQUEST,
            env.FACTORY_PUSH_TOKEN,
          ]),
          [
            ['pull_request', 'true', undefined, undefined],
            ['eligibility', undefined, url, undefined],
          ],
        )
        assert.isTrue(
          (yield* eventsOf(id)).some(
            (e) =>
              e.type === 'artifact.added' &&
              (e.payload as { url?: string }).url === url,
          ),
        )
        yield* signal(id, 'merged', { merged: true })
        assert.deepInclude(yield* paused, {
          state: 'needs_decision',
          stage: 'merged',
          reason: 'not_passed',
        })
      }),
    ),
)

it.effect.each([
  'met',
  'unmet',
  'unverifiable',
  'wrong provenance',
  'wrong tree',
  'wrong revision',
])(
  'the dependent waits for a verified, independently met outcome: %s',
  (verdict) =>
    withStore((db) =>
      Effect.gen(function* () {
        const host = fakeDestination()
        yield* Effect.addFinalizer(() => Effect.sync(host.close))
        const { id, project, paused, outcome, replay, sessions, sandboxes } =
          yield* start('small', host.revision)
        const waiting = yield* paused
        assert.equal(waiting.stage, 'merged')
        assert.deepInclude(waiting.results.eligibility, {
          revision: host.revision,
        })
        const dependent = yield* createTask(newTask(project, { needs: [id] }))
        const unblock = runAction({
          task: dependent.id,
          kind: 'unblock',
          key: id,
        })
        assert.isFalse(yield* unblock)
        assert.equal(host.merge('interrupt'), 'interrupted')
        assert.isFalse(yield* unblock)
        const failed = verdict === 'wrong provenance'
        if (failed) host.pull.number = 8
        const { report, verification } = host.reconcile()
        const { landed } = report
        assert.equal(landed, host.tip())
        assert.equal(verification.result.verified, !failed)
        if (failed) assert.match(verification.result.reason, /GitHub/)
        const judged = !failed && verdict !== 'wrong tree'
        if (verdict === 'wrong tree') verification.result.tree = 'f'.repeat(40)
        replay({
          verify_merge: [verification],
          outcome: [
            {
              landed: verdict === 'wrong revision' ? report.head : landed,
              verdict: verdict === 'wrong revision' ? 'met' : verdict,
              evidence: 'README example inspected.',
            },
          ],
        })
        yield* signal(id, 'merged', report)
        const end = yield* outcome
        const met = verdict === 'met'
        assert.equal(end.state, met ? 'finished' : 'needs_decision')
        if (!met) assert.equal(end.stage, judged ? 'outcome' : 'verify_merge')
        const command = sandboxes
          .flatMap((box) => box.commands)
          .find(
            ({ env }) =>
              env.NIGEL_STAGE === 'verify_merge' && env.NIGEL_RESULT_FILE,
          )
        assert.deepInclude(command?.env, {
          BASE_COMMIT: host.revision.base,
          REPOSITORY: 'acme/api',
          NUMBER: '7',
          HEAD_COMMIT: report.head,
          TARGET: 'main',
          LANDED: landed,
          TREE: host.revision.tree,
          GH_TOKEN: 'read-value',
        })
        const judges = sessions.filter((s) => s.env.NIGEL_STAGE === 'outcome')
        assert.lengthOf(judges, judged ? 1 : 0)
        for (const { messages, env } of judges) {
          assert.equal(env.LANDED, landed)
          assert.isUndefined(env.FACTORY_PUSH_TOKEN)
          assert.isUndefined(env.GH_TOKEN)
          const prompt = messages.join('')
          assert.include(prompt, 'Use approval in the example.')
          assert.include(prompt, landed)
          assert.notMatch(
            prompt,
            /No rule violations|The example is correct|### implement/,
          )
        }
        if (verdict === 'unmet') {
          yield* moveTask({
            task: id,
            stage: 'merged',
            actor: alice,
            writer: 'person',
          })
          assert.equal((yield* paused).stage, 'merged')
          yield* signal(id, 'merged', { ...report, head: 'f'.repeat(40) })
          assert.equal((yield* paused).reason, 'not_passed')
          replay({
            outcome: [
              { landed, verdict: 'met', evidence: 'README corrected.' },
            ],
          })
          yield* moveTask({
            task: id,
            stage: 'outcome',
            actor: alice,
            writer: 'person',
          })
          const retry = yield* outcome
          assert.equal(retry.state, 'needs_decision')
        }
        assert.equal(yield* unblock, met)
        const thread = (yield* eventsOf(dependent.id)).map((e) => e.type)
        assert.deepStrictEqual(thread.slice(0, 2), [
          'task.created',
          'task.blocked',
        ])
        assert.equal(thread.includes('task.unblocked'), met)
        assert.equal(thread.includes('run.queued'), met)
        assert.equal(
          (yield* foldTask(db.app, dependent.id)).state === 'blocked',
          !met,
        )
      }),
    ),
)

it.effect(
  'a fresh observation of drift stops the task without discarding the eligible revision',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, paused, replay } = yield* start('small')
        const waiting = yield* paused
        assert.equal(waiting.stage, 'merged')
        const original = waiting.results.eligibility as {
          revision: Record<string, string>
        }
        for (const field of ['head', 'base']) {
          const revision = { ...original.revision, [field]: 'e'.repeat(40) }
          replay({
            eligibility: [
              {
                exit_code: 0,
                result: {
                  status: 'eligible',
                  authority: 'denied',
                  reasons: [],
                  revision,
                },
              },
            ],
          })
          yield* moveTask({
            task: id,
            stage: 'eligibility',
            writer: 'person',
            actor: alice,
            comment: 'Refresh before merging.',
          })
          const stopped = yield* paused
          assert.deepInclude(stopped, {
            state: 'needs_decision',
            stage: 'eligibility',
            reason: 'stopped',
          })
          assert.equal(stopped.visits.merged, 1)
          assert.equal(stopped.visits.pull_request, 1)
          const observations = Object.values(stopped.runs)
            .filter((run) => run.stage === 'eligibility')
            .map((run) => (run.result as typeof original).revision)
          assert.deepInclude(observations, original.revision)
          assert.deepInclude(observations, revision)
        }
      }),
    ),
)

const planned = Effect.gen(function* () {
  const run = yield* start('planned')
  const approval = yield* run.pauseAt('factory.approval')
  mark('factory.approvalStage', approval)
  assert.equal(approval.stage, 'plan_approval')
  clearCheckpoint()
  yield* approve(run.id, 'plan_approval')
  yield* run.drive(reviewWait(run.claims), everyStage)
  const deviations = yield* run.drive(
    observed('factory.deviations', isPaused, run.phases),
    everyStage,
  )
  mark('factory.deviationsStage', deviations, run.phases)
  assert.equal(deviations.stage, 'deviations')
  clearCheckpoint()
  return { ...run, deviations }
})

it.effect(
  'permission to proceed without a plan keeps both reviews but skips comparison',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, paused } = yield* start('sensitive')
        assert.equal((yield* paused).stage, 'no_plan')
        yield* approve(id, 'no_plan')
        const end = yield* paused
        assert.deepInclude(end, {
          state: 'needs_decision',
          stage: 'review_verdict',
          reason: 'stopped',
        })
        assert.deepInclude(end.visits, {
          standards_review: 1,
          requirements_review: 1,
          security: 1,
          check_security: 1,
        })
        assert.isUndefined(end.visits.conformance)
        assert.isUndefined(end.visits.deviations)
      }),
    ),
)

const base = 'abcdef0123456789abcdef0123456789abcdef01'
const expiry = {
  step: 'Document expiry',
  status: 'matched',
  evidence: 'Names 410.',
}
const comparisons = [
  expiry,
  {
    step: 'Give an example',
    status: 'deviated',
    evidence: 'Uses a table instead.',
    justification: 'The table makes both responses directly comparable.',
  },
]

function revision(
  head: string,
  round: number,
  entry = 1,
  target = base,
  mergeBase = target,
) {
  const identity = { base: target, head, round, entry }
  return {
    implement: [{ head }],
    check: [
      {
        exit_code: 0,
        result: { ...identity, classification: 'passed', tree: 'c'.repeat(40) },
      },
    ],
    measure: [
      {
        exit_code: 0,
        result: {
          base: target,
          head,
          mergeBase,
          files: [{ path: 'README.md' }],
          additions: 3,
          deletions: 0,
          small: true,
          security: false,
          specialists: [],
          evaluateSkills: false,
          patchAvailable: true,
        },
      },
    ],
    evaluate: [
      {
        exit_code: 0,
        result: {
          base: target,
          head,
          status: 'skipped',
          reason: 'No guidance changed',
        },
      },
    ],
    conformance: [{ ...identity, comparisons }],
  }
}

it.effect(
  'clean drift rechecks the unchanged head through a human merge and historical outcome',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, paused, outcome, drive, replay, sessions, sandboxes } =
          yield* start('small')
        const first = yield* paused
        assert.equal(first.stage, 'merged')
        const head = 'bcdef0123456789abcdef0123456789abcdef012'
        const next = 'f'.repeat(40)
        const tree = 'c'.repeat(40)
        const report = {
          number: 7,
          head,
          target: 'main',
          landed: 'e'.repeat(40),
        }
        const request = {
          ...(first.results.pull_request as object),
          base: next,
          tree,
          entry: 2,
        }
        const observed = first.results.eligibility as {
          revision: Record<string, string>
        }
        const fresh = {
          ...observed.revision,
          base: next,
          tree,
          merge: '1'.repeat(40),
        }
        replay({
          ...revision(head, 1, 2, next, base),
          pull_request: [{ exit_code: 0, result: request }],
          eligibility: [
            { exit_code: 0, result: { ...observed, revision: fresh } },
          ],
          verify_merge: [
            {
              exit_code: 0,
              result: {
                verified: true,
                repository: 'acme/api',
                ...report,
                tree,
              },
            },
          ],
        })
        const move = {
          task: id,
          stage: 'check',
          writer: 'person',
          actor: alice,
        } as const
        assert.deepInclude(yield* Effect.flip(moveTask(move)), {
          input: 'comment',
        })
        yield* moveTask({
          ...move,
          comment: 'Main advanced without conflicts.',
        })
        yield* drive(
          (t) =>
            t.visits.standards_review === 2 || t.state === 'needs_decision',
          'standards_review',
        )
        assert.equal((yield* paused).stage, 'confirm_without_plan')
        yield* approve(id, 'confirm_without_plan')
        const ready = yield* paused
        assert.equal(ready.stage, 'merged')
        assert.deepInclude(ready.visits, {
          build: 2,
          implement: 1,
          check: 2,
          measure: 2,
          evaluate: 2,
          standards_review: 2,
          requirements_review: 2,
          review_verdict: 2,
          pull_request: 2,
          eligibility: 2,
          merged: 2,
        })
        assert.deepInclude(ready.results.eligibility, { revision: fresh })
        for (const stage of ['standards_review', 'requirements_review']) {
          assert.deepInclude(
            sessions.filter((s) => s.env.NIGEL_STAGE === stage).at(-1)?.env,
            {
              BASE_COMMIT: next,
              HEAD_COMMIT: head,
              MERGE_BASE: base,
              BUILD_ENTRY: '2',
              BUILD_ROUND: '1',
            },
          )
        }
        yield* signal(id, 'merged', report)
        const end = yield* outcome
        assert.equal(end.state, 'finished')
        assert.deepInclude(end.visits, { verify_merge: 1, outcome: 1 })
        const verify = sandboxes
          .flatMap((box) => box.commands)
          .find(
            ({ env }) =>
              env.NIGEL_STAGE === 'verify_merge' && env.NIGEL_RESULT_FILE,
          )
        assert.deepInclude(verify?.env, {
          BASE_COMMIT: next,
          TREE: tree,
          LANDED: report.landed,
        })
      }),
    ),
)

it.effect(
  'a conflict renews the comparison for four rounds without losing the approved plan or visits',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, pauseAt, replay, sessions } = yield* planned
        const next = 'f'.repeat(40)
        const previous = yield* readOpenGate(id, 'deviations')
        replay({ pull_request: [{ exit_code: 1 }] })
        yield* approve(id, 'deviations')
        const stopped = yield* pauseAt('conflict.pullRequest')
        assert.equal(stopped.stage, 'pull_request')
        for (const round of [1, 2, 3, 4] as const) {
          const head = String(round).repeat(40)
          replay(revision(head, round, 2, next))
          if (round === 1)
            yield* moveTask({
              task: id,
              stage: 'implement',
              writer: 'person',
              actor: alice,
              comment: 'Resolve the conflict without changing the approach.',
            })
          else yield* reject(id, 'deviations', 'Correct the example.')
          const waiting = yield* pauseAt(`conflict.round${round}Deviations`)
          assert.equal(waiting.stage, 'deviations')
          assert.equal(waiting.rounds.build, round)
          assert.deepInclude(waiting.visits, {
            build: 2,
            plan: 1,
            plan_approval: 1,
            approved_plan: 1,
            implement: round + 1,
            check: round + 1,
            measure: round + 1,
            conformance: round + 1,
            deviations: round + 1,
          })
          const gate = yield* readOpenGate(id, 'deviations')
          assert.notEqual(gate.digest, previous.digest)
          assert.deepInclude(confirmedResult(gate), {
            head,
            base: next,
            entry: 2,
            round,
          })
        }
        assert.deepStrictEqual(
          sessions
            .filter((s) => s.env.NIGEL_STAGE === 'implement')
            .map((s) => s.env.BASE_COMMIT),
          [base, 'origin/main', next, next, next],
        )
        yield* reject(id, 'deviations')
        const exhausted = yield* pauseAt('conflict.exhaustion')
        assert.deepInclude(exhausted, {
          state: 'needs_decision',
          reason: 'not_passed',
        })
        assert.equal(exhausted.visits.implement, 5)
      }),
    ),
)

it.effect(
  'a correction needs renewed permission without a plan and replan stops for a person',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, paused, replay, sessions } = yield* start('sensitive')
        assert.equal((yield* paused).stage, 'no_plan')
        const previous = yield* readOpenGate(id, 'no_plan')
        yield* approve(id, 'no_plan')
        const stopped = yield* paused
        assert.equal(stopped.stage, 'review_verdict')
        const head = 'b'.repeat(40)
        const next = 'f'.repeat(40)
        replay({
          ...revision(head, 1, 2, next),
          measure: [
            {
              exit_code: 0,
              result: {
                ...(stopped.results.measure as object),
                base: next,
                mergeBase: next,
                head,
              },
            },
          ],
          check_security: [
            { exit_code: 0, result: { valid: true, pending: true, review: 2 } },
          ],
          review_verdict: [
            {
              exit_code: 0,
              result: { verdict: 'replan', sources: ['security'] },
            },
          ],
        })
        yield* moveTask({
          task: id,
          stage: 'implement',
          writer: 'person',
          actor: alice,
          comment: 'Correct the approval example.',
        })
        const again = yield* paused
        assert.equal(again.stage, 'no_plan')
        const current = yield* readOpenGate(id, 'no_plan')
        assert.notEqual(current.digest, previous.digest)
        assert.deepInclude(current.subject, { base: next, head })
        yield* approve(id, 'no_plan')
        const end = yield* paused
        assert.deepInclude(end, {
          state: 'needs_decision',
          stage: 'review_verdict',
          reason: 'stopped',
        })
        assert.deepInclude(end.visits, {
          implement: 2,
          no_plan: 2,
          evaluate: 2,
          standards_review: 2,
          requirements_review: 2,
          security: 2,
          check_security: 2,
        })
        assert.isUndefined(end.visits.plan)
        assert.deepInclude(
          sessions.filter((s) => s.env.NIGEL_STAGE === 'security').at(-1)?.env,
          { BASE_COMMIT: next, HEAD_COMMIT: head },
        )
      }),
    ),
)

it.effect.each(['prepare_standards', 'review_verdict', 'approved_follow_ups'])(
  'moving past an unanswered second follow-up gate cannot confirm new files at %s',
  (stage) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, drive, pauseAt, replay, sandboxes, phases } =
          yield* start('feedback')
        const first = yield* drive((task) => {
          mark(
            task.visits.standards_review
              ? 'followUps.firstGate'
              : 'followUps.firstReview',
            task,
            phases,
          )
          return isPaused(task)
        }, everyStage)
        assert.equal(first.stage, 'confirm_follow_ups')
        clearCheckpoint()
        replay(
          {
            ...revision('d'.repeat(40), 2),
            review_verdict: [
              {
                exit_code: 0,
                result: { verdict: 'correct', sources: ['standards_review'] },
              },
            ],
            correct: [{ exit_code: 0 }],
          },
          {
            review_verdict: [
              [['findings.json', '{"proposed":[{"id":"expiry"}]}']],
            ],
            answer: [
              [
                [
                  'answers.json',
                  '{"version":2,"items":[{"id":"expiry","disposition":"follow_up"}]}',
                ],
              ],
            ],
          },
        )
        yield* approve(id, 'confirm_follow_ups')
        yield* drive(
          (t) => t.visits.correct === 1,
          'correct',
          'followUps.correction',
        )
        const second = yield* pauseAt('followUps.secondGate')
        mark('followUps.secondGate', second)
        assert.equal(second.stage, 'confirm_follow_ups')
        assert.deepInclude(second.visits, {
          confirm_follow_ups: 2,
          answer: 2,
          review_verdict: 2,
        })
        const confirmations = (name: string) =>
          sandboxes.flatMap((box) =>
            box.commands
              .filter(
                ({ env }) =>
                  env.NIGEL_STAGE === name &&
                  env.NIGEL_RESULT_FILE === `${env.TMPDIR}/result.json`,
              )
              .map(({ env }) => env.FOLLOW_UPS_CONFIRMED),
          )
        assert.deepStrictEqual(confirmations('prepare_standards'), ['true'])
        assert.deepStrictEqual(confirmations('review_verdict'), [
          'false',
          'true',
        ])
        clearCheckpoint()
        replay(
          {
            prepare_standards: [
              { exit_code: 0, result: { valid: false, visit: 3 } },
            ],
            review_verdict: [
              { exit_code: 0, result: { verdict: 'ask', sources: [] } },
            ],
          },
          {
            prepare_standards: [[['standards-handoff.json', '{}']]],
            review_verdict: [[['findings.json', '{}']]],
          },
        )
        yield* moveTask({
          task: id,
          stage,
          writer: 'person',
          actor: alice,
          comment: 'Skip the unanswered gate.',
        })
        const end = yield* pauseAt('followUps.stop')
        mark('followUps.stop', end)
        if (stage === 'approved_follow_ups') {
          assert.equal(end.reason, 'file_fault')
        } else {
          assert.deepStrictEqual(
            confirmations(stage),
            stage === 'review_verdict'
              ? ['false', 'true', 'false']
              : ['true', 'false'],
          )
          assert.equal(end.reason, 'stopped')
        }
        assert.equal(end.stage, stage)
        assert.equal(end.state, 'needs_decision')
        clearCheckpoint()
      }),
    ),
)

it.effect.each(['implement', 'approved_plan'])(
  'a replacement plan cannot borrow the earlier approval after a move to %s',
  (target) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, pauseAt, replay } = yield* planned
        replay(
          {
            ...revision('a'.repeat(40), 1, 2),
            approved_plan: [{ exit_code: 0, result: { plan: 2, approval: 2 } }],
            plan: [
              {
                steps: ['Document expiry', 'Give an example'],
                files: ['other.md'],
                tests: ['Check links'],
                risks: ['Broken links'],
              },
            ],
          },
          {
            plan_identity: [
              [['plan-identity.json', '{"plan":2,"approval":2}']],
            ],
          },
        )
        const move = (stage: string) =>
          moveTask({
            task: id,
            stage,
            writer: 'person',
            actor: alice,
            comment: 'Revisit the change.',
          })
        yield* move('plan')
        const replacement = yield* pauseAt('factory.replacement')
        mark('factory.replacementStage', replacement)
        assert.equal(replacement.stage, 'plan_approval')
        clearCheckpoint()
        yield* move(target)
        const stopped = yield* pauseAt('factory.stop')
        mark('factory.state', stopped)
        assert.equal(stopped.state, 'needs_decision')
        mark('factory.visits', stopped)
        assert.equal(stopped.visits.deviations, 1)
        mark('factory.stage', stopped)
        if (target === 'approved_plan') {
          assert.equal(stopped.stage, 'approved_plan')
          mark('factory.reason', stopped)
          assert.equal(stopped.reason, 'file_fault')
          mark('factory.implementVisits', stopped)
          assert.equal(stopped.visits.implement, 1)
        } else {
          assert.equal(stopped.stage, 'conformance')
          mark('factory.reason', stopped)
          assert.equal(stopped.reason, 'stopped')
        }
        clearCheckpoint()
      }),
    ),
)

it.effect(
  'a person can reject a clean comparison and accept a deviation on the next commit',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, sessions, paused, replay, sandboxes } = yield* planned
        const first = yield* readOpenGate(id, 'deviations')
        assert.deepInclude(confirmedResult(first), {
          head: 'a'.repeat(40),
          comparisons: [
            {
              step: 'Document expiry',
              status: 'matched',
              evidence: 'README names 410.',
            },
            {
              step: 'Give an example',
              status: 'matched',
              evidence: 'README shows an expired link.',
            },
          ],
        })
        const head = 'b'.repeat(40)
        replay({ ...revision(head, 2), pull_request: [{ exit_code: 1 }] })
        yield* reject(id, 'deviations', 'Use a table.')
        const next = yield* paused
        assert.equal(next.stage, 'deviations')
        assert.deepInclude(next.visits, {
          plan_approval: 1,
          implement: 2,
          check: 2,
          measure: 2,
          standards_review: 2,
          requirements_review: 2,
          security: 1,
          check_security: 1,
          conformance: 2,
        })
        const second = yield* readOpenGate(id, 'deviations')
        assert.notEqual(first.digest, second.digest)
        assert.deepStrictEqual(confirmedResult(second), {
          base,
          head,
          entry: 1,
          round: 2,
          comparisons,
        })
        const reviews = sessions.filter(
          (s) => s.env.NIGEL_STAGE === 'conformance',
        )
        assert.deepStrictEqual(
          reviews.map((s) => s.env.HEAD_COMMIT),
          ['a'.repeat(40), head],
        )
        for (const { messages, env } of reviews) {
          const prompt = messages.join('')
          assert.include(prompt, 'Confusing missing and expired links')
          assert.include(prompt, 'Give an example')
          assert.notMatch(
            prompt,
            /No violations|Expiry documented|No disclosure risk|standards\.json|requirements\.json|security\.json/,
          )
          assert.isUndefined(env.FACTORY_PUSH_TOKEN)
        }
        yield* approve(id, 'deviations')
        assert.deepInclude(yield* paused, {
          state: 'needs_decision',
          stage: 'pull_request',
          reason: 'stopped',
        })
        const request = sandboxes
          .flatMap((box) => box.commands)
          .find(
            ({ env }) =>
              env.NIGEL_STAGE === 'pull_request' && env.NIGEL_RESULT_FILE,
          )
        assert.deepInclude(request?.env, {
          READY: 'true',
          DEVIATIONS: '2',
          BUILD_ROUND: '2',
          HEAD_COMMIT: head,
        })
      }),
    ),
)

it.effect(
  'one regression, one correctable review and two rejected comparisons consume one build entry',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, drive, paused, replay, sessions } = yield* start('planned')
        assert.equal((yield* paused).stage, 'plan_approval')
        const head = 'a'.repeat(40)
        const second = revision('b'.repeat(40), 2)
        const third = revision('c'.repeat(40), 3)
        const clean = { status: 'complete', summary: 'Expiry documented' }
        replay(
          {
            ...third,
            implement: [{ head }, ...second.implement, ...third.implement],
            check: [
              {
                exit_code: 1,
                result: {
                  classification: 'regression',
                  base,
                  head,
                  entry: 1,
                  round: 1,
                  reports: { head: { tail: 'Invalid link' } },
                },
              },
              ...second.check,
              ...third.check,
            ],
            measure: [...second.measure, ...third.measure],
            evaluate: [...second.evaluate, ...third.evaluate],
            standards_review: [clean, clean],
            requirements_review: [
              { status: 'complete', summary: 'Missing 410' },
              clean,
            ],
            review_verdict: [
              {
                exit_code: 0,
                result: {
                  verdict: 'correct',
                  sources: ['requirements_review'],
                },
              },
              { exit_code: 0, result: { verdict: 'pass', sources: [] } },
            ],
            correct: [{ exit_code: 0 }],
            answer: [
              { status: 'complete', summary: 'Named 410', followUps: false },
            ],
            prepare_requirements: [
              { exit_code: 0, result: { valid: true, visit: 2 } },
            ],
          },
          {
            standards_review: [
              [['standards.json', '{}']],
              [['standards.json', '{}']],
            ],
            requirements_review: [
              [['requirements.json', '{"findings":[{"id":"expiry"}]}']],
              [['requirements.json', '{"findings":[]}']],
            ],
            review_verdict: [
              [['findings.json', '{"id":"expiry"}']],
              [['findings.json', '{}']],
            ],
            answer: [
              [['answers.json', '{"id":"expiry","disposition":"fixed"}']],
            ],
            prepare_requirements: [
              [
                [
                  'requirements-handoff.json',
                  '{"id":"expiry","answer":"Named 410"}',
                ],
              ],
            ],
          },
        )
        yield* approve(id, 'plan_approval')
        yield* drive((t) => t.visits.implement === 2, 'implement')
        yield* drive((t) => t.visits.correct === 1, 'correct')
        yield* drive((t) => t.visits.answer === 1, 'answer')
        assert.equal((yield* paused).stage, 'deviations')
        assert.deepInclude(
          confirmedResult(yield* readOpenGate(id, 'deviations')),
          {
            entry: 1,
            round: 3,
            head: 'c'.repeat(40),
          },
        )
        replay(revision('d'.repeat(40), 4))
        yield* reject(id, 'deviations')
        assert.equal((yield* paused).stage, 'deviations')
        assert.deepInclude(
          confirmedResult(yield* readOpenGate(id, 'deviations')),
          {
            entry: 1,
            round: 4,
            head: 'd'.repeat(40),
          },
        )
        yield* reject(id, 'deviations')
        const end = yield* paused
        assert.deepStrictEqual((yield* eventsOf(id)).at(-1), {
          type: 'task.needs_decision',
          payload: { stage: 'build', reason: 'not_passed', rounds: 4 },
        })
        assert.deepInclude(end.visits, {
          build: 1,
          plan_approval: 1,
          implement: 4,
          check: 4,
          measure: 3,
          standards_review: 3,
          requirements_review: 3,
          review_verdict: 3,
          correct: 1,
          answer: 1,
          prepare_requirements: 1,
          conformance: 2,
          deviations: 2,
        })
        assert.isUndefined(end.visits.pull_request)
        assert.deepStrictEqual(
          sessions
            .filter((s) => s.env.NIGEL_STAGE === 'requirements_review')
            .map((s) => [s.env.HEAD_COMMIT, s.env.HANDOFF]),
          [
            ['b'.repeat(40), 'false'],
            ['c'.repeat(40), 'true'],
            ['d'.repeat(40), 'false'],
          ],
        )
      }),
    ),
)

it.effect(
  'a second same-head request stops at the verdict before a sixth reviewer visit',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, drive, pauseAt, replay } = yield* planned
        const feedback = (head: string, round: number, visit: number) => {
          const clean = { status: 'complete', summary: 'Expiry documented' }
          replay(
            {
              ...revision(head, round),
              standards_review: [
                { status: 'complete', summary: 'Wording' },
                clean,
              ],
              requirements_review: [clean, clean],
              review_verdict: [
                {
                  exit_code: 0,
                  result: { verdict: 'pass', sources: ['standards_review'] },
                },
                { exit_code: 0, result: { verdict: 'pass', sources: [] } },
              ],
              answer: [
                {
                  status: 'complete',
                  summary: 'Already explained',
                  followUps: false,
                },
              ],
              prepare_standards: [
                { exit_code: 0, result: { valid: true, visit } },
              ],
            },
            {
              standards_review: [
                [['standards.json', '{}']],
                [['standards.json', '{}']],
              ],
              requirements_review: [
                [['requirements.json', '{}']],
                [['requirements.json', '{}']],
              ],
              review_verdict: [
                [['findings.json', '{"id":"wording"}']],
                [['findings.json', '{}']],
              ],
              answer: [[['answers.json', '{"disposition":"not_applicable"}']]],
              prepare_standards: [
                [['standards-handoff.json', '{"id":"wording"}']],
              ],
            },
          )
        }
        feedback('b'.repeat(40), 2, 3)
        yield* reject(id, 'deviations')
        yield* drive(
          (t) => t.visits.answer === 1,
          'answer',
          'sameHead.firstAnswer',
        )
        const second = yield* pauseAt('sameHead.secondGate')
        mark('sameHead.secondStage', second)
        assert.equal(second.stage, 'deviations')
        clearCheckpoint()
        replay(revision('c'.repeat(40), 3))
        yield* reject(id, 'deviations')
        const third = yield* pauseAt('sameHead.thirdGate')
        mark('sameHead.thirdStage', third)
        assert.equal(third.stage, 'deviations')
        clearCheckpoint()
        feedback('d'.repeat(40), 4, 6)
        yield* reject(id, 'deviations')
        yield* drive(
          (t) => t.visits.review_verdict === 5,
          'review_verdict',
          'sameHead.fifthVerdict',
        )
        const end = yield* pauseAt('sameHead.stop')
        mark('sameHead.state', end)
        assert.deepInclude(end, {
          reason: 'stopped',
          stage: 'review_verdict',
          state: 'needs_decision',
        })
        mark('sameHead.visits', end)
        assert.deepInclude(end.visits, {
          implement: 4,
          standards_review: 5,
          requirements_review: 5,
          answer: 1,
          deviations: 3,
        })
        clearCheckpoint()
      }),
    ),
)

it.effect(
  'a check regression and three human rejections exhaust one build entry',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, paused, replay } = yield* planned
        const head = 'b'.repeat(40)
        const third = revision('c'.repeat(40), 3)
        replay({
          ...third,
          implement: [{ head }, ...third.implement],
          check: [
            {
              exit_code: 1,
              result: {
                classification: 'regression',
                base,
                head,
                entry: 1,
                round: 2,
                reports: { head: { tail: 'Invalid link' } },
              },
            },
            ...third.check,
          ],
        })
        yield* reject(id, 'deviations')
        assert.equal((yield* paused).rounds.build, 3)
        replay(revision('d'.repeat(40), 4))
        yield* reject(id, 'deviations')
        assert.equal((yield* paused).rounds.build, 4)
        yield* reject(id, 'deviations')
        const end = yield* paused
        assert.deepStrictEqual((yield* eventsOf(id)).at(-1), {
          type: 'task.needs_decision',
          payload: { stage: 'build', reason: 'not_passed', rounds: 4 },
        })
        assert.deepInclude(end.visits, {
          plan_approval: 1,
          implement: 4,
          check: 4,
          deviations: 3,
        })
      }),
    ),
)

it.effect.each([
  { head: 'a'.repeat(40) },
  { comparisons: [expiry, expiry] },
  {
    comparisons: [
      expiry,
      {
        step: 'Give an example',
        status: 'deviated',
        evidence: 'Uses a table.',
      },
    ],
  },
  { comparisons: comparisons.map((c) => ({ ...c, status: 'unverified' })) },
])(
  'a stale or incomplete comparison stops before another decision: %j',
  (change) =>
    withStore(() =>
      Effect.gen(function* () {
        const { id, pauseAt, deviations, replay } = yield* planned
        const second = revision('b'.repeat(40), 2)
        replay({
          ...second,
          conformance: [{ ...second.conformance[0], ...change }],
        })
        mark('comparison.reject', deviations)
        yield* reject(id, 'deviations')
        clearCheckpoint()
        const stopped = yield* pauseAt('comparison.pause')
        mark('comparison.state', stopped)
        assert.equal(stopped.state, 'needs_decision')
        mark('comparison.stage', stopped)
        assert.equal(stopped.stage, 'conformance')
        mark('comparison.reason', stopped)
        assert.equal(stopped.reason, 'stopped')
        clearCheckpoint()
      }),
    ),
)

it('the review wait samples runner calls only across consecutive queued polls', () => {
  const task: FoldedTask = {
    ...foldEvents([]),
    stage: 'evaluate',
    runs: {
      current: {
        stage: 'evaluate',
        entry: 1,
        kind: 'action',
        state: 'queued',
        attempt: null,
        reason: null,
        activeMs: 0,
        result: null,
        over: false,
        holder: null,
        usage: null,
        lostAttempts: 0,
        giveBacks: 0,
        nextTry: null,
        timeLimitOf: null,
        retried: false,
      },
    },
  }
  const timing: Timing = { spans: [], omitted: 0 }
  currentTiming.run(timing, () => {
    const claims = { starts: 3, empty: 2, pending: false }
    const poll = reviewWait(claims)
    const sample = () => timing.checkpoint?.runnerClaims
    assert.isFalse(poll(task))
    const idle = {
      polls: 1,
      pendingAtFirst: false,
      started: false,
      pending: false,
      empty: false,
    }
    assert.deepStrictEqual(sample(), idle)
    claims.starts++
    claims.pending = true
    poll(task)
    assert.deepStrictEqual(sample(), {
      ...idle,
      polls: 2,
      started: true,
      pending: true,
    })
    poll({ ...task, stage: 'measure' })
    assert.isUndefined(sample())
    poll(task)
    claims.pending = false
    claims.empty++
    assert.deepStrictEqual(sample(), {
      ...idle,
      pendingAtFirst: true,
      pending: true,
    })
    poll(task)
    assert.deepStrictEqual(sample(), {
      ...idle,
      polls: 2,
      pendingAtFirst: true,
      empty: true,
    })
    assert.isTrue(poll({ ...task, visits: { standards_review: 1 } }))
    assert.isUndefined(timing.checkpoint)
  })
})
