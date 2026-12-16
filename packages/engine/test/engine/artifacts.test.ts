import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { createTask } from '../../src/engine/create.ts'
import { redirectTask } from '../../src/engine/redirect.ts'
import { walkTask } from '../../src/engine/walk.ts'
import { inProcess, RunnerApi } from '../../src/runner/api.ts'
import { readContent } from '../../src/store/content.ts'
import { Database } from '../../src/store/database.ts'
import { readThread } from '../../src/store/thread.ts'
import { applyProcess, eventsOf, newTask, succeed } from '../helpers/engine.ts'
import { claimed, report, submit } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'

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
    'keeps only declared files in declaration order, and an action replaces an agent file',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(`process:
  start: write
  stages:
    write:
      agent: planner
      prompt: Write the report.
      artifacts:
        - file: out/report.pdf
          title: Report
        - file: notes
    check:
      needs: write
      run: check
      environment: docker-node
      artifacts: [{ file: out/report.pdf }]
`)
          const { id } = yield* createTask(newTask(project))
          const agent = yield* claimed
          assert.deepStrictEqual(agent.spec.declaredFiles, [
            'out/report.pdf',
            'notes',
          ])
          const pdf = {
            path: 'out/report.pdf',
            digest: 'a'.repeat(64),
            size: 123,
          }
          const notes = { path: 'notes', digest: 'b'.repeat(64), size: 0 }
          const checked = { ...pdf, digest: 'c'.repeat(64), size: 456 }
          yield* submit(agent, {})
          yield* report(agent, {
            state: 'succeeded',
            files: [notes, pdf, { ...notes, path: 'extra' }],
          })
          const action = yield* claimed
          assert.deepStrictEqual(action.spec.files, [pdf, notes])
          assert.deepStrictEqual(action.spec.declaredFiles, ['out/report.pdf'])
          yield* report(action, {
            state: 'succeeded',
            result: { ok: false, exit_code: 1 },
            files: [checked],
          })
          yield* walkTask(id)
          const events = yield* readThread(yield* Database, id)
          for (const event of events.filter(
            ({ type }) => type === 'run.spec',
          )) {
            assert.notInclude(JSON.stringify(event.payload), 'out/report.pdf')
          }
          const added = events.filter(({ type }) => type === 'artifact.added')
          assert.deepStrictEqual(
            added.map(({ payload, trust, run }) => ({ payload, trust, run })),
            [
              {
                payload: { ...pdf, stage: 'write', title: 'Report' },
                trust: 'agent',
                run: undefined,
              },
              {
                payload: { ...notes, stage: 'write' },
                trust: 'agent',
                run: undefined,
              },
              {
                payload: {
                  ...checked,
                  stage: 'check',
                  replaces: added[0]?.cursor,
                },
                trust: 'external',
                run: undefined,
              },
            ],
          )
          assert.deepInclude(events.at(-1)?.payload, { reason: 'not_passed' })
        }),
      ),
  )

  it.effect(
    'keeps only the next attempt’s file when a reported end crosses a redirect',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const api = RunnerApi.make(yield* inProcess)
          const { project } = yield* applyProcess(
            process('        - file: notes'),
          )
          const { id: task } = yield* createTask(newTask(project))
          const first = yield* claimed
          yield* submit(first, plan)
          yield* redirectTask({
            run: first.run,
            task,
            writer: 'person',
            actor: alice,
            text: 'Use port 8080.',
          })
          const old = { path: 'notes', digest: 'a'.repeat(64), size: 123 }
          assert.deepStrictEqual(
            yield* api.end({
              run: first.run,
              attempt: first.attempt,
              activeMs: 1000,
              outcome: { state: 'succeeded', files: [old] },
            }),
            { queued: true },
          )
          const second = yield* claimed
          assert.deepStrictEqual([second.run, second.attempt], [first.run, 2])
          yield* submit(second, { ...plan, plan: 'Serve on port 8080.' })
          const fresh = { path: 'notes', digest: 'b'.repeat(64), size: 456 }
          assert.deepStrictEqual(
            yield* api.end({
              run: second.run,
              attempt: second.attempt,
              activeMs: 1000,
              outcome: { state: 'succeeded', files: [fresh] },
            }),
            { queued: false },
          )
          assert.deepStrictEqual(
            (yield* eventsOf(task)).filter(
              ({ type }) => type === 'artifact.added',
            ),
            [{ type: 'artifact.added', payload: { ...fresh, stage: 'plan' } }],
          )
        }),
      ),
  )

  it.effect(
    'names the file fault and attaches nothing, even a link, document or earlier file',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(
            process(`${both}
        - file: notes
        - file: report.pdf`),
          )
          const notes = { path: 'notes', digest: 'a'.repeat(64), size: 0 }
          const path = 'report.pdf'
          for (const [fault, reports] of [
            ['unreported', []],
            ['missing', [{ path, fault: 'missing' }]],
            ['not_regular', [{ path, fault: 'not_regular' }]],
            ['secret', [{ path, fault: 'secret' }]],
            ['too_large', [{ path, fault: 'too_large' }]],
            [
              'too_large',
              [{ path, digest: 'b'.repeat(64), size: 100 * 1024 ** 2 + 1 }],
            ],
          ] as const) {
            const { id } = yield* createTask(newTask(project))
            const attempt = yield* claimed
            yield* submit(attempt, plan)
            yield* report(attempt, {
              state: 'succeeded',
              files: [notes, ...reports],
            })
            assert.deepStrictEqual(yield* afterRun(id), [
              {
                type: 'task.needs_decision',
                payload: {
                  reason: 'file_fault',
                  stage: 'plan',
                  files: [{ fault, paths: [path] }],
                },
              },
            ])
          }
          // A report without a kept result fails the run before any file is attached.
          const { id } = yield* createTask(newTask(project))
          yield* report(yield* claimed, {
            state: 'succeeded',
            files: [notes, { ...notes, path }],
          })
          assert.deepStrictEqual(yield* afterRun(id), [
            {
              type: 'task.needs_decision',
              payload: { reason: 'run_failed:no_result', stage: 'plan' },
            },
          ])
        }),
      ),
  )

  it.effect('names all the file faults even when an earlier link is bad', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(
          process(`${both}
        - file: notes
        - file: report.pdf
        - file: skipped
        - file: log`),
        )
        const { id } = yield* createTask(newTask(project))
        const attempt = yield* claimed
        yield* submit(attempt, { ...plan, pr_url: 'bad' })
        yield* report(attempt, {
          state: 'succeeded',
          files: [
            { path: 'log', fault: 'missing' },
            { path: 'notes', fault: 'missing' },
            {
              path: 'report.pdf',
              digest: 'a'.repeat(64),
              size: 101 * 1024 ** 2,
            },
          ],
        })
        assert.deepStrictEqual(yield* afterRun(id), [
          {
            type: 'task.needs_decision',
            payload: {
              reason: 'file_fault',
              stage: 'plan',
              files: [
                { fault: 'missing', paths: ['notes', 'log'] },
                { fault: 'too_large', paths: ['report.pdf'] },
                { fault: 'unreported', paths: ['skipped'] },
              ],
            },
          },
        ])
      }),
    ),
  )

  it.effect(
    'counts paths and distinct bytes across the whole declaration before attaching anything',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const mb = 1024 ** 2
          const files = Array.from({ length: 201 }, (_, i) => ({
            path: `out/${i}`,
            digest: Math.min(i, 10).toString(16).padStart(64, '0'),
            size: (i < 10 ? 100 : 24) * mb,
          }))
          // The first ten files hold 1000 MB. The others share the last 24 MB.
          for (const [count, fault, last] of [
            [200, undefined],
            [201, 'paths'],
            [12, 'task_size', { digest: 'f'.repeat(64), size: 1 }],
            [
              12,
              'task_size',
              { digest: 'a'.padStart(64, '0'), size: 24 * mb + 1 },
            ],
          ] as const) {
            const declared = files.slice(0, count)
            const { project } = yield* applyProcess(
              process(
                declared
                  .map(({ path }) => `        - file: ${path}`)
                  .join('\n'),
              ),
            )
            const { id } = yield* createTask(newTask(project))
            const attempt = yield* claimed
            yield* submit(attempt, plan)
            if (last !== undefined) declared[11] = { path: 'out/11', ...last }
            yield* report(attempt, { state: 'succeeded', files: declared })
            const events = yield* afterRun(id)
            if (fault === undefined) {
              assert.lengthOf(
                events.filter(({ type }) => type === 'artifact.added'),
                200,
              )
              yield* report(yield* claimed, {
                state: 'failed',
                reason: 'setup_failed',
              })
            } else {
              assert.deepStrictEqual(events, [
                {
                  type: 'task.needs_decision',
                  payload: {
                    reason: 'file_fault',
                    stage: 'plan',
                    files: [{ fault, paths: [`out/${count - 1}`] }],
                  },
                },
              ])
            }
          }
        }),
      ),
  )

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
