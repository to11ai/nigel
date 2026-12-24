import { ok } from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { readDefinitionDir } from '../../src/definition/read.ts'
import { decideGate } from '../../src/engine/answer.ts'
import { createTask } from '../../src/engine/create.ts'
import { answerQuestion } from '../../src/engine/questions.ts'
import { readContent } from '../../src/store/content.ts'
import { Database } from '../../src/store/database.ts'
import type { PayloadOf } from '../../src/store/event-types.ts'
import { sha256 } from '../../src/store/hash.ts'
import { withTask } from '../../src/store/with-task.ts'
import {
  approve,
  eventsOf,
  newTask,
  queuedRun,
  readOpenGate,
  reject,
} from '../helpers/engine.ts'
import { awaitTask, runWithFakes } from '../helpers/execution.ts'
import { call, claim, report, submit } from '../helpers/runner.ts'
import { applyFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'
import { outputOf, runCommand } from './command.ts'

const root = resolve(import.meta.dirname, '../../../..')
const feature = Effect.gen(function* () {
  const files = yield* readDefinitionDir(resolve(root, '.nigel'), { root })
  const { project } = yield* applyFiles(files)
  const { id } = yield* createTask(newTask(project, { start: 'grill' }))
  return id
})
const decisions = {
  base: 'abcdef0123456789abcdef0123456789abcdef01',
  interview: JSON.stringify({
    reserved: ['path'],
    decisions: { path: '/health', status: '200' },
  }),
}

it.effect(
  'a fresh interview recovers discoveries and answers from both rounds',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const task = yield* feature
        const run = yield* queuedRun(task)
        const interview = runWithFakes(
          (_, prompt) => {
            if (prompt.includes('Use 200.'))
              return [
                {
                  type: 'call',
                  name: 'submit_result',
                  args: { result: decisions },
                },
              ]
            const second = prompt.includes('Use /health.')
            return [
              {
                type: 'call',
                name: 'post_update',
                args: { text: second ? 'No conflicts.' : 'Found the router.' },
              },
              {
                type: 'call',
                name: 'ask',
                args: {
                  questions: [
                    { text: second ? 'Which status?' : 'Which path?' },
                  ],
                },
              },
            ]
          },
          {
            provider: (fake) => ({ ...fake, name: 'local' }),
            warmPeriod: 0,
          },
        )
        // Why: a fresh runner claims the requeued interview on startup,
        // independent of when the previous runner scheduled its next claim.
        const round = (attempt: number, state: 'paused' | 'succeeded') =>
          Effect.scoped(
            Effect.gen(function* () {
              const runner = yield* interview
              yield* awaitTask(
                task,
                (t) =>
                  t.runs[run]?.state === state &&
                  t.runs[run]?.attempt === attempt,
              )
              yield* runner.stop
              assert.lengthOf(runner.sessions, 1)
              return runner.sessions[0]?.messages[0]
            }),
          )
        for (const [index, text] of ['Use /health.', 'Use 200.'].entries()) {
          yield* round(index + 1, 'paused')
          yield* answerQuestion({
            task,
            writer: 'person',
            actor: alice,
            question: index + 1,
            text,
          })
        }
        const prompt = yield* round(3, 'succeeded')
        for (const text of [
          'Found the router.',
          'Which path?',
          'Use /health.',
          'No conflicts.',
          'Which status?',
          'Use 200.',
        ]) {
          assert.include(prompt, text)
        }
        assert.deepStrictEqual(
          (yield* eventsOf(task))
            .map((e) => e.type)
            .filter(
              (type) => type === 'update.posted' || type === 'question.asked',
            ),
          [
            'update.posted',
            'question.asked',
            'update.posted',
            'question.asked',
          ],
        )
      }),
    ),
)

const next = Effect.fnUntraced(function* (stage: string) {
  const attempt = yield* claim({ providers: ['local'] })
  assert.isDefined(attempt)
  assert.strictEqual(attempt.stage, stage)
  return attempt
})

it.effect(
  'an oversized interview or document can be corrected before the draft check',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        yield* feature
        const grill = yield* next('grill')
        const limit = '🟢'.repeat(8192)
        assert.deepInclude(
          yield* submit(grill, { ...decisions, interview: `${limit}x` }),
          {
            ok: false,
            fault: 'result_invalid',
          },
        )
        assert.isTrue(
          (yield* submit(grill, { ...decisions, interview: limit })).ok,
        )
        yield* report(grill, { state: 'succeeded' })
        const author = yield* next('spec')
        assert.deepInclude(yield* submit(author, { document: `${limit}x` }), {
          ok: false,
          fault: 'result_invalid',
        })
        assert.isTrue((yield* submit(author, { document: limit })).ok)
        yield* report(author, { state: 'succeeded' })
        const check = yield* next('check_spec')
        for (const name of ['INTERVIEW', 'SPEC']) {
          assert.strictEqual(
            check.spec.variables.find((v) => v.name === name)?.value,
            limit,
          )
        }
      }),
    ),
)

it.effect(
  'settled decisions go straight to a draft and only the reviewed document can be approved',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const task = yield* feature
        const grill = yield* next('grill')
        ok(grill.spec.kind === 'agent')
        assert.sameMembers(
          grill.spec.skills.map((s) => s.name),
          ['grill-with-docs', 'grilling', 'domain-modeling'],
        )
        assert.isTrue((yield* submit(grill, decisions)).ok)
        yield* report(grill, { state: 'succeeded' })
        const dir = mkdtempSync(join(tmpdir(), 'draft-'))
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
        )
        const gate = 'spec_approval'
        const round = Effect.fnUntraced(function* (document: string) {
          const author = yield* next('spec')
          ok(author.spec.kind === 'agent')
          assert.deepStrictEqual(
            author.spec.skills.map((s) => s.name),
            ['to-spec'],
          )
          assert.isTrue((yield* submit(author, { document })).ok)
          yield* report(author, { state: 'succeeded' })
          const artifact = (yield* eventsOf(task)).findLast(
            (e) => e.type === 'artifact.added',
          )?.payload as PayloadOf<'artifact.added'>
          ok('document' in artifact)
          assert.strictEqual(
            yield* readContent(yield* Database, task, artifact.document.digest),
            document,
          )
          const check = yield* next('check_spec')
          ok(check.spec.kind === 'action')
          const result = join(dir, `result-${check.run}`)
          outputOf('sh', ['-ec', check.spec.command], {
            cwd: root,
            env: {
              PATH: process.env.PATH,
              NIGEL_RESULT_FILE: result,
              ...Object.fromEntries(
                check.spec.variables.map((v) => [v.name, v.value]),
              ),
            },
          })
          const file = JSON.parse(readFileSync(result, 'utf8'))
          assert.deepStrictEqual(file, {
            structural: 'pass',
            semanticReview: 'required',
            findings: [],
          })
          yield* report(check, {
            state: 'succeeded',
            result: { ok: true, exit_code: 0, file },
          })
          const review = yield* next('spec_review')
          ok(review.spec.kind === 'agent')
          assert.notStrictEqual(review.spec.agent, author.spec.agent)
          const context = yield* call(review, 'get_task', {})
          ok('task' in context)
          assert.deepInclude(context.task.results, {
            grill: { value: decisions, trust: 'agent' },
            spec: { value: { document }, trust: 'agent' },
          })
          assert.isEmpty(review.spec.secrets)
          assert.deepStrictEqual(review.spec.permissions, [
            { kind: 'read', match: '*', decision: 'allow' },
            { kind: 'search', match: '*', decision: 'allow' },
            { kind: 'think', match: '*', decision: 'allow' },
            { kind: '*', match: '*', decision: 'deny' },
          ])
          assert.isTrue((yield* submit(review, { findings: [] })).ok)
          yield* report(review, { state: 'succeeded' })
          const open = yield* readOpenGate(task, gate)
          assert.strictEqual(open.subject, document)
          return open
        })
        const draft = `## Problem Statement
No health probe
## Solution
GET /health
## User Stories
1. As an operator I can check availability.
## Implementation Decisions
Return 200
## Testing Decisions
Probe the route
## Out of Scope
Database status
## Further Notes
No authentication`
        const first = yield* round(draft)
        yield* reject(task, gate, 'Specify response body.')
        const current = yield* round(`${draft}\nEmpty response body`)
        assert.deepInclude(
          yield* decideGate({
            task,
            gate,
            decision: 'approved',
            digest: first.digest,
            writer: 'person',
            actor: alice,
            board: 'api',
            shown: 'client',
          }),
          { refused: 'digest_mismatch' },
        )
        assert.deepStrictEqual(yield* readOpenGate(task, gate), current)
        yield* approve(task, gate)
        const tickets = yield* next('tickets')
        ok(tickets.spec.kind === 'agent')
        assert.deepStrictEqual(
          tickets.spec.skills.map((s) => s.name),
          ['to-tickets'],
        )
        assert.isEmpty(tickets.spec.secrets)
        const context = yield* call(tickets, 'get_task', {})
        ok('task' in context)
        assert.deepInclude(context.task.results, {
          spec: { value: { document: current.subject }, trust: 'agent' },
        })
      }).pipe(Effect.scoped),
    ),
)

const ticketing = Effect.gen(function* () {
  const task = yield* feature
  for (const [stage, value] of [
    ['grill', decisions],
    ['spec', { document: 'Return 200.' }],
  ] as const) {
    const run = yield* next(stage)
    assert.isTrue((yield* submit(run, value)).ok)
    yield* report(run, { state: 'succeeded' })
  }
  yield* report(yield* next('check_spec'), {
    state: 'succeeded',
    result: {
      ok: true,
      exit_code: 0,
      file: { structural: 'pass', semanticReview: 'required', findings: [] },
    },
  })
  const review = yield* next('spec_review')
  assert.isTrue((yield* submit(review, { findings: [] })).ok)
  yield* report(review, { state: 'succeeded' })
  yield* approve(task, 'spec_approval')
  return task
})

it.effect('the ticketer can edit only the exact workspace breakdown', () =>
  withStore(() =>
    Effect.gen(function* () {
      const task = yield* ticketing
      const run = yield* queuedRun(task)
      yield* runWithFakes(
        (_, __, session) => {
          assert.isDefined(session.env.NIGEL_FILES)
          const workspace = dirname(session.env.NIGEL_FILES)
          const output = `${workspace}/breakdown.json`
          return [
            ...[
              'breakdown.json',
              output,
              '/other/workspace/breakdown.json',
              `${workspace}/nested/breakdown.json`,
              `${workspace}/../breakdown.json`,
              `${workspace}/nested/../breakdown.json`,
              `${workspace}/breakdown.json.bak`,
              `${workspace}/other.json`,
            ].map((subject) => ({
              type: 'permission' as const,
              id: subject,
              kind: 'edit' as const,
              title: 'Write breakdown.json',
              subject,
              allow:
                subject === output
                  ? [
                      {
                        type: 'write' as const,
                        path: 'breakdown.json',
                        text: '{}',
                      },
                    ]
                  : [],
              deny: [],
            })),
            { type: 'call', name: 'submit_result', args: { result: {} } },
          ]
        },
        { provider: (fake) => ({ ...fake, name: 'local' }) },
      )
      yield* awaitTask(
        task,
        (t) => t.runs[run]?.attempt === 1 && t.runs[run]?.state === 'succeeded',
      )
      assert.deepStrictEqual(
        (yield* eventsOf(task))
          .filter((e) => e.type === 'permission.decided')
          .map((e) => (e.payload as PayloadOf<'permission.decided'>).decision),
        ['allow', 'allow', 'deny', 'deny', 'deny', 'deny', 'deny', 'deny'],
      )
    }),
  ),
)

const probe = {
  id: 'probe',
  title: 'Add probe',
  kind: 'implementation',
  blockedBy: [],
}
const split = Effect.fnUntraced(function* (
  criterion: string,
  blockedBy: string[] = [],
) {
  const tickets = yield* next('tickets')
  const body = `## What to build\nAdd GET /health.\n## Acceptance criteria\n- [ ] ${criterion}`
  const text = JSON.stringify({
    version: 1,
    parent: { blockedBy: [] },
    existing: [],
    tickets: [{ ...probe, blockedBy, body, pullRequests: 1 }],
  })
  const input = {
    path: 'breakdown.json',
    digest: sha256(text),
    size: Buffer.byteLength(text),
  }
  assert.isTrue((yield* submit(tickets, {})).ok)
  yield* report(tickets, { state: 'succeeded', files: [input] })
  const check = yield* next('check_tickets')
  ok(check.spec.kind === 'action')
  assert.deepStrictEqual(check.spec.files, [input])
  const dir = mkdtempSync(join(tmpdir(), 'split-'))
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
  )
  writeFileSync(join(dir, input.path), text)
  const result = join(dir, 'result')
  const { status } = runCommand('sh', ['-ec', check.spec.command], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      NIGEL_FILES: dir,
      NIGEL_RESULT_FILE: result,
    },
  })
  const file = JSON.parse(readFileSync(result, 'utf8'))
  yield* report(check, {
    state: 'succeeded',
    result: { ok: status === 0, exit_code: status, file },
  })
  return {
    input,
    cursor: check.spec.catalogue.find((entry) => entry.path === input.path)
      ?.cursor,
    file,
    status,
  }
})

it.effect('a cyclic breakdown stops before ticket approval', () =>
  withStore(() =>
    Effect.gen(function* () {
      const task = yield* ticketing
      const { file, status } = yield* split('Return 200.', ['probe'])
      assert.equal(status, 1)
      assert.match(file.findings.join(' '), /cycle.*probe/)
      assert.deepStrictEqual((yield* eventsOf(task)).at(-1), {
        type: 'task.needs_decision',
        payload: { stage: 'check_tickets', reason: 'stopped' },
      })
    }).pipe(Effect.scoped),
  ),
)

it.effect(
  'identical summaries cannot transfer approval to a revised body or a later replacement',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const task = yield* ticketing
        const gate = 'tickets_approval'
        yield* split('Return 200.')
        const first = yield* readOpenGate(task, gate)
        yield* reject(task, gate, 'Specify the body.')
        const { input, cursor, status, file } = yield* split(
          'Return 200 without a body.',
        )
        assert.equal(status, 0)
        assert.deepStrictEqual(file.summary, {
          parentBlockers: [],
          tickets: [probe],
        })
        assert.isDefined(cursor)
        const current = yield* readOpenGate(task, gate)
        assert.deepStrictEqual(current.subject, {
          result: { ...file, ok: true, exit_code: 0 },
          files: [{ ...input, cursor, stage: 'tickets', trust: 'agent' }],
        })
        assert.deepInclude(
          yield* decideGate({
            task,
            gate,
            decision: 'approved',
            digest: first.digest,
            writer: 'person',
            actor: alice,
            board: 'api',
            shown: 'client',
          }),
          { refused: 'digest_mismatch' },
        )
        assert.deepStrictEqual(yield* readOpenGate(task, gate), current)
        yield* approve(task, gate)
        yield* withTask(task, ({ append }) =>
          append({
            type: 'artifact.added',
            actor: alice,
            payload: {
              stage: 'tickets',
              path: input.path,
              digest: sha256('new'),
              size: 3,
              replaces: cursor,
            },
          }),
        )
        const stop = yield* next('publish')
        assert.deepStrictEqual(stop.spec.files, [input])
        yield* report(stop, {
          state: 'succeeded',
          result: { ok: true, exit_code: 0 },
        })
        assert.deepStrictEqual((yield* eventsOf(task)).at(-1), {
          type: 'task.needs_decision',
          payload: { stage: 'publish', reason: 'not_passed' },
        })
      }).pipe(Effect.scoped),
    ),
)
