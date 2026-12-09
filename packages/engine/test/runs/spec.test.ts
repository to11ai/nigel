import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import { moveTask } from '../../src/engine/move.ts'
import { Database } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import { eventTypes } from '../../src/store/event-types.ts'
import { isObject } from '../../src/store/structure.ts'
import { readThread } from '../../src/store/thread.ts'
import { newTask, queuedRun, withProcess } from '../helpers/engine.ts'
import { claimed, passing, report } from '../helpers/runner.ts'
import { applyFiles, fixtureFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

// An action with every key that its spec carries, in an environment with
// every key that its spec carries, and an agent stage after it. Both declare
// a variable of nigel, and the stage declares one that the environment
// declares too.
const process = `process:
  start: check
  stages:
    check:
      run: npm test
      environment: node-env
      timeout: 5m
      repeatable: true
      could_not_run: 75
      secrets: [NPM_TOKEN, CODECOV_TOKEN]
      env:
        REGION: eu
        LOG_LEVEL: debug
        NIGEL_STAGE: mine
      result:
        type: object
        required: [coverage]
        properties:
          coverage: { type: number }
    plan:
      needs: check
      agent: planner
      prompt: Write a short plan.
`

const environment = `sandbox: docker
image: node:24
secrets: [SETUP_TOKEN, GITHUB_TOKEN]
setup:
  - npm ci
  - npm run build
start:
  - git fetch origin
env:
  REGION: us
  CI: "true"
  NIGEL_TASK_ID: not-the-id
warm: 30m
`

// Applies the process and the environment `node-env`, and creates a task.
const created = Effect.gen(function* () {
  const files = withProcess(yield* fixtureFiles, process)
  const { project } = yield* applyFiles({
    ...files,
    'environments/node-env.yaml': environment,
  })
  const { id } = yield* createTask(newTask(project))
  return { project, task: id }
})

// The key of an entry of a stage, as the engine made it.
const keyOf = (task: string, stage: string, entry: number) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      'select key from entries where task = $1 and stage = $2 and number = $3',
      [task, stage, entry],
    )
    return String(row?.key)
  })

// The events of a thread of one type, with who wrote them.
const eventsOfType = (task: string, type: string) =>
  Effect.gen(function* () {
    const events = yield* readThread(yield* Database, task)
    return events.filter((event) => event.type === type)
  })

const person = 'person' as const

// The value of a variable in the payload of a run.spec event.
const recorded = (payload: unknown, name: string) =>
  (payload as { values: Readonly<Record<string, string>> }).values[name]

describe('the spec of a run', () => {
  it.effect(
    'gives an action its command, its environment and its variables',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project, task } = yield* created
          const run = yield* queuedRun(task)
          const key = yield* keyOf(task, 'check', 1)
          const reply = yield* claimed
          assert.deepStrictEqual(reply.spec, {
            kind: 'action',
            command: 'npm test',
            timeoutMs: 300_000,
            repeatable: true,
            couldNotRun: 75,
            result: {
              type: 'object',
              required: ['coverage'],
              properties: { coverage: { type: 'number' } },
            },
            secrets: ['CODECOV_TOKEN', 'NPM_TOKEN'],
            environment: {
              name: 'node-env',
              provider: 'docker',
              image: 'node:24',
              secrets: ['GITHUB_TOKEN', 'SETUP_TOKEN'],
              setup: ['npm ci', 'npm run build'],
              start: ['git fetch origin'],
              warmMs: 1_800_000,
            },
            // A value of the stage takes the place of the one of the
            // environment, and a variable of nigel the place of both.
            variables: [
              { name: 'CI', value: 'true', trust: person },
              { name: 'LOG_LEVEL', value: 'debug', trust: person },
              { name: 'NIGEL_ATTEMPT', value: '1', trust: person },
              { name: 'NIGEL_IDEMPOTENCY_KEY', value: key, trust: person },
              { name: 'NIGEL_PROJECT', value: project, trust: person },
              { name: 'NIGEL_RUN_ID', value: run, trust: person },
              { name: 'NIGEL_STAGE', value: 'check', trust: person },
              { name: 'NIGEL_TASK_ID', value: task, trust: person },
              { name: 'REGION', value: 'eu', trust: person },
            ],
          })
          // The ids are unique ids, never a name or a short number.
          assert.match(project, /^prj_/u)
          assert.match(task, /^tsk_/u)
          assert.match(run, /^run_/u)
          assert.match(key, /^[0-9a-f]{64}$/u)
        }),
      ),
  )

  it.effect(
    'gives an agent run its environment and the six variables of nigel',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project, task } = yield* created
          const check = yield* claimed
          yield* report(check, {
            state: 'succeeded',
            result: { ok: true, exit_code: 0, file: { coverage: 90 } },
          })
          const run = yield* queuedRun(task)
          const key = yield* keyOf(task, 'plan', 1)
          const reply = yield* claimed
          assert.strictEqual(reply.run, run)
          assert.deepStrictEqual(reply.spec, {
            kind: 'agent',
            environment: {
              name: 'docker-node',
              provider: 'docker',
              image: 'node:24',
              secrets: ['GITHUB_TOKEN'],
              setup: [
                'git clone "https://x-access-token:$GITHUB_TOKEN@github.com/acme/api.git" .',
                'npm ci',
              ],
              start: [
                'git fetch origin',
                'git checkout "task/$NIGEL_TASK_ID" 2>/dev/null || git checkout -b "task/$NIGEL_TASK_ID"',
              ],
            },
            variables: [
              { name: 'NIGEL_ATTEMPT', value: '1', trust: person },
              { name: 'NIGEL_IDEMPOTENCY_KEY', value: key, trust: person },
              { name: 'NIGEL_PROJECT', value: project, trust: person },
              { name: 'NIGEL_RUN_ID', value: run, trust: person },
              { name: 'NIGEL_STAGE', value: 'plan', trust: person },
              { name: 'NIGEL_TASK_ID', value: task, trust: person },
            ],
          })
        }),
      ),
  )
})

describe('a definition that passes its check', () => {
  it.effect(
    'gets its run claimed when its stage gives almost as much as one event holds, its long values by reference',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          // Double quotes in a single-quoted YAML scalar: each is 1 byte in
          // the file and 2 bytes in an event.
          const quotes = (kilobytes: number) =>
            `'${'"'.repeat(kilobytes * 512)}'`
          const files = withProcess(
            yield* fixtureFiles,
            `process:
  start: check
  stages:
    check:
      run: npm test
      environment: big-env
      env:
        B: ${quotes(1046)}
`,
          )
          const { project } = yield* applyFiles({
            ...files,
            'environments/big-env.yaml': `sandbox: docker\nenv:\n  A: ${quotes(1000)}\n`,
          })
          const { id } = yield* createTask(newTask(project))
          const reply = yield* claimed
          assert.strictEqual(reply.task, id)
          // Each value is longer than 16 KB, so run.spec holds it by a
          // reference to its stored content.
          const [spec] = yield* eventsOfType(id, 'run.spec')
          const values = (spec?.payload ?? {}) as {
            readonly values?: Readonly<Record<string, unknown>>
          }
          assert.deepStrictEqual(
            [values.values?.A, values.values?.B].map((held) =>
              isObject(held) ? held.size : held,
            ),
            [1000 * 512, 1046 * 512],
          )
          assert.isAtMost(
            Buffer.byteLength(JSON.stringify(spec?.payload), 'utf8'),
            defaults.thread.payload,
          )
        }),
      ),
  )
})

describe('run.spec', () => {
  it.effect(
    'follows run.started, names the attempt and records the spec without a value of a secret',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project, task } = yield* created
          const run = yield* queuedRun(task)
          const key = yield* keyOf(task, 'check', 1)
          yield* claimed
          const events = yield* readThread(yield* Database, task)
          const started = events.findIndex(({ type }) => type === 'run.started')
          const spec = events[started + 1]
          assert.deepInclude(spec, {
            type: 'run.spec',
            run,
            attempt: 1,
            trust: 'external',
          })
          assert.deepStrictEqual(spec?.payload, {
            kind: 'action',
            command: 'npm test',
            timeout_ms: 300_000,
            repeatable: true,
            could_not_run: 75,
            secrets: ['CODECOV_TOKEN', 'NPM_TOKEN'],
            environment: {
              name: 'node-env',
              provider: 'docker',
              image: 'node:24',
              secrets: ['GITHUB_TOKEN', 'SETUP_TOKEN'],
              setup: ['npm ci', 'npm run build'],
              start: ['git fetch origin'],
              warm_ms: 1_800_000,
            },
            variables: [
              { name: 'CI', trust: person },
              { name: 'LOG_LEVEL', trust: person },
              { name: 'NIGEL_ATTEMPT', trust: person },
              { name: 'NIGEL_IDEMPOTENCY_KEY', trust: person },
              { name: 'NIGEL_PROJECT', trust: person },
              { name: 'NIGEL_RUN_ID', trust: person },
              { name: 'NIGEL_STAGE', trust: person },
              { name: 'NIGEL_TASK_ID', trust: person },
              { name: 'REGION', trust: person },
            ],
            values: {
              CI: 'true',
              LOG_LEVEL: 'debug',
              NIGEL_ATTEMPT: '1',
              NIGEL_IDEMPOTENCY_KEY: key,
              NIGEL_PROJECT: project,
              NIGEL_RUN_ID: run,
              NIGEL_STAGE: 'check',
              NIGEL_TASK_ID: task,
              REGION: 'eu',
            },
          })
        }),
      ),
  )

  it.effect(
    'is recorded for every attempt, and every attempt of an entry has its key',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task } = yield* created
          const first = yield* claimed
          // The lease of the first attempt runs out. The action is
          // repeatable, so its run is queued again.
          yield* passing('2 minutes')
          const second = yield* claimed
          assert.strictEqual(second.run, first.run)
          assert.strictEqual(second.attempt, 2)
          const key = yield* keyOf(task, 'check', 1)
          const givenOf = (spec: typeof second.spec, name: string) =>
            spec.variables.find((variable) => variable.name === name)?.value
          assert.strictEqual(givenOf(first.spec, 'NIGEL_IDEMPOTENCY_KEY'), key)
          assert.strictEqual(givenOf(second.spec, 'NIGEL_IDEMPOTENCY_KEY'), key)
          assert.strictEqual(givenOf(second.spec, 'NIGEL_ATTEMPT'), '2')
          const specs = yield* eventsOfType(task, 'run.spec')
          assert.deepStrictEqual(
            specs.map(({ run, attempt, payload }) => ({
              run,
              attempt,
              attemptValue: recorded(payload, 'NIGEL_ATTEMPT'),
            })),
            [
              { run: first.run, attempt: 1, attemptValue: '1' },
              { run: first.run, attempt: 2, attemptValue: '2' },
            ],
          )
        }),
      ),
  )

  it.effect('gets a new key with a move to the same stage', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* created
        const first = yield* claimed
        yield* report(first, {
          state: 'succeeded',
          result: { ok: true, exit_code: 0, file: { coverage: 90 } },
        })
        yield* moveTask({
          task,
          stage: 'check',
          writer: 'person',
          actor: alice,
        })
        const second = yield* claimed
        assert.notStrictEqual(second.run, first.run)
        const keys = (yield* eventsOfType(task, 'run.spec')).map(
          ({ payload }) => recorded(payload, 'NIGEL_IDEMPOTENCY_KEY'),
        )
        assert.deepStrictEqual(keys, [
          yield* keyOf(task, 'check', 1),
          yield* keyOf(task, 'check', 2),
        ])
        assert.notStrictEqual(keys[0], keys[1])
      }),
    ),
  )

  it('names the values of the variables as content and the names as structure', () => {
    const { payload: _, ...entry } = eventTypes['run.spec']
    assert.deepStrictEqual(entry, {
      class: 'process',
      v: 1,
      content: ['values'],
      endsAttempt: false,
    })
  })
})
