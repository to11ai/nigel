import { ok } from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { readDefinitionDir } from '../../src/definition/read.ts'
import { decideGate } from '../../src/engine/answer.ts'
import { createTask } from '../../src/engine/create.ts'
import { answerQuestion } from '../../src/engine/questions.ts'
import { readContent } from '../../src/store/content.ts'
import { Database } from '../../src/store/database.ts'
import type { PayloadOf } from '../../src/store/event-types.ts'
import {
  approve,
  eventsOf,
  newTask,
  queuedRun,
  readOpenGate,
  reject,
} from '../helpers/engine.ts'
import { runWithFakes, untilTask } from '../helpers/execution.ts'
import { call, claim, report, submit } from '../helpers/runner.ts'
import { applyFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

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
        const { sessions } = yield* runWithFakes(
          (_, prompt) => {
            if (prompt.includes('# Stage: spec')) return [{ type: 'hang' }]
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
            warmPeriod: 1000,
          },
        )
        for (const [index, text] of ['Use /health.', 'Use 200.'].entries()) {
          yield* untilTask(
            task,
            (t) =>
              t.runs[run]?.state === 'paused' &&
              t.runs[run]?.attempt === index + 1,
          )
          yield* answerQuestion({
            task,
            writer: 'person',
            actor: alice,
            question: index + 1,
            text,
          })
        }
        yield* untilTask(task, (t) => t.runs[run]?.state === 'succeeded')
        for (const text of [
          'Found the router.',
          'Which path?',
          'Use /health.',
          'No conflicts.',
          'Which status?',
          'Use 200.',
        ]) {
          assert.include(sessions[2]?.messages[0], text)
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
          execFileSync('sh', ['-ec', check.spec.command], {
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
        assert.deepStrictEqual(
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
        const stop = yield* next('tickets')
        yield* report(stop, {
          state: 'succeeded',
          result: { ok: true, exit_code: 0 },
        })
        assert.deepStrictEqual((yield* eventsOf(task)).at(-1), {
          type: 'task.needs_decision',
          payload: { stage: 'tickets', reason: 'not_passed' },
        })
      }).pipe(Effect.scoped),
    ),
)
