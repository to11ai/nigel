import { spawnSync } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Clock, Deferred, Duration, Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'
import { inject, vi } from 'vitest'
import { runSuite } from '../../src/cases/suite.ts'
import * as moves from '../../src/engine/move.ts'
import * as harness from '../../src/harness/fake.ts'
import * as postgres from '../../src/local/postgres.ts'
import { losing, RunnerApi } from '../../src/runner/api.ts'
import * as runner from '../../src/runner/runner.ts'
import { Database } from '../../src/store/database.ts'
import { testDatabase } from '../helpers/database.ts'
import { sessionReceipts } from '../helpers/mcp.ts'

const files = {
  'project.yaml': `schema: v1
name: editorial
process:
  start: write
  stages:
    write:
      agent: author
      prompt: Write a draft.
      result:
        type: object
        required: [ready]
        properties:
          ready: { type: boolean }
    review:
      needs: write
      when: task.results.write.ready
      signal: {}
`,
  'agents/author.md': `---
harness: { type: editor, auth: EDITOR_KEY }
environment: paper
---
Write short drafts.`,
  'environments/paper.yaml': `sandbox: notebook
secrets: [PAPER_KEY]
setup: [exit 1]`,
}
const task = { title: 'Draft', body: '', labels: [] }
const finished = { state: 'finished', path: ['write'] } as const
const waiting = {
  state: 'waiting',
  stage: 'review',
  path: ['write', 'review'],
} as const
const cases = [
  {
    name: 'z',
    task,
    gates: {},
    stages: { write: [{ ready: false }] },
    expect: finished,
  },
  {
    name: 'a',
    task,
    gates: {},
    stages: { write: [{ ready: true }] },
    expect: finished,
  },
]

const temporary = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), 'suite-'))),
  (dir) =>
    Effect.promise(async () => {
      vi.unstubAllEnvs()
      vi.restoreAllMocks()
      await rm(dir, { recursive: true, force: true })
    }),
).pipe(
  Effect.tap((dir) =>
    Effect.sync(() => {
      vi.stubEnv('TMPDIR', dir)
    }),
  ),
)

// Why: each observed case starts one author. A completed report alone
// cannot tell us whether the harness acknowledged the draft prompt.
const runDrafts = Effect.fnUntraced(function* (
  suite: Parameters<typeof runSuite>[0],
  first?: { hang: boolean; accepted: () => void },
) {
  const { track, nextPrompt } = yield* sessionReceipts
  const fake = harness.fakeHarnessAdapter
  let hang = first?.hang
  vi.spyOn(harness, 'fakeHarnessAdapter').mockImplementation(
    Effect.fnUntraced(function* (options) {
      const adapter = yield* fake(
        hang ? { ...options, script: () => [{ type: 'hang' }] } : options,
      )
      hang = false
      return {
        ...adapter,
        start: (spec) =>
          Effect.flatMap(adapter.start(spec), (session) =>
            track(spec, session),
          ),
      }
    }),
  )
  const running = yield* Effect.forkChild(runSuite(suite))
  yield* nextPrompt
  first?.accepted()
  const result = yield* Fiber.join(running)
  for (let i = 1; i < result.cases.length; i++) yield* nextPrompt
  return result
})

it.effect(
  'a mismatch preserves the wait and the next case runs independently of both configured databases',
  () =>
    Effect.gen(function* () {
      const dir = yield* temporary
      const deployment = yield* testDatabase
      const test = yield* testDatabase
      for (const [key, address, db] of [
        ['NIGEL_DATABASE_URL', 'databaseAppAddress', deployment],
        ['NIGEL_DATABASE_OWNER_URL', 'databaseOwnerAddress', deployment],
        ['NIGEL_TEST_DATABASE_URL', 'databaseOwnerAddress', test],
      ] as const) {
        const url = new URL(inject(address))
        url.pathname = `/${db.name}`
        vi.stubEnv(key, url.href)
      }
      const start = postgres.startPostgres
      let states: unknown
      const starts = vi
        .spyOn(postgres, 'startPostgres')
        .mockImplementation(async (folder) => {
          const pg = await start(folder)
          return {
            ...pg,
            stop: async () => {
              try {
                states = await Effect.runPromise(
                  Effect.gen(function* () {
                    const db = yield* Database.connect(pg.appUrl)
                    return yield* db.query(
                      'select number, state, (select count(*)::int from definitions) as versions from tasks order by number',
                    )
                  }).pipe(Effect.scoped),
                )
              } finally {
                await pg.stop()
              }
            },
          }
        })
      const result = yield* runDrafts({ files, cases })
      assert.equal(starts.mock.calls.length, 1)
      assert.deepStrictEqual(states, [
        { number: 1, state: 'cancelled', versions: 1 },
        { number: 2, state: 'finished', versions: 1 },
      ])
      assert.deepStrictEqual(result, {
        complete: true,
        cases: [
          {
            name: 'a',
            actual: waiting,
            expected: finished,
            problems: [{ kind: 'path', position: 2 }, { kind: 'state' }],
          },
          { name: 'z', actual: finished, expected: finished, problems: [] },
        ],
      })
      for (const db of [deployment, test])
        assert.deepStrictEqual(
          yield* db.owner.query('select * from projects'),
          [],
        )
      assert.deepStrictEqual(yield* Effect.promise(() => readdir(dir)), [])
    }),
)

it.effect(
  'failed runs stop at the agent or action, while a negative verdict repeats the check',
  () =>
    Effect.gen(function* () {
      const dir = yield* temporary
      const agentFailure = {
        state: 'needs_decision',
        path: ['write'],
        stage: 'write',
        reason: 'run_failed:timeout',
      } as const
      const actionFailure = {
        state: 'needs_decision',
        path: ['write', 'review', 'publish', 'check'],
        stage: 'check',
        reason: 'run_failed:setup_failed',
      } as const
      const expected = {
        state: 'finished',
        path: ['write', 'review', 'publish', 'check', 'check'],
      } as const
      const result = yield* runDrafts({
        files: {
          ...files,
          'project.yaml': `${files['project.yaml'].replace('agent: author', 'agent: author\n      artifacts: [{ file: draft.md }]')}    publish:
      needs: review
      loop:
        max: 2
        stages:
          check:
            run: exit 1
            environment: paper
            repeatable: true
            artifacts: [{ file: report.txt }]
            result:
              type: object
              required: [count]
              properties:
                count: { type: integer }
`,
        },
        cases: [
          {
            name: 'draft',
            task,
            stages: { write: ['timeout'] },
            outputs: { write: [[]] },
            gates: {},
            expect: agentFailure,
          },
          {
            name: 'prepare',
            task,
            stages: { write: [{ ready: true }], check: ['setup_failed'] },
            outputs: { write: [[['draft.md', 'draft']]], check: [[]] },
            gates: { review: [{ payload: { revision: 2 } }] },
            expect: actionFailure,
          },
          {
            name: 'publish',
            task,
            stages: {
              write: [{ ready: true }],
              check: [{ exit_code: 7 }, { exit_code: 0, result: { count: 3 } }],
            },
            outputs: {
              write: [[['draft.md', 'draft']]],
              check: [[['report.txt', 'first']], [['report.txt', 'second']]],
            },
            gates: { review: [{ payload: { revision: 2 } }] },
            expect: expected,
          },
        ],
      })
      assert.deepStrictEqual(result, {
        complete: true,
        cases: [
          {
            name: 'draft',
            expected: agentFailure,
            actual: agentFailure,
            problems: [],
          },
          {
            name: 'prepare',
            expected: actionFailure,
            actual: actionFailure,
            problems: [],
          },
          { name: 'publish', expected, actual: expected, problems: [] },
        ],
      })
      assert.deepStrictEqual(yield* Effect.promise(() => readdir(dir)), [])
    }),
)

it.effect(
  'shutdown retries a final report whose answer was lost after the gate opened',
  () =>
    Effect.gen(function* () {
      const dir = yield* temporary
      const make = RunnerApi.make
      let attempts = 0
      vi.spyOn(RunnerApi, 'make').mockImplementationOnce((form) => {
        const unreliable = Effect.runSync(
          losing(form, [{ call: 'end', when: 'after' }]),
        )
        return make({
          ...unreliable,
          end: (input) =>
            Effect.suspend(() => {
              attempts++
              return unreliable.end(input)
            }),
        })
      })
      const result = yield* runDrafts({ files, cases: cases.slice(1) })
      assert.isTrue(result.complete)
      assert.deepStrictEqual(result.cases[0]?.actual, waiting)
      assert.equal(attempts, 2)
      assert.deepStrictEqual(yield* Effect.promise(() => readdir(dir)), [])
    }),
)

it.effect.each(['cancel', 'stuck stop', 'late finish'])(
  'a stalled run keeps heartbeating; continue only after cleanup (%s)',
  (cleanup) =>
    Effect.gen(function* () {
      const dir = yield* temporary
      const live = yield* TestClock.withLive(Clock.Clock)
      // Why: the runner renews during setup, before the hang or final report.
      let prompted = false
      let reporting = false
      let beats = 0
      vi.spyOn(live, 'monotonicTimeNanosUnsafe').mockImplementation(
        () => BigInt(beats) * 10_000_000_000n,
      )
      const make = RunnerApi.make
      const late = cleanup === 'late finish'
      const stopping = yield* Deferred.make<void>()
      const start = runner.startRunner
      vi.spyOn(runner, 'startRunner').mockImplementationOnce((...args) =>
        Effect.map(start(...args), (started) => ({
          ...started,
          stop: Effect.andThen(
            Deferred.succeed(stopping, undefined),
            cleanup === 'stuck stop' ? Effect.never : started.stop,
          ),
        })),
      )
      vi.spyOn(RunnerApi, 'make').mockImplementationOnce((api) =>
        make({
          ...api,
          end: Effect.fnUntraced(function* (input) {
            if (late) {
              reporting = true
              yield* Deferred.await(stopping)
            }
            return yield* api.end(input)
          }),
          heartbeat: Effect.fnUntraced(function* (input) {
            const count =
              prompted && (!late || reporting) && input.attempts.length > 0
            const replies = yield* api.heartbeat(input)
            if (count) beats++
            return replies
          }),
        }),
      )
      if (cleanup === 'stuck stop') {
        // Why: the observer and cleanup use the same live deadline. Only
        // expire it once the stalled case has entered cleanup.
        const original = live.sleep.bind(live)
        vi.spyOn(live, 'sleep').mockImplementation((duration) =>
          Duration.toMillis(duration) === 30_000
            ? Deferred.await(stopping)
            : original(duration),
        )
      }
      const cancel = vi.spyOn(moves, 'cancelTask')
      const result = yield* runDrafts(
        {
          files,
          cases: cases.map((c) => ({
            ...c,
            stages: { write: [{ ready: false }] },
          })),
        },
        {
          hang: !late,
          accepted: () => {
            prompted = true
          },
        },
      )
      assert.isAtLeast(beats, 3, result.error)
      assert.deepStrictEqual(result.cases[0]?.actual, {
        state: 'open',
        path: ['write'],
        stage: 'write',
      })
      assert.includeDeepMembers(result.cases[0]?.problems ?? [], [
        { kind: 'stall', event: 'run.started' },
      ])
      if (cleanup === 'stuck stop') {
        assert.isFalse(result.complete)
        assert.match(result.error ?? '', /cleanup/u)
        assert.lengthOf(result.cases, 1)
      } else {
        assert.isTrue(result.complete, result.error)
        assert.equal(cancel.mock.calls.length, late ? 0 : 1)
        assert.deepStrictEqual(result.cases[1], {
          name: 'z',
          expected: finished,
          actual: finished,
          problems: [],
        })
      }
      assert.deepStrictEqual(yield* Effect.promise(() => readdir(dir)), [])
    }),
)

it.effect(
  'a failed cancellation keeps the observed case and prevents the next start',
  () =>
    Effect.gen(function* () {
      const dir = yield* temporary
      vi.spyOn(moves, 'cancelTask').mockReturnValueOnce(
        Effect.die(new Error('cancel failed')),
      )
      const result = yield* runDrafts({ files, cases })
      assert.isFalse(result.complete)
      assert.match(result.error ?? '', /cancel failed/u)
      assert.deepStrictEqual(
        result.cases.map((c) => c.actual),
        [waiting],
      )
      assert.deepStrictEqual(yield* Effect.promise(() => readdir(dir)), [])
    }),
)

it.live(
  'interrupting a live suite stops its server before removing its folder',
  () =>
    Effect.gen(function* () {
      const dir = yield* temporary
      const started = yield* Deferred.make<void>()
      const start = runner.startRunner
      vi.spyOn(runner, 'startRunner').mockImplementationOnce((...args) =>
        start(...args).pipe(
          Effect.tap(Deferred.succeed(started, undefined)),
          Effect.andThen(Effect.never),
        ),
      )
      const fiber = yield* Effect.forkChild(runSuite({ files, cases }))
      yield* Deferred.await(started)
      const [folder] = yield* Effect.promise(() => readdir(dir))
      assert.isDefined(folder)
      const text = yield* Effect.promise(() =>
        readFile(join(dir, folder, 'pg', 'postmaster.pid'), 'utf8'),
      )
      const server = Number(text.split('\n')[0])
      process.kill(server, 0)
      yield* Fiber.interrupt(fiber)
      assert.throws(() => process.kill(server, 0))
      assert.deepStrictEqual(yield* Effect.promise(() => readdir(dir)), [])
    }),
)

it.live(
  'Ctrl-C removes the suite folder even when the database library exits Node',
  () =>
    Effect.gen(function* () {
      const dir = yield* temporary
      const child =
        /* external deadline: kill a CLI that ignores SIGINT */ spawnSync(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `
      import { Effect } from 'effect'
      import { runSuite } from './src/cases/suite.ts'
      const suite = ${JSON.stringify({ files, cases })}
      // Interrupt as the first task is created, after the server is ready.
      Object.defineProperty(suite.cases[1].task, 'title', { get() {
        process.kill(process.pid, 'SIGINT')
        return 'Draft'
      } })
      await Effect.runPromise(runSuite(suite))
    `,
          ],
          {
            cwd: new URL('../../', import.meta.url),
            env: {
              PATH: process.env.PATH,
              HOME: process.env.HOME,
              TMPDIR: dir,
            },
            encoding: 'utf8',
            timeout: 15000,
            killSignal: 'SIGKILL',
          },
        )
      assert.equal(child.status, 130, child.stderr)
      assert.deepStrictEqual(yield* Effect.promise(() => readdir(dir)), [])
    }),
)
