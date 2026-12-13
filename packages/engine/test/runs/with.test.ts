import { createHash } from 'node:crypto'
import { assert, describe, it } from '@effect/vitest'
import { Duration, Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { validateDefinition } from '../../src/definition/validate.ts'
import { createTask, type Writer } from '../../src/engine/create.ts'
import type { Claimed } from '../../src/runs/claim.ts'
import { readContent } from '../../src/store/content.ts'
import { Database } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import { newTask, withProcess } from '../helpers/engine.ts'
import { runWithFakes, untilTask } from '../helpers/execution.ts'
import { claim, claimed, report, submit } from '../helpers/runner.ts'
import { applyFiles, fixtureFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

// A plan by an agent, a lint by a command, and a check whose `with` reads
// them. The environment sets a variable that `with` replaces.
const process = (variables: string) => `process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Write a short plan.
      result:
        type: object
        required: [plan]
        properties:
          plan: { type: string }
    lint:
      needs: plan
      run: npm run lint
      environment: lint-env
      result:
        type: object
        required: [summary]
        properties:
          summary: { type: string }
    check:
      needs: lint
      run: npm test
      environment: lint-env
      env:
        LANG: en
      with:
${variables
  .split('\n')
  .map((line) => `        ${line}`)
  .join('\n')}
`

const environment = `sandbox: docker
env:
  PLAN: from the environment
  REGION: us
`

// Applies the process with these lines of `with` and creates a task.
const created = (variables: string, writer: Writer = 'person') =>
  Effect.gen(function* () {
    const files = withProcess(yield* fixtureFiles, process(variables))
    const { project } = yield* applyFiles({
      ...files,
      'environments/lint-env.yaml': environment,
    })
    const { id } = yield* createTask(newTask(project, { writer }))
    return { project, task: id }
  })

// Claims the plan, hands in the plan with submit_result and reports the
// end, as a runner does.
const planned = (plan: string) =>
  Effect.gen(function* () {
    const attempt = yield* claimed
    yield* submit(attempt, { plan })
    yield* report(attempt, { state: 'succeeded' })
  })

// Hands in the plan and the summary of the lint, so the check is queued.
const planAndLint = (plan = 'Add the route.', summary = 'no warnings') =>
  Effect.gen(function* () {
    yield* planned(plan)
    const linted = yield* claimed
    yield* report(linted, {
      state: 'succeeded',
      result: { ok: true, exit_code: 0, file: { summary } },
    })
  })

// The variables that a stage declares, without the six of nigel.
const declared = (spec: Claimed['spec']) =>
  spec.variables.filter(({ name }) => !name.startsWith('NIGEL_'))

// The thread of a task.
const threadOf = (task: string) =>
  Effect.gen(function* () {
    return yield* readThread(yield* Database, task)
  })

// The events of a thread of one type.
const eventsOfType = (task: string, type: string) =>
  Effect.map(threadOf(task), (events) =>
    events.filter((event) => event.type === type),
  )

// The payload of the run.spec of a run.
const specOf = (task: string, run: string) =>
  Effect.map(
    eventsOfType(task, 'run.spec'),
    (specs) =>
      (specs.find((spec) => spec.run === run)?.payload ?? {}) as {
        readonly variables?: unknown
        readonly values?: Readonly<Record<string, unknown>>
      },
  )

describe('a value of with', () => {
  it.effect(
    'can give an editor the brief while a hidden decision routes the work',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const files = yield* fixtureFiles
          const editorial = (selection: string, text: string) =>
            withProcess(
              files,
              `process:
  start: brief
  stages:
    brief:
      agent: planner
      prompt: Write a brief.
      result: { type: object, required: [text], properties: { text: { type: string } } }
    decision:
      needs: brief
      agent: planner
      prompt: Decide whether to edit.
      result: { type: object, required: [route], properties: { route: { type: string } } }
    edit:
      needs: decision
      when: task.results.decision.route == "edit"
      agent: planner
      prompt: Edit the brief.
      ${selection}
      with:
        TEXT: ${text}
        EXTRA: 'task.results.?appendix.?ok.orValue(false) ? "ready" : "missing"'
    appendix:
      run: prepare
      environment: docker-node
`,
            )
          const selection = 'reads: [brief, appendix]'
          const permitted = 'task.results.brief.text'
          const denied = validateDefinition(
            editorial(selection, 'task.results.decision.route'),
          )
          assert.deepInclude(
            denied.problems.map(({ code, path }) => ({ code, path })),
            {
              code: 'undeclared_read',
              path: '/process/stages/edit/with/TEXT',
            },
          )
          const checked = validateDefinition(editorial(selection, permitted))
          assert.deepStrictEqual(
            checked.problems
              .filter((p) => p.level === 'error')
              .map((p) => p.code),
            ['later_milestone'],
          )
          // The public reader refuses reads. Run the same checked expressions
          // without the declaration, which changes no part of execution.
          const { project } = yield* applyFiles(editorial('', permitted))
          const { id } = yield* createTask(newTask(project))
          const { sessions } = yield* runWithFakes((_, __, session) => [
            {
              type: 'call',
              name: 'submit_result',
              args: {
                result:
                  session.env.NIGEL_STAGE === 'brief'
                    ? { text: 'An autumn walk' }
                    : session.env.NIGEL_STAGE === 'decision'
                      ? { route: 'edit' }
                      : {},
              },
            },
          ])
          yield* untilTask(id, (t) => t.state === 'finished')
          assert.deepStrictEqual(
            sessions.map((s) => s.env.NIGEL_STAGE),
            ['brief', 'decision', 'edit'],
          )
          assert.strictEqual(sessions[2]?.env.TEXT, 'An autumn walk')
          assert.strictEqual(sessions[2]?.env.EXTRA, 'missing')
        }),
      ),
  )

  it.effect(
    'is worked out at the claim, after the env of the stage, with the lowest level of what it read',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task } = yield* created(
            [
              'PLAN: task.results.plan.plan',
              'SUMMARY: task.results.lint.summary',
              'BOTH: task.results.plan.plan + task.labels[0]',
              "ANY: task.results['pl' + 'an'].plan",
              'LABEL: task.labels[0]',
              'VISITS: string(task.visits.check)',
              'FIXED: "\'fixed\'"',
            ].join('\n'),
          )
          yield* planAndLint()
          const reply = yield* claimed
          assert.strictEqual(reply.stage, 'check')
          assert.deepStrictEqual(declared(reply.spec), [
            { name: 'ANY', value: 'Add the route.', trust: 'external' },
            { name: 'BOTH', value: 'Add the route.agent', trust: 'agent' },
            { name: 'FIXED', value: 'fixed', trust: 'person' },
            { name: 'LABEL', value: 'agent', trust: 'person' },
            { name: 'LANG', value: 'en', trust: 'person' },
            // The value of `with` takes the place of the environment's.
            { name: 'PLAN', value: 'Add the route.', trust: 'agent' },
            { name: 'REGION', value: 'us', trust: 'person' },
            { name: 'SUMMARY', value: 'no warnings', trust: 'external' },
            { name: 'VISITS', value: '1', trust: 'person' },
          ])
          const spec = yield* specOf(task, reply.run)
          assert.deepInclude(spec.variables, {
            name: 'SUMMARY',
            trust: 'external',
          })
          assert.strictEqual(spec.values?.PLAN, 'Add the route.')
        }),
      ),
  )

  it.effect.each([
    ['a person', 'person', 'person'],
    ['an agent', 'agent', 'agent'],
    ['someone unknown', 'unknown', 'external'],
  ] as const)(
    'that reads task.labels of a task by %s has the level of its writer',
    ([, writer, level]) =>
      withStore(() =>
        Effect.gen(function* () {
          yield* created('LABEL: task.labels[0]', writer)
          yield* planAndLint()
          const reply = yield* claimed
          assert.deepInclude(declared(reply.spec), {
            name: 'LABEL',
            value: 'agent',
            trust: level,
          })
        }),
      ),
  )

  it.effect(
    'above 16 KB is held in run.spec by a reference to its stored content',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task } = yield* created(
            'PLAN: task.results.plan.plan\nSUMMARY: task.results.lint.summary',
          )
          // A control character takes 6 bytes in the event and 1 in UTF-8,
          // so this value passes the limit only as the event holds it.
          const long = '\u0001'.repeat(defaults.spec.valueBytes / 6 + 1)
          const short = 'y'.repeat(defaults.spec.valueBytes)
          yield* planAndLint(long, short)
          const reply = yield* claimed
          assert.deepInclude(declared(reply.spec), {
            name: 'PLAN',
            value: long,
            trust: 'agent',
          })
          const spec = yield* specOf(task, reply.run)
          // A value of 16 KB stands in place.
          assert.strictEqual(spec.values?.SUMMARY, short)
          const held = spec.values?.PLAN as { digest: string; size: number }
          assert.strictEqual(held.size, long.length)
          // Stored with a salt, so the digest is of no use to check a guess.
          assert.notStrictEqual(
            held.digest,
            createHash('sha256').update(long).digest('hex'),
          )
          const db = yield* Database
          assert.strictEqual(yield* readContent(db, task, held.digest), long)
        }),
      ),
  )
})

describe('a variable named __proto__', () => {
  it.effect('keeps its value in run.spec', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* created('__proto__: "\'proto\'"')
        yield* planAndLint()
        const reply = yield* claimed
        const { values } = yield* specOf(task, reply.run)
        assert.strictEqual(
          Object.getOwnPropertyDescriptor(values ?? {}, '__proto__')?.value,
          'proto',
        )
      }),
    ),
  )
})

describe('a value of with that cannot be worked out', () => {
  // A second task of the project, created a second later, so its id sorts
  // after the first and the claim tries its run second.
  const later = (project: string) =>
    Effect.gen(function* () {
      yield* TestClock.adjust(Duration.seconds(1))
      return yield* createTask(newTask(project))
    })

  // Claims the check, which cannot be worked out, while a second task waits
  // with its first run.
  const stopped = (variables: string, plan?: string) =>
    Effect.gen(function* () {
      const { project, task } = yield* created(variables)
      yield* planAndLint(plan)
      const [checkRun] = yield* eventsOfType(task, 'run.queued').pipe(
        Effect.map((queued) => queued.slice(-1)),
      )
      const other = yield* later(project)
      const reply = yield* claim()
      return { task, other: other.id, run: checkRun?.run, reply }
    })

  const assertStopped = (
    found: {
      task: string
      other: string
      run: string | undefined
      reply: Claimed | undefined
    },
    variable: string,
    expression: string,
    fault: RegExp,
  ) =>
    Effect.gen(function* () {
      // The claim went on with the run of the next task.
      assert.strictEqual(found.reply?.task, found.other)
      const thread = yield* threadOf(found.task)
      const ofRun = thread.filter(({ run }) => run === found.run)
      assert.deepStrictEqual(
        ofRun.map(({ type }) => type),
        ['run.queued', 'run.ended'],
      )
      assert.deepInclude(ofRun[1]?.payload as object, {
        state: 'cancelled',
        reason: 'needs_decision',
      })
      const evaluated = thread.filter(
        ({ type }) => type === 'condition.evaluated',
      )
      assert.strictEqual(evaluated.length, 1)
      const payload = evaluated[0]?.payload as Record<string, unknown>
      assert.deepInclude(payload, {
        stage: 'check',
        key: 'with',
        variable,
        expression,
      })
      assert.notProperty(payload, 'value')
      assert.match(String(payload.fault), fault)
      assert.isArray(payload.reads)
      const last = thread.at(-1)
      assert.strictEqual(last?.type, 'task.needs_decision')
      assert.deepStrictEqual(last?.payload, {
        reason: 'expression_error',
        stage: 'check',
      })
    })

  it.effect('stops the claim for a value that is no text', () =>
    withStore(() =>
      Effect.gen(function* () {
        const found = yield* stopped("PLAN: task.results['pl' + 'an']")
        yield* assertStopped(
          found,
          'PLAN',
          "task.results['pl' + 'an']",
          /is a text/u,
        )
      }),
    ),
  )

  it.effect('stops the claim for a text above 32 KB', () =>
    withStore(() =>
      Effect.gen(function* () {
        const found = yield* stopped(
          'PLAN: task.results.plan.plan',
          'x'.repeat(defaults.expression.textBytes + 1),
        )
        yield* assertStopped(found, 'PLAN', 'task.results.plan.plan', /./u)
      }),
    ),
  )

  it.effect.each([
    ['PLAN: task.results.plan.plan', 'task.results.plan.plan'],
    [
      "PLAN: \"has(task.results.plan.plan) ? 'yes' : 'no'\"",
      "has(task.results.plan.plan) ? 'yes' : 'no'",
    ],
  ])(
    'stops the claim for a read of a removed result: %s',
    ([line, expression]) =>
      withStore(() =>
        Effect.gen(function* () {
          const { project, task } = yield* created(line ?? '')
          yield* planned('A secret.')
          const [ended] = yield* eventsOfType(task, 'run.ended')
          yield* removePayload(task, ended?.cursor ?? '', 'A secret.', alice)
          const linted = yield* claimed
          yield* report(linted, {
            state: 'succeeded',
            result: { ok: true, exit_code: 0, file: { summary: 'ok' } },
          })
          const [checkRun] = (yield* eventsOfType(task, 'run.queued')).slice(-1)
          const other = yield* later(project)
          const reply = yield* claim()
          yield* assertStopped(
            { task, other: other.id, run: checkRun?.run, reply },
            'PLAN',
            expression ?? '',
            /removed/u,
          )
        }),
      ),
  )
})
