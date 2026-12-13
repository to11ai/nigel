import { createHash } from 'node:crypto'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { validateDefinition } from '../../src/definition/validate.ts'
import { createTask } from '../../src/engine/create.ts'
import { engine } from '../../src/engine/enter.ts'
import { moveTask } from '../../src/engine/move.ts'
import { fakeHarnessAdapter } from '../../src/harness/fake.ts'
import { HarnessAdapters } from '../../src/runner/plugins.ts'
import { type Claim, claimRun } from '../../src/runs/claim.ts'
import { giveBack } from '../../src/runs/give-back.ts'
import { fakeSandboxProvider } from '../../src/sandbox/fake.ts'
import { readContent } from '../../src/store/content.ts'
import { Database } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import { eventTypes } from '../../src/store/event-types.ts'
import { isObject } from '../../src/store/structure.ts'
import { readThread } from '../../src/store/thread.ts'
import { withTask } from '../../src/store/with-task.ts'
import {
  applyProcess,
  chain,
  newTask,
  queuedRun,
  withProcess,
} from '../helpers/engine.ts'
import { claim, claimed, passing, report } from '../helpers/runner.ts'
import { applyFiles, fixtureFiles, named } from '../helpers/snapshots.ts'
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
      skills: [tdd, review]
      result:
        type: object
        required: [plan]
        properties:
          plan: { type: string }
`

// The agent of the stage `plan`: it names one skill that the stage names
// too, and a secret besides its credential.
const planner = `---
harness: { type: claude-code, model: claude-sonnet-5-5, auth: ANTHROPIC_API_KEY }
environment: docker-node
budget: { duration: 45m, tokens: 2000000 }
permissions:
  - { kind: execute, match: "git push --force*", decision: deny }
  - { kind: "*", match: "*", decision: ask }
skills: [conventions, tdd]
secrets: [SENTRY_TOKEN, LINEAR_TOKEN]
---
You plan changes for the acme/api repository.
`

// The skills by their files, as the definition holds them.
const skills = {
  conventions: { 'SKILL.md': '# Conventions\n\nUse tabs.\n' },
  tdd: {
    'SKILL.md': '# TDD\n\nWrite the failing test first.\n',
    'scripts/red.sh': '#!/bin/sh\nnpm test\n',
  },
  review: { 'SKILL.md': '# Review\n\nRead the diff.\n' },
}

const skillFiles = Object.fromEntries(
  Object.entries(skills).flatMap(([name, files]) =>
    Object.entries(files).map(([path, text]) => [
      `skills/${name}/${path}`,
      text,
    ]),
  ),
)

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
    'agents/planner.md': planner,
    ...skillFiles,
  })
  const { id } = yield* createTask(newTask(project))
  return { project, task: id }
})

// Ends the action of `created` with a result, which queues the agent run.
const checked = Effect.gen(function* () {
  const check = yield* claimed
  yield* report(check, {
    state: 'succeeded',
    result: { ok: true, exit_code: 0, file: { coverage: 90 } },
  })
})

// The SHA-256 of the text of a file, as 64 hex characters, worked out
// apart from the engine.
const digestOf = (text: string) =>
  createHash('sha256').update(text, 'utf8').digest('hex')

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

// The most versions of a harness that a claim can name for one type, each as
// long as a claim allows and as large as it can be in the event: a control
// character takes 1 byte in UTF-8 and 6 in the event.
const largest = Array.from({ length: defaults.harness.versions }, () =>
  '\u0001'.repeat(defaults.harness.versionBytes),
)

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
            catalogue: [],
            files: [],
            command: 'npm test',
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
            // The timeout of the stage is less than what the task has left.
            timeLimitMs: 300_000,
            timeLimitOf: 'run',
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
    'gives an agent run its agent, its harness, its instructions, its skills, its environment and its variables',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project, task } = yield* created
          yield* checked
          const run = yield* queuedRun(task)
          const key = yield* keyOf(task, 'plan', 1)
          const reply = yield* claimed
          assert.strictEqual(reply.run, run)
          // The tests of the prompt read what it holds.
          const prompt = reply.spec.kind === 'agent' ? reply.spec.prompt : ''
          assert.include(prompt, '\n# Stage: plan\n\nWrite a short plan.\n')
          assert.deepStrictEqual(reply.spec, {
            kind: 'agent',
            catalogue: [],
            files: [],
            agent: 'planner',
            delegation: false,
            prompt,
            instructions: 'You plan changes for the acme/api repository.\n',
            harness: {
              type: 'claude-code',
              model: 'claude-sonnet-5-5',
              auth: 'ANTHROPIC_API_KEY',
              versions: ['1.0.0'],
            },
            result: {
              type: 'object',
              required: ['plan'],
              properties: { plan: { type: 'string' } },
            },
            permissions: [
              { kind: 'execute', match: 'git push --force*', decision: 'deny' },
              { kind: '*', match: '*', decision: 'ask' },
            ],
            // The skills of the agent, then those of the stage, each once.
            skills: [
              { name: 'conventions', files: skills.conventions },
              { name: 'tdd', files: skills.tdd },
              { name: 'review', files: skills.review },
            ],
            secrets: ['LINEAR_TOKEN', 'SENTRY_TOKEN'],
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
            // The budget of the planner is less than what the task has left.
            timeLimitMs: 2_700_000,
            timeLimitOf: 'run',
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

describe('a file already in the thread', () => {
  it.effect.each([
    {
      kind: 'action',
      stage: 'run: check\n      environment: docker-node',
      path: '../report.pdf',
    },
    {
      kind: 'agent',
      stage: 'agent: planner\n      prompt: Plan.',
      path: 'out/report\n.pdf',
    },
  ])(
    'prevents an unsafe path from reaching an $kind claim',
    ({ stage, path }) =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(
            `process:\n  start: check\n  stages:\n    check:\n      ${stage}\n`,
          )
          const { id } = yield* createTask(newTask(project))
          yield* withTask(id, ({ append }) =>
            append({
              type: 'artifact.added',
              actor: engine,
              payload: {
                path,
                digest: 'a'.repeat(64),
                size: 1,
                stage: 'check',
              },
            }),
          )
          assert.isUndefined(yield* claim())
          assert.deepStrictEqual(yield* eventsOfType(id, 'run.spec'), [])
        }),
      ),
  )
})

describe('a definition that passes its check', () => {
  it.effect.each(['action', 'agent'] as const)(
    'of an %s stage leaves room for 200 files and the prompt within 17 bytes of one event',
    (kind) =>
      withStore(() =>
        Effect.gen(function* () {
          const fixture = yield* fixtureFiles
          const limit = defaults.thread.payload
          // Each double quote in a single-quoted YAML scalar is 2 bytes in
          // an event, and each x is 1 byte.
          const filled = (bytes: number) =>
            `'${'"'.repeat(Math.floor(bytes / 2))}${'x'.repeat(bytes % 2)}'`
          // Values of 16,000 bytes, which run.spec holds in place, under names
          // of one length.
          const chunks = (prefix: string, count: number, indent: string) =>
            Array.from(
              { length: count },
              (_, index) =>
                `${indent}${prefix}${String(index).padStart(3, '0')}: ${filled(16_000)}\n`,
            ).join('')
          const stage =
            kind === 'action'
              ? 'run: npm test\n      environment: big-env'
              : 'agent: planner\n      prompt: Write a short plan.'
          const filesWith = (name: string, count: number, bytes: number) => ({
            ...named(
              withProcess(
                fixture,
                `process:\n  start: check\n  stages:\n    check:\n      ${stage}\n      env:\n        B: ${filled(bytes)}\n${chunks('S', count, '        ')}`,
              ),
              name,
            ),
            'agents/planner.md': (fixture['agents/planner.md'] ?? '').replace(
              'environment: docker-node',
              'environment: big-env',
            ),
            'environments/big-env.yaml': `sandbox: docker\nenv:\n${chunks('E', 64, '  ')}`,
          })
          // The bytes of the run.spec of the next claim of a task of the
          // files, by a runner that names the largest versions that a claim
          // can name, as the check counts them.
          const recorded = (name: string, count: number, bytes: number) =>
            Effect.gen(function* () {
              const { project } = yield* applyFiles(
                filesWith(name, count, bytes),
              )
              const { id } = yield* createTask(newTask(project))
              const reply = yield* claim({
                harnesses: { 'claude-code': largest },
              })
              assert.strictEqual(reply?.task, id)
              const [spec] = yield* eventsOfType(id, 'run.spec')
              return {
                project,
                size: Buffer.byteLength(JSON.stringify(spec?.payload), 'utf8'),
              }
            })
          // Fills the event up to 17 bytes below its limit with as many
          // values of the stage as fit, and the rest in B. Why 17: the check
          // counts the number of an attempt with 10 digits, 9 more than the
          // first attempt has, and the time limit as one of the task, whose
          // name is 1 byte longer than the one of the run.
          // The check counts the prompt of an agent run with the events of
          // the earlier results of each stage, 21 cursors of up to 21
          // characters with their quotes and a comma, the events of 100 open
          // tool calls, 50 follow-ups and 50 memories, and the cursor
          // of task.created at 21 characters. The first claim of this
          // process of one stage lists task.created alone, under a cursor
          // of 11.
          const prompt =
            kind === 'agent' ? 21 - 11 + (1 * 21 + 100 + 50 + 50) * (21 + 3) : 0
          const none = (yield* recorded('none', 0, 2)).size
          const each = (yield* recorded('one', 1, 2)).size - none
          // The list reference takes 102 bytes including its comma. An
          // action also needs the events key and brackets, but no comma
          // before its first cursor.
          const files = 102 + 200 * 24 + (kind === 'action' ? 11 : 0)
          const gap = limit - 17 - prompt - files - none
          const count = Math.floor(gap / each)
          const full = yield* recorded('full', count, 2 + gap - count * each)
          assert.strictEqual(full.size, limit - 17 - prompt - files)
          // Claim the same definition with all paths taken, each at its limit.
          const { id } = yield* createTask(newTask(full.project))
          const expected = Array.from({ length: 200 }, (_, index) => ({
            path: String(index).padStart(500, 'x'),
            digest: index.toString(16).padStart(64, '0'),
            size: index,
          }))
          yield* withTask(id, ({ append }) =>
            Effect.forEach(
              expected,
              (file) =>
                append({
                  type: 'artifact.added',
                  actor: engine,
                  trust: kind === 'agent' ? 'agent' : 'external',
                  payload: { ...file, stage: 'check' },
                }),
              { discard: true },
            ),
          )
          const reply = yield* claim({ harnesses: { 'claude-code': largest } })
          assert.strictEqual(reply?.task, id)
          assert.deepStrictEqual(reply?.spec.files, expected)
          const [spec] = yield* eventsOfType(id, 'run.spec')
          const payload = spec?.payload as {
            files: { digest: string }
            events: string[]
          }
          assert.isAtMost(
            Buffer.byteLength(JSON.stringify(payload), 'utf8'),
            limit,
          )
          const stored = yield* readContent(
            yield* Database,
            id,
            payload.files.digest,
          )
          const attached = yield* eventsOfType(id, 'artifact.added')
          assert.deepStrictEqual(JSON.parse(stored), {
            files: expected,
            catalogue: expected.map(({ path, size }, index) => ({
              path,
              size,
              cursor: attached[index]?.cursor,
              stage: 'check',
              trust: kind === 'agent' ? 'agent' : 'external',
              available: true,
            })),
          })
          assert.deepStrictEqual(
            payload.events.slice(kind === 'agent' ? 1 : 0),
            attached.map((e) => e.cursor),
          )
          // 64 bytes more, and the check refuses the stage: it stops close
          // to where the claim still fits. The rest is the number of the
          // attempt, the name of the time limit and the size of the prompt,
          // which the check counts at their widest.
          const over = validateDefinition(
            filesWith('over', count, 2 + 64 + gap - count * each),
          )
          assert.deepStrictEqual(
            over.problems
              .filter(({ code }) => code === 'limit')
              .map(({ file, path }) => `${file} ${path}`),
            ['project.yaml /process/stages/check'],
          )
        }),
      ),
  )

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
        B: ${quotes(1041)}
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
            [1000 * 512, 1041 * 512],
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
    'qualifies the same agent across projects and snapshot versions in one queue',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const files = withProcess(yield* fixtureFiles, chain)
          const queue = Effect.fnUntraced(function* (
            name: string,
            marker: string,
          ) {
            const { project, version } = yield* applyFiles({
              ...named(files, name),
              'agents/planner.md': `---\nharness: { type: fake }\nenvironment: docker-node\ncapabilities: { shell: false }\n---\nPlan ${marker}.`,
            })
            const { id } = yield* createTask(newTask(project))
            const proof = {
              project,
              version,
              agent: 'planner',
              runner: 'one',
              versions: ['1'],
              qualification: marker.repeat(32),
              harness: 'fake',
              environment: 'docker-node',
              provider: 'docker',
              placement: 'inside',
              prevented: [],
              services: [],
              baseline: { files: 'none', shell: false, web: 'none' },
              demonstrated: [],
            } as const
            return { id, proof }
          })
          const tasks = [
            yield* queue('alpha', 'a'),
            yield* queue('alpha', 'b'),
            yield* queue('beta', 'c'),
          ]
          const workingTools = tasks.map(({ proof }) => proof)
          const runner = {
            runner: 'one',
            providers: ['docker'],
            harnesses: { fake: ['1'] },
          }
          assert.isUndefined(
            yield* claimRun(runner, {
              workingTools: [...workingTools, ...workingTools],
            }),
          )
          for (const _task of tasks)
            assert.isDefined(yield* claimRun(runner, { workingTools }))
          for (const { id, proof } of tasks) {
            const [spec] = yield* eventsOfType(id, 'run.spec')
            assert.deepNestedInclude(spec?.payload, {
              'policy.qualification': proof.qualification,
            })
          }
        }),
      ),
  )

  it.effect(
    'requires fresh proof for every restriction even after a qualified apply',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const sandbox = yield* fakeSandboxProvider({ name: 'docker' })
          const evidence = {
            harness: 'fake',
            environment: 'docker-node',
            provider: sandbox.name,
            placement: 'inside',
            prevented: ['file write', 'web search', 'web fetch', 'shell'],
            services: [],
            baseline: { files: 'none', shell: false, web: 'none' },
            demonstrated: [['file read', 'file search', 'file listing']],
          } as const
          const files = withProcess(
            yield* fixtureFiles,
            `process:\n  start: plan\n  stages:\n    plan:\n      agent: planner\n      prompt: Plan.\n`,
          )
          const { project, version } = yield* applyFiles(
            {
              'project.yaml': files['project.yaml'] ?? '',
              'environments/docker-node.yaml':
                'sandbox: docker\nimage: node:24\n',
              'agents/planner.md': `---\nharness: { type: fake }\nenvironment: docker-node\ncapabilities: { files: read, enforcement: required }\n---\nPlan.`,
            },
            { workingTools: new Map([['planner', evidence]]) },
          )
          const { id } = yield* createTask(newTask(project))
          const proof = {
            ...evidence,
            agent: 'planner',
            project,
            version,
            runner: 'one',
            versions: ['1'],
            qualification: 'c'.repeat(32),
          }
          const runner = {
            runner: 'one',
            providers: [sandbox.name],
            harnesses: { fake: ['1'] },
          }
          for (const stale of [
            { versions: ['2'] },
            { runner: 'other' },
            { version: version + 1 },
            { prevented: [] },
            { demonstrated: [] },
          ]) {
            assert.isUndefined(
              yield* claimRun(runner, {
                workingTools: [{ ...proof, ...stale }],
              }),
            )
          }
          const first = yield* claimRun(runner, {
            workingTools: [proof],
          })
          assert.strictEqual(first?.attempt, 1)
          const [spec] = yield* eventsOfType(id, 'run.spec')
          assert.deepNestedInclude(spec?.payload, {
            'policy.enforced': [
              'file write',
              'shell',
              'web search',
              'web fetch',
            ],
          })
          const fits = Schema.is(eventTypes['run.spec'].payload)
          const saved = spec?.payload
          if (!fits(saved) || saved.kind !== 'agent')
            assert.fail('expected an agent spec')
          const { policy, delegation: _, ...legacy } = saved
          assert.isTrue(fits(legacy))
          assert.isFalse(
            fits({
              ...saved,
              policy: { ...policy, operations: Array(8).fill('shell') },
            }),
          )
          assert.isFalse(
            fits({
              ...saved,
              policy: { ...policy, qualification: 'secret text' },
            }),
          )
        }),
      ),
  )

  for (const [policy, request, operations, service] of [
    ['', 'baseline', ['shell'], 'web fetch'],
    ['capabilities: {}', {}, [], 'shell'],
    [
      'capabilities: { files: read }',
      { files: 'read' },
      ['file read', 'file listing', 'file search'],
      'web fetch',
    ],
  ] as const) {
    it.effect(
      `keeps both qualified attempts for ${policy || 'the baseline'}`,
      () =>
        withStore(() =>
          Effect.gen(function* () {
            const fake = yield* fakeHarnessAdapter({
              versions: ['1.0'],
              script: () => [],
            })
            const { harnesses } = yield* HarnessAdapters.fromList([fake])
            const { project, version } = yield* applyFiles({
              ...withProcess(yield* fixtureFiles, chain),
              'agents/planner.md': `---\nharness: { type: fake, auth: PRIVATE_KEY }\nenvironment: docker-node\n${policy}\n---\nPrivate instructions.`,
            })
            const { id } = yield* createTask(newTask(project))
            const take = (
              runner: string,
              placement: 'inside' | 'split',
              qualification: string,
            ) => {
              const proof = {
                project,
                version,
                agent: 'planner',
                runner,
                placement,
                qualification,
                versions: ['1.0'],
                harness: 'fake',
                environment: 'docker-node',
                provider: 'docker',
                baseline: { files: 'none', shell: true, web: 'none' },
                demonstrated: [
                  ['shell'],
                  ['file read', 'file listing', 'file search'],
                ],
                prevented: ['file write', 'web fetch'],
                services:
                  placement === 'inside'
                    ? []
                    : [
                        {
                          name: 'private tool content',
                          operations: [service] as const,
                        },
                      ],
              } as const
              return claimRun(
                { runner, providers: ['docker'], harnesses },
                { workingTools: [proof] },
              )
            }
            const one = 'a'.repeat(32)
            const two = 'b'.repeat(32)
            assert.isUndefined(yield* take('one', 'inside', `${one}a`))
            const first = yield* take('one', 'inside', one)
            assert.isDefined(first)
            yield* giveBack({
              run: first.run,
              attempt: first.attempt,
              activeMs: 0,
            })
            const second = yield* take('two', 'split', two)
            assert.strictEqual(second?.run, first.run)
            const specs = yield* eventsOfType(id, 'run.spec')
            const defaults =
              request === 'baseline'
                ? {
                    files: 'none',
                    shell: true,
                    web: 'none',
                    delegation: 'auto',
                    enforcement: 'report',
                  }
                : {
                    files: 'none',
                    shell: false,
                    web: 'none',
                    delegation: 'off',
                    enforcement: 'report',
                    ...request,
                  }
            const common = { request, defaults, operations }
            assert.deepInclude(specs[0]?.payload, {
              delegation: false,
              policy: {
                ...common,
                qualification: one,
                placement: 'inside',
                enforced: ['file write', 'web fetch'],
                serviceRoutes: [],
              },
            })
            assert.deepInclude(specs[1]?.payload, {
              delegation: false,
              policy: {
                ...common,
                qualification: two,
                placement: 'split',
                enforced: service === 'shell' ? [] : ['file write'],
                serviceRoutes:
                  service === 'shell'
                    ? [
                        'file read',
                        'file listing',
                        'file search',
                        'file write',
                        'shell',
                        'web search',
                        'web fetch',
                      ]
                    : ['web fetch'],
              },
            })
          }),
        ),
    )
  }

  it.effect(
    'leaves working tool requests queued instead of claiming the baseline',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const files = withProcess(
            yield* fixtureFiles,
            chain.replace(
              'agent: planner',
              'agent: planner\n      files: [missing]',
            ),
          )
          for (const choice of [
            'files: read',
            'shell: false',
            'web: none, delegation: auto',
          ]) {
            const { project } = yield* applyFiles({
              ...files,
              'agents/planner.md': `---\nharness: { type: claude-code }\nenvironment: docker-node\ncapabilities: { ${choice} }\n---\nPlan.`,
            })
            const { id } = yield* createTask(newTask(project))
            const before = yield* readThread(yield* Database, id)
            assert.isUndefined(yield* claim({ subAgents: ['claude-code'] }))
            assert.deepStrictEqual(
              yield* readThread(yield* Database, id),
              before,
            )
          }
        }),
      ),
  )

  for (const [policy, enabled] of [
    ['', true],
    ['capabilities: {}', false],
    ['capabilities: { delegation: off }', false],
    ['capabilities: { delegation: auto }', true],
    ['capabilities: { delegation: required }', true],
  ] as const) {
    it.effect(`resolves ${policy || 'an omitted policy'} at each claim`, () =>
      withStore(() =>
        Effect.gen(function* () {
          const runnerFor = Effect.fnUntraced(function* (subAgents: boolean) {
            const fake = yield* fakeHarnessAdapter({
              subAgents,
              script: () => [],
            })
            const adapters = yield* HarnessAdapters.fromList([fake])
            return {
              runner: subAgents ? 'one' : 'two',
              harnesses: adapters.harnesses,
              subAgents: adapters.subAgents,
            }
          })
          const capable = yield* runnerFor(true)
          const basic = yield* runnerFor(false)
          const files = withProcess(yield* fixtureFiles, chain)
          const { project } = yield* applyFiles(
            {
              ...files,
              'agents/planner.md': `---\nharness: { type: fake }\nenvironment: docker-node\n${policy}\n---\nPlan.`,
            },
            { subAgents: capable.subAgents },
          )
          const { id } = yield* createTask(newTask(project))
          const first = yield* claim(capable)
          assert.isDefined(first)
          assert.deepInclude(first.spec, { delegation: enabled })
          yield* giveBack({
            run: first.run,
            attempt: first.attempt,
            activeMs: 0,
          })
          const second = yield* claim(basic)
          if (policy.includes('required')) {
            assert.isUndefined(second)
            assert.deepInclude((yield* claim(capable))?.spec, {
              delegation: true,
            })
          } else assert.deepInclude(second?.spec, { delegation: false })
          const specs = yield* eventsOfType(id, 'run.spec')
          assert.lengthOf(specs, 2)
          assert.deepInclude(specs[0]?.payload, { delegation: enabled })
          assert.deepInclude(specs[1]?.payload, {
            delegation: policy.includes('required'),
          })
        }),
      ),
    )
  }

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
            time_limit_ms: 300_000,
            time_limit_of: 'run',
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
    'holds the agent, its harness, and its instructions and skills by digests that fit the snapshot',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task } = yield* created
          yield* checked
          const run = yield* queuedRun(task)
          yield* claimed
          const [spec] = (yield* eventsOfType(task, 'run.spec')).filter(
            (event) => event.run === run,
          )
          const db = yield* Database
          const [row] = yield* db.query(
            `select d.files from definitions d join tasks t
                on t.project = d.project and t.definition_version = d.version
              where t.id = $1`,
            [task],
          )
          const files = row?.files as Readonly<Record<string, string>>
          const fileDigest = (path: string) => digestOf(files[path] ?? '')
          const {
            environment: _,
            variables,
            values,
            prompt: __,
            events: ___,
            ...given
          } = (spec?.payload ?? {}) as Record<string, unknown>
          assert.deepStrictEqual(given, {
            kind: 'agent',
            agent: 'planner',
            delegation: false,
            harness: {
              type: 'claude-code',
              model: 'claude-sonnet-5-5',
              auth: 'ANTHROPIC_API_KEY',
              versions: ['1.0.0'],
            },
            instructions: digestOf(
              'You plan changes for the acme/api repository.\n',
            ),
            skills: [
              {
                name: 'conventions',
                files: {
                  'SKILL.md': fileDigest('skills/conventions/SKILL.md'),
                },
              },
              {
                name: 'tdd',
                files: {
                  'SKILL.md': fileDigest('skills/tdd/SKILL.md'),
                  'scripts/red.sh': fileDigest('skills/tdd/scripts/red.sh'),
                },
              },
              {
                name: 'review',
                files: { 'SKILL.md': fileDigest('skills/review/SKILL.md') },
              },
            ],
            secrets: ['LINEAR_TOKEN', 'SENTRY_TOKEN'],
            time_limit_ms: 2_700_000,
            time_limit_of: 'run',
          })
          // The digests are those of the texts that were applied.
          assert.strictEqual(
            fileDigest('skills/tdd/scripts/red.sh'),
            digestOf(skills.tdd['scripts/red.sh']),
          )
          assert.isArray(variables)
          assert.isObject(values)
          // No copy of the instructions or of a skill is stored for the task.
          const texts = [
            'You plan changes for the acme/api repository.\n',
            ...Object.values(skills).flatMap((files) => Object.values(files)),
          ]
          const stored = yield* db.query(
            'select digest from contents where task = $1 and text = any($2)',
            [task, texts],
          )
          assert.deepStrictEqual(stored, [])
        }),
      ),
  )

  it.effect('holds no versions of a harness when the runner names none', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* created
        yield* checked
        const reply = yield* claim({ harnesses: {} })
        assert.strictEqual(reply?.kind, 'agent')
        const harness = {
          type: 'claude-code',
          model: 'claude-sonnet-5-5',
          auth: 'ANTHROPIC_API_KEY',
        }
        assert.deepInclude(reply?.spec, { harness })
        const specs = yield* eventsOfType(task, 'run.spec')
        assert.deepInclude(specs.at(-1)?.payload, { harness })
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
      references: ['files'],
      endsAttempt: false,
    })
  })
})

describe('the versions of a harness that a claim names', () => {
  const { versionBytes } = defaults.harness

  it.effect('are refused above their limits, and nothing is claimed', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* created
        const before = (yield* readThread(yield* Database, task)).length
        const refused: ReadonlyArray<Claim['harnesses']> = [
          // One version too many for the type of an agent.
          { 'claude-code': [...largest, '1.0.0'] },
          // One version too many for a type that no agent names.
          { 'claude-code': ['1.0.0'], codex: [...largest, '1.0.0'] },
          // 100 characters, and 101 bytes in UTF-8.
          { 'claude-code': [`${'x'.repeat(versionBytes - 1)}é`] },
        ]
        for (const harnesses of refused) {
          assert.deepInclude(yield* Effect.flip(claim({ harnesses })), {
            _tag: 'RunnerInputError',
            input: 'harnesses',
          })
        }
        assert.strictEqual(
          (yield* readThread(yield* Database, task)).length,
          before,
        )
        const reply = yield* claimed
        assert.strictEqual(reply.attempt, 1)
      }),
    ),
  )

  it.effect(
    'and the id of the runner are refused with half of a character pair, and nothing is claimed',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task } = yield* created
          const before = (yield* readThread(yield* Database, task)).length
          const half = '1.0.\uD800'
          assert.deepInclude(
            yield* Effect.flip(claim({ harnesses: { 'claude-code': [half] } })),
            { _tag: 'RunnerInputError', input: 'harnesses' },
          )
          assert.deepInclude(yield* Effect.flip(claim({ runner: half })), {
            _tag: 'RunnerInputError',
            input: 'runner',
          })
          assert.strictEqual(
            (yield* readThread(yield* Database, task)).length,
            before,
          )
          const reply = yield* claimed
          assert.strictEqual(reply.attempt, 1)
        }),
      ),
  )

  it.effect('are given and recorded at their limits', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* created
        yield* checked
        // 99 characters, and 100 bytes in UTF-8.
        const wide = [`${'x'.repeat(versionBytes - 2)}é`]
        const reply = yield* claim({
          harnesses: { 'claude-code': largest, codex: wide },
        })
        assert.strictEqual(reply?.kind, 'agent')
        assert.deepInclude(reply?.spec, {
          harness: {
            type: 'claude-code',
            model: 'claude-sonnet-5-5',
            auth: 'ANTHROPIC_API_KEY',
            versions: largest,
          },
        })
        const specs = yield* eventsOfType(task, 'run.spec')
        assert.deepNestedInclude(specs.at(-1)?.payload, {
          'harness.versions': largest,
        })
      }),
    ),
  )
})
