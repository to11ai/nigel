import { assert, it } from '@effect/vitest'
import { Deferred, Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { createTask } from '../../src/engine/create.ts'
import { inProcess } from '../../src/runner/api.ts'
import type { ReportedOutcome } from '../../src/runs/end.ts'
import type { CommandAnswer } from '../../src/sandbox/fake.ts'
import { defaults } from '../../src/store/defaults.ts'
import {
  applyProcess,
  eventsOf,
  newTask,
  queuedRun,
} from '../helpers/engine.ts'
import { awaitTask, runWithFakes } from '../helpers/execution.ts'
import { awaiting } from '../helpers/receipts.ts'
import { withStore } from '../helpers/store.ts'

const action = `process:
  start: check
  stages:
    check:
      run: npm test
      environment: docker-node
`

const execute = Effect.fnUntraced(function* (
  code: number,
  answer: CommandAnswer,
  schema = '',
) {
  const { project } = yield* applyProcess(action + schema)
  const { id } = yield* createTask(newTask(project))
  const run = yield* queuedRun(id)
  const form = yield* inProcess
  let report: ReportedOutcome | undefined
  const { sandboxes } = yield* runWithFakes([], {
    overrides: {
      end: (input) => {
        report = input.outcome
        return form.end(input)
      },
    },
    answer: (command) =>
      command === 'npm test'
        ? { ...answer, end: { kind: 'exited', code } }
        : {},
  })
  const task = yield* awaitTask(
    id,
    (t) => t.runs[run]?.attempt === 1 && t.runs[run]?.over === true,
  )
  assert.isTrue(sandboxes[0]?.ended)
  assert.strictEqual(sandboxes[0]?.commands.at(-1)?.command[2], 'npm test')
  const events = yield* eventsOf(id)
  const box = sandboxes[0]
  const path = box?.commands.at(-1)?.env.NIGEL_RESULT_FILE
  assert.isDefined(path)
  return {
    file: box?.files.get(path),
    report,
    state: task.state,
    run: task.runs[run],
    notices: events
      .filter((e) => e.type === 'harness.notice')
      .map((e) => e.payload),
    rejected: events
      .filter((e) => e.type === 'result.rejected')
      .map((e) => e.payload),
  }
})

const required = `      result:
        type: object
        required: [coverage]
        properties:
          coverage: { type: number }
`

const bytes = (text: string) => new TextEncoder().encode(text)
const limit = defaults.run.resultBytes
const irregular = 'The result file is a link or not a regular file.'

it.effect(
  'sandbox loss after reading a broken file keeps its notice behind pending output',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(action)
        const { id } = yield* createTask(newTask(project))
        const run = yield* queuedRun(id)
        const form = yield* inProcess
        const lost = yield* Deferred.make<void>()
        const interrupted = yield* Deferred.make<void>()
        const read = yield* Deferred.make<Uint8Array>()
        const appending = yield* Deferred.make<void>()
        const { sandboxes } = yield* runWithFakes([], {
          answer: (command) =>
            command === 'npm test'
              ? { stdout: 'checking', file: bytes('{') }
              : {},
          overrides: {
            append: (batch) =>
              Effect.gen(function* () {
                if (
                  batch.run === run &&
                  batch.attempt === 1 &&
                  batch.events[0]?.type === 'action.output' &&
                  !(yield* Deferred.isDone(lost))
                ) {
                  assert.lengthOf(batch.events, 1)
                  return yield* Effect.onInterrupt(
                    Effect.andThen(
                      Deferred.succeed(appending, undefined),
                      Effect.never,
                    ),
                    () => Deferred.succeed(interrupted, undefined),
                  )
                }
                return yield* form.append(batch)
              }),
          },
          provider: (fake) => ({
            ...fake,
            create: (spec) =>
              Effect.map(fake.create(spec), (sandbox) => ({
                ...sandbox,
                readFile: (path, max) =>
                  Effect.tap(sandbox.readFile(path, max), (file) =>
                    path.endsWith('/result.json')
                      ? Effect.andThen(
                          Deferred.succeed(read, file),
                          Deferred.await(appending),
                        )
                      : Effect.void,
                  ),
                ended: Effect.as(Deferred.await(lost), {
                  reason: 'killed' as const,
                }),
              })),
          }),
        })
        // Why: the periodic flush must hold the append lock before the runner
        // learns the result is broken, or the notice can travel with the output.
        assert.deepStrictEqual(
          yield* awaiting(`result read ${run}:1`, Deferred.await(read)),
          bytes('{'),
        )
        yield* TestClock.adjust(defaults.runner.batchMs - 1)
        assert.isFalse(yield* Deferred.isDone(appending))
        yield* TestClock.adjust(1)
        assert.isTrue(yield* Deferred.isDone(appending))
        yield* Deferred.succeed(lost, undefined)
        const task = yield* awaitTask(
          id,
          (t) => t.runs[run]?.attempt === 1 && t.runs[run]?.over === true,
        )
        assert.isTrue(yield* Deferred.isDone(interrupted))
        assert.isTrue(sandboxes[0]?.ended)
        assert.strictEqual(task.state, 'needs_decision')
        assert.strictEqual(task.runs[run]?.reason, 'result_invalid')
        assert.deepStrictEqual(
          (yield* eventsOf(id))
            .filter(
              (e) => e.type === 'action.output' || e.type === 'harness.notice',
            )
            .map((e) => e.payload),
          [
            { command: 'npm test', stream: 'out', text: 'checking' },
            { text: 'The result file is not JSON.' },
          ],
        )
      }),
    ),
)

for (const code of [0, 1]) {
  const verdict = { ok: code === 0, exit_code: code }
  for (const [name, file] of [
    ['missing', 'missing'],
    ['empty', bytes('')],
    ['white space', bytes(' \n\t')],
  ] as const) {
    for (const schema of ['', required]) {
      it.effect(
        `${name} after exit ${code} ${schema ? 'with' : 'without'} a schema`,
        () =>
          withStore(() =>
            Effect.gen(function* () {
              const result = yield* execute(code, { file }, schema)
              assert.deepStrictEqual(
                result.file,
                file === 'missing' ? undefined : file,
              )
              assert.isEmpty(result.notices)
              assert.deepStrictEqual(result.report, {
                state: 'succeeded',
                result: verdict,
              })
              if (schema && code === 0) {
                assert.strictEqual(result.state, 'needs_decision')
                assert.strictEqual(result.run?.reason, 'result_invalid')
                assert.lengthOf(result.rejected, 1)
              } else {
                assert.strictEqual(
                  result.state,
                  code === 0 ? 'finished' : 'needs_decision',
                )
                assert.isEmpty(result.rejected)
                assert.deepStrictEqual(result.run?.result, verdict)
              }
            }),
          ),
      )
    }
  }

  it.effect(
    `an object at the byte limit is mended and masked after exit ${code}`,
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const prefix = 'x'.repeat(limit - 100)
          const text = JSON.stringify({
            note: `${prefix}setup-value\0`,
            ok: !verdict.ok,
            exit_code: 7,
          })
          const { state, run, notices, rejected } = yield* execute(
            code,
            { file: bytes(text.padEnd(limit)) },
            code === 1 ? required : '',
          )
          assert.strictEqual(state, code === 0 ? 'finished' : 'needs_decision')
          assert.isEmpty(notices)
          assert.isEmpty(rejected)
          assert.deepStrictEqual(run?.result, {
            ...verdict,
            note: `${prefix}***�`,
          })
        }),
      ),
  )

  for (const [name, answer, text] of [
    ['a link', { link: 'other' }, irregular],
    ['a directory', { file: 'directory' }, irregular],
    [
      'one byte over the limit',
      { file: bytes('{}'.padEnd(limit + 1)) },
      'The result file exceeds 256 KB.',
    ],
    ['broken JSON', { file: bytes('{') }, 'The result file is not JSON.'],
  ] as const) {
    it.effect(`${name} gives one notice after exit ${code}`, () =>
      withStore(() =>
        Effect.gen(function* () {
          const { state, run, notices, rejected } = yield* execute(code, answer)
          assert.deepStrictEqual(notices, [{ text }])
          assert.isEmpty(rejected)
          assert.strictEqual(state, 'needs_decision')
          assert.strictEqual(run?.state, code === 0 ? 'failed' : 'succeeded')
          if (code === 0) assert.strictEqual(run?.reason, 'result_invalid')
          else assert.deepStrictEqual(run?.result, verdict)
        }),
      ),
    )
  }

  for (const schema of ['', required]) {
    it.effect(
      `a list after exit ${code} ${schema ? 'with' : 'without'} a schema`,
      () =>
        withStore(() =>
          Effect.gen(function* () {
            const { state, run, report, notices, rejected } = yield* execute(
              code,
              { result: ['setup-value\0'] },
              schema,
            )
            assert.deepStrictEqual(report, {
              state: 'succeeded',
              result: code === 0 ? { ...verdict, file: ['***�'] } : verdict,
            })
            assert.isEmpty(notices)
            assert.strictEqual(state, 'needs_decision')
            if (code === 0) {
              assert.deepStrictEqual(rejected, [
                {
                  errors: [
                    {
                      path: '/',
                      message: 'the result file holds no JSON object',
                    },
                  ],
                },
              ])
              assert.strictEqual(run?.reason, 'result_invalid')
            } else {
              assert.isEmpty(rejected)
              assert.deepStrictEqual(run?.result, verdict)
            }
          }),
        ),
    )
  }

  it.effect(`an unsafe number rejects the file after exit ${code}`, () =>
    withStore(() =>
      Effect.gen(function* () {
        const { state, run, rejected } = yield* execute(code, {
          result: { count: 2 ** 53 },
        })
        assert.deepStrictEqual(rejected, [
          {
            errors: [
              {
                path: '/count',
                message:
                  'the number is not the same in every language; write it as text',
              },
            ],
          },
        ])
        assert.strictEqual(run?.state, code === 0 ? 'failed' : 'succeeded')
        assert.strictEqual(state, 'needs_decision')
        if (code === 0) assert.strictEqual(run?.reason, 'result_invalid')
        else assert.deepStrictEqual(run?.result, { ok: false, exit_code: 1 })
      }),
    ),
  )
}
