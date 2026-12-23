import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { commentTask } from '../../src/engine/comment.ts'
import { createTask } from '../../src/engine/create.ts'
import { moveTask } from '../../src/engine/move.ts'
import { promptLimits } from '../../src/engine/prompt.ts'
import { answerQuestion } from '../../src/engine/questions.ts'
import { redirectTask } from '../../src/engine/redirect.ts'
import { claimRun } from '../../src/runs/claim.ts'
import { giveBack } from '../../src/runs/give-back.ts'
import { readContent } from '../../src/store/content.ts'
import { Database } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import type { PayloadOf } from '../../src/store/event-types.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import { applyProcess, newTask, queuedRun } from '../helpers/engine.ts'
import { awaitTask, claimAfter, runWithFakes } from '../helpers/execution.ts'
import { call, claimed, report, runner, submit } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'

const selecting = Effect.fnUntraced(function* (reads: string[]) {
  const context =
    yield* Effect.context<Effect.Services<ReturnType<typeof claimRun>>>()
  return {
    claim: (input: Parameters<typeof claimRun>[0]) =>
      Effect.provideContext(
        claimRun(input, { reads, prompt: { ...promptLimits, chars: 4000 } }),
        context,
      ),
  }
})

const finish = {
  type: 'call',
  name: 'submit_result',
  args: { result: {} },
} as const

it.effect(
  'a late answer restores the asking entry even with an empty selection',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(`process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Plan the service.
`)
        const { id: task } = yield* createTask(newTask(project))
        const run = yield* queuedRun(task)
        const { sessions } = yield* runWithFakes(
          (_, prompt) =>
            prompt.includes('# Earlier attempts')
              ? [finish]
              : [
                  {
                    type: 'call',
                    name: 'remember',
                    args: { key: 'host', text: 'example.org' },
                  },
                  {
                    type: 'call',
                    name: 'post_update',
                    args: { text: 'Checked DNS.' },
                  },
                  {
                    type: 'call',
                    name: 'add_follow_up',
                    args: { key: 'tls', title: 'Add TLS', reason: 'Later.' },
                  },
                  {
                    type: 'call',
                    name: 'ask',
                    args: { questions: [{ text: 'Which port?' }] },
                  },
                ],
          { warmPeriod: 0, overrides: yield* selecting([]) },
        )
        yield* awaitTask(
          task,
          (t) => t.runs[run]?.attempt === 1 && t.runs[run]?.state === 'paused',
        )
        yield* answerQuestion({
          task,
          writer: 'person',
          actor: alice,
          question: 1,
          text: '8080.',
        })
        yield* TestClock.adjust(defaults.runner.claimMs)
        const end = yield* awaitTask(task, (t) => t.state === 'finished')
        assert.strictEqual(end.runs[run]?.attempt, 2)
        assert.lengthOf(sessions, 2)
        for (const text of [
          'Which port?',
          '8080.',
          'example.org',
          'Checked DNS.',
          'Add TLS',
        ]) {
          assert.include(sessions[1]?.messages[0], text)
        }
        const db = yield* Database
        const events = yield* readThread(db, task)
        const specs = events
          .filter((e) => e.type === 'run.spec')
          .map((e) => e.payload as PayloadOf<'run.spec'>)
        const cursor = (type: string) =>
          events.find((e) => e.type === type)?.cursor ?? ''
        assert.deepInclude(specs[1], {
          events: [
            'task.created',
            'memory.recorded',
            'update.posted',
            'follow_up.added',
            'question.asked',
            'question.answered',
          ].map(cursor),
        })
        yield* removePayload(
          task,
          cursor('question.answered'),
          'Wrong port.',
          alice,
        )
        for (const [index, spec] of specs.entries()) {
          if (spec.kind !== 'agent')
            return assert.fail('expected an agent prompt')
          assert.strictEqual(
            yield* Effect.isFailure(readContent(db, task, spec.prompt.digest)),
            index === 1,
          )
        }
      }),
    ),
)

it.effect(
  'a second attempt recovers its work, but a new round and an owner move do not',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(`process:
  start: research
  stages:
    research:
      agent: planner
      prompt: Gather sources.
    draft:
      needs: research
      agent: planner
      prompt: Write the draft.
    edit:
      needs: draft
      loop:
        max: 2
        stages:
          review:
            agent: planner
            prompt: Review the draft.
            passes: task.visits.review >= 3
`)
        const { id: task } = yield* createTask(newTask(project))
        const person = { task, writer: 'person', actor: alice } as const
        const overrides = yield* selecting(['draft'])
        for (const [index, key] of ['research', 'draft', 'review'].entries()) {
          const attempt = yield* key === 'review'
            ? overrides.claim(runner)
            : claimed
          assert.isDefined(attempt)
          if (key === 'review') {
            assert.isTrue(
              (yield* call(attempt, 'post_update', {
                text: 'Discard this.'.repeat(300),
              })).ok,
            )
          }
          yield* call(attempt, 'post_update', { text: `${key} update` })
          yield* call(attempt, 'remember', { key, text: `${key} memory` })
          yield* call(attempt, 'add_follow_up', {
            key,
            title: `${key} finding`,
            reason: 'Later.',
          })
          yield* call(attempt, 'ask', {
            questions: [{ text: `${key} question` }],
          })
          yield* answerQuestion({
            ...person,
            question: index + 1,
            text: `${key} answer`,
          })
          if (key === 'review') {
            yield* commentTask({ ...person, text: 'Keep it short.' })
            yield* redirectTask({
              run: attempt.run,
              ...person,
              text: 'Check dates first.',
            })
            yield* giveBack({
              run: attempt.run,
              attempt: attempt.attempt,
              activeMs: 0,
            })
          } else {
            yield* submit(attempt, {})
            yield* report(attempt, { state: 'succeeded' })
          }
        }
        const review = yield* queuedRun(task)
        const { sessions } = yield* runWithFakes([finish], { overrides })
        const second = yield* claimAfter(task, review, 2)
        const paused = yield* awaitTask(
          task,
          (t) => t.state === 'needs_decision',
        )
        assert.strictEqual(paused.runs[second]?.attempt, 1)
        yield* moveTask({ ...person, stage: 'review' })
        yield* TestClock.adjust(defaults.runner.claimMs)
        yield* awaitTask(task, (t) => t.state === 'finished')
        assert.lengthOf(sessions, 3)
        const events = yield* readThread(yield* Database, task)
        const specs = events.filter((e) => e.type === 'run.spec').slice(3)
        const cursor = (type: string, index = 0) =>
          events.filter((e) => e.type === type)[index]?.cursor
        for (const [index, session] of sessions.entries()) {
          assert.lengthOf(session.messages, 1)
          const prompt = session.messages[0] ?? ''
          for (const item of ['question', 'answer', 'memory', 'finding']) {
            assert.notInclude(prompt, `research ${item}`)
            assert.include(prompt, `draft ${item}`)
            assert.strictEqual(prompt.includes(`review ${item}`), index === 0)
          }
          assert.include(prompt, 'Keep it short.')
          assert.include(prompt, 'Check dates first.')
          assert.notInclude(prompt, 'research update')
          assert.notInclude(prompt, 'draft update')
          assert.notInclude(prompt, 'Discard this.')
          assert.strictEqual(prompt.includes('review update'), index === 0)
          assert.strictEqual(
            prompt.includes('1 older update of this stage was left out'),
            index === 0,
          )
          assert.deepInclude(specs[index]?.payload, {
            events: [
              cursor('task.created'),
              cursor('memory.recorded', 1),
              cursor('follow_up.added', 1),
              cursor('question.asked', 1),
              cursor('question.answered', 1),
              cursor('result.submitted', 1),
              cursor('run.ended', 1),
              ...(index === 0
                ? [
                    cursor('update.posted', 3),
                    cursor('memory.recorded', 2),
                    cursor('follow_up.added', 2),
                    cursor('question.asked', 2),
                    cursor('question.answered', 2),
                  ]
                : []),
              cursor('comment.added'),
              cursor('redirect.requested'),
            ],
          })
        }
      }),
    ),
)
