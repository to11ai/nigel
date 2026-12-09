import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { createTask } from '../../src/engine/create.ts'
import { walkTask } from '../../src/engine/walk.ts'
import { readContent } from '../../src/store/content.ts'
import { Database } from '../../src/store/database.ts'
import { readThread } from '../../src/store/thread.ts'
import { applyProcess, eventsOf, newTask, succeed } from '../helpers/engine.ts'
import { withStore } from '../helpers/store.ts'

// A plan that declares a link and a document, then a change.
const process = (artifacts: string) => `process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Write a short plan.
      result:
        type: object
        required: [plan, pr_url, links, stuck]
        properties:
          plan: { type: string }
          pr_url: { type: string }
          links: { type: array, items: { type: string } }
          stuck: { type: boolean }
      artifacts:
${artifacts}
      stops: result.stuck
    implement:
      needs: plan
      agent: builder
      prompt: Implement the plan.
`

const both = `        - url: result.pr_url
          title: Pull request
        - document: result.plan
          title: Plan`

const plan = {
  plan: 'Add GET /health.',
  pr_url: 'https://example.com/acme/api/pull/1',
  links: ['https://example.com/acme/api/issues/1'],
  stuck: false,
}

// The events of a thread after its `run.ended`.
const afterRun = (task: string) =>
  Effect.map(eventsOf(task), (events) =>
    events.slice(events.findIndex(({ type }) => type === 'run.ended') + 1),
  )

describe('an artifact', () => {
  it.effect(
    'is attached when the result is kept, before stops is read, and only once',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(process(both))
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, plan)
          const events = yield* afterRun(id)
          const document = (
            events[1]?.payload as { document?: { digest: string } } | undefined
          )?.document
          assert.deepStrictEqual(events.slice(0, 4), [
            {
              type: 'artifact.added',
              payload: { title: 'Pull request', url: plan.pr_url },
            },
            {
              type: 'artifact.added',
              payload: {
                title: 'Plan',
                document: { digest: document?.digest ?? '', size: 16 },
              },
            },
            {
              type: 'condition.evaluated',
              payload: {
                stage: 'plan',
                key: 'stops',
                expression: 'result.stuck',
                value: false,
                reads: [{ read: 'result.stuck', value: false }],
              },
            },
            { type: 'stage.passed', payload: { stage: 'plan', entry: 1 } },
          ])
          const database = yield* Database
          // The document is stored once, and the event refers to it.
          assert.strictEqual(
            yield* readContent(database, id, document?.digest ?? ''),
            plan.plan,
          )
          // A model wrote the result of an agent stage.
          const thread = yield* readThread(database, id)
          assert.deepStrictEqual(
            thread
              .filter(({ type }) => type === 'artifact.added')
              .map(({ trust }) => trust),
            ['agent', 'agent'],
          )
          // A second walk takes the artifacts of the run again.
          const count = (yield* eventsOf(id)).length
          yield* walkTask(id)
          assert.strictEqual((yield* eventsOf(id)).length, count)
        }),
      ),
  )

  it.effect(
    'is a document as long as one result, and a link keeps the limit of every other text',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(process(both))
          const long = 'a'.repeat(40 * 1024)
          // Why the link first: a claim takes the run of the oldest task,
          // and the task of the document goes on to a next run. Why the
          // clock: an id holds the time to the millisecond.
          const link = yield* createTask(newTask(project))
          yield* TestClock.adjust('1 millis')
          const document = yield* createTask(newTask(project))
          yield* succeed(link.id, {
            ...plan,
            pr_url: `https://example.com/${long}`,
          })
          assert.deepStrictEqual(yield* afterRun(link.id), [
            {
              type: 'task.needs_decision',
              payload: { reason: 'expression_error', stage: 'plan' },
            },
          ])
          yield* succeed(document.id, { ...plan, plan: long })
          assert.deepInclude((yield* afterRun(document.id))[1], {
            type: 'artifact.added',
          })
        }),
      ),
  )

  it.effect(
    'needs a decision when it cannot be evaluated, or its link is no http or https address',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(
            process(`        - url: result.links[1]`),
          )
          const fault = yield* createTask(newTask(project))
          yield* succeed(fault.id, plan)
          const script = yield* createTask(newTask(project))
          yield* succeed(script.id, {
            ...plan,
            links: [plan.pr_url, 'javascript:alert(1)'],
          })
          // A link that leaves an attribute of a board, and one with a
          // control character, are no such address either.
          const quoted = yield* createTask(newTask(project))
          yield* succeed(quoted.id, {
            ...plan,
            links: [plan.pr_url, 'https://example.com/"><script>x</script>'],
          })
          const control = yield* createTask(newTask(project))
          yield* succeed(control.id, {
            ...plan,
            links: [plan.pr_url, 'https://example.com/\u0007'],
          })
          for (const task of [fault.id, script.id, quoted.id, control.id]) {
            assert.deepStrictEqual(yield* afterRun(task), [
              {
                type: 'task.needs_decision',
                payload: { reason: 'expression_error', stage: 'plan' },
              },
            ])
          }
        }),
      ),
  )

  it.effect(
    'needs a decision when its document holds a zero character that the expression wrote',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(
            process(`        - document: '"a\\x00b"'
          title: Plan`),
          )
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, plan)
          assert.deepStrictEqual(yield* afterRun(id), [
            {
              type: 'task.needs_decision',
              payload: { reason: 'expression_error', stage: 'plan' },
            },
          ])
        }),
      ),
  )

  it.effect(
    'attaches none when a later one fails, and stores no document',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(
            process(`${both}
        - url: result.links[1]`),
          )
          const { id } = yield* createTask(newTask(project))
          yield* succeed(id, plan)
          assert.deepStrictEqual(yield* afterRun(id), [
            {
              type: 'task.needs_decision',
              payload: { reason: 'expression_error', stage: 'plan' },
            },
          ])
          const stored = yield* (yield* Database).query(
            'select 1 from contents where task = $1 and text = $2',
            [id, plan.plan],
          )
          assert.strictEqual(stored.length, 0)
        }),
      ),
  )
})
