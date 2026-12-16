import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { commentTask } from '../../src/engine/comment.ts'
import { createTask } from '../../src/engine/create.ts'
import { engine } from '../../src/engine/enter.ts'
import { foldTask } from '../../src/engine/fold.ts'
import { moveTask } from '../../src/engine/move.ts'
import { answerQuestion, skipQuestion } from '../../src/engine/questions.ts'
import { redirectTask } from '../../src/engine/redirect.ts'
import { giveBack } from '../../src/runs/give-back.ts'
import { heartbeat } from '../../src/runs/heartbeat.ts'
import { callTool } from '../../src/runs/tool-call.ts'
import { Database } from '../../src/store/database.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import { withTask } from '../../src/store/with-task.ts'
import { applyProcess, chain, eventsOf, newTask } from '../helpers/engine.ts'
import { call, claimed, passing, report, submit } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'

// An agent stage that declares no result, and an action after it.
const plain = `process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Write a short plan.
    check:
      needs: plan
      run: npm test
      environment: docker-node
`

const planner = { kind: 'agent', id: 'planner' } as const

const rowOf = (run: string) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      `select state, reason, result, holder, over, lost_attempts
         from runs where id = $1`,
      [run],
    )
    return row
  })

const taskRowOf = (task: string) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      'select state, reason, stage, results from tasks where id = $1',
      [task],
    )
    return row
  })

// The events of a thread from a position on, with who wrote them.
const writtenFrom = (task: string, from: number) =>
  Effect.gen(function* () {
    const events = yield* readThread(yield* Database, task)
    return events
      .slice(from)
      .map(({ type, payload, actor, trust, run, attempt }) => ({
        type,
        payload,
        actor,
        trust,
        run,
        attempt,
      }))
  })

const countOf = (task: string) =>
  Effect.map(eventsOf(task), (events) => events.length)

// A task of the chain whose run of `plan` the runner has claimed.
const claimedPlan = Effect.gen(function* () {
  const { project } = yield* applyProcess(chain)
  const { id } = yield* createTask(newTask(project))
  return { task: id, attempt: yield* claimed }
})

describe('submit_result', () => {
  it.effect(
    'keeps a valid result, appends result.submitted as the agent, and tells the agent to end its turn',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedPlan
          const from = yield* countOf(task)
          const reply = yield* submit(attempt, { plan: 'Add GET /health.' })
          assert.deepStrictEqual(reply, {
            ok: true,
            message:
              'The result is kept. End your turn. A later valid result would take its place.',
          })
          assert.deepStrictEqual(yield* writtenFrom(task, from), [
            {
              type: 'result.submitted',
              payload: { stage: 'plan', result: { plan: 'Add GET /health.' } },
              actor: planner,
              trust: 'agent',
              run: attempt.run,
              attempt: 1,
            },
          ])
          assert.deepInclude(yield* rowOf(attempt.run), {
            state: 'running',
            result: { plan: 'Add GET /health.' },
          })
        }),
      ),
  )

  it.effect(
    'ends a run that reports succeeded with the newest kept result, at the level agent',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedPlan
          yield* submit(attempt, { plan: 'first' })
          yield* submit(attempt, { plan: 'second' })
          const from = yield* countOf(task)
          yield* report(attempt, { state: 'succeeded' })
          const [ended] = yield* writtenFrom(task, from)
          assert.deepInclude(ended, { type: 'run.ended', trust: 'agent' })
          assert.deepInclude(ended?.payload, {
            state: 'succeeded',
            result: { plan: 'second' },
          })
          assert.deepInclude(yield* taskRowOf(task), {
            stage: 'implement',
            results: { plan: { plan: 'second' } },
          })
        }),
      ),
  )

  it.effect(
    'refuses a result that fails a check with its errors, in the order of the checks',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          const long = 'a'.repeat(256 * 1024)
          const cases = [
            // Too large, with an unsafe number and no plan: only the size.
            {
              result: { note: long, big: 2 ** 53 },
              errors: [
                {
                  path: '/',
                  message:
                    'the result is larger than 256 KB; put a long text into a file that you push',
                },
              ],
            },
            // An unsafe number that does not fit the schema: only the number.
            {
              result: { plan: 2 ** 53 },
              errors: [
                {
                  path: '/plan',
                  message:
                    'the number is not the same in every language; write it as text',
                },
              ],
            },
            {
              result: { plan: 7 },
              errors: [{ path: '/plan', message: 'must be string' }],
            },
          ]
          for (const one of cases) {
            const { id } = yield* createTask(newTask(project))
            const attempt = yield* claimed
            const from = yield* countOf(id)
            const reply = yield* submit(attempt, one.result)
            assert.deepStrictEqual(reply, {
              ok: false,
              fault: 'result_invalid',
              message: 'The result does not fit. Fix it and hand it in again.',
              errors: one.errors,
            })
            assert.deepStrictEqual(yield* writtenFrom(id, from), [
              {
                type: 'result.rejected',
                payload: { errors: one.errors },
                actor: planner,
                trust: 'agent',
                run: attempt.run,
                attempt: 1,
              },
            ])
            assert.deepInclude(yield* rowOf(attempt.run), {
              state: 'running',
              result: null,
            })
          }
        }),
      ),
  )

  it.effect(
    'takes an object without fields when the stage declares no result',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(plain)
          yield* createTask(newTask(project))
          const attempt = yield* claimed
          const refused = yield* submit(attempt, { plan: 'x' })
          assert.deepInclude(refused, { ok: false, fault: 'result_invalid' })
          assert.strictEqual(
            (refused as { errors: ReadonlyArray<{ path: string }> }).errors[0]
              ?.path,
            '/',
          )
          assert.deepInclude(yield* submit(attempt, []), { ok: false })
          assert.deepInclude(yield* submit(attempt, {}), { ok: true })
        }),
      ),
  )

  it.effect(
    'fails the run with the third refused result over its attempts, and refuses every later write of the attempt',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt: first } = yield* claimedPlan
          yield* submit(first, { plan: 1 })
          yield* submit(first, { plan: 2 })
          // The lease runs out, and a second attempt runs the stage again.
          yield* passing('1 minute')
          const second = yield* claimed
          assert.strictEqual(second.attempt, 2)
          const from = yield* countOf(task)
          const reply = yield* submit(second, { plan: 3 }, 'third')
          assert.deepStrictEqual(reply, {
            ok: false,
            fault: 'result_invalid',
            message:
              'The result does not fit. This was the third refused result of the run, and the run failed.',
            errors: [{ path: '/plan', message: 'must be string' }],
          })
          const written = yield* writtenFrom(task, from)
          assert.deepStrictEqual(
            written.map(({ type, actor, trust, attempt }) => ({
              type,
              actor,
              trust,
              attempt,
            })),
            [
              {
                type: 'result.rejected',
                actor: planner,
                trust: 'agent',
                attempt: 2,
              },
              {
                type: 'run.ended',
                actor: { kind: 'engine', id: 'engine' },
                trust: 'agent',
                attempt: 2,
              },
              {
                type: 'task.needs_decision',
                actor: { kind: 'engine', id: 'engine' },
                trust: 'external',
                attempt: undefined,
              },
            ],
          )
          // The event carries the usage of the attempt, which reported none.
          assert.deepInclude(written[1]?.payload, {
            state: 'failed',
            reason: 'result_invalid',
            active_ms: 0,
            usage: { tokens: [] },
          })
          assert.deepInclude(yield* taskRowOf(task), {
            state: 'needs_decision',
            reason: 'run_failed:result_invalid',
          })
          // The runner still holds the attempt: the run is not yet over.
          assert.deepInclude(yield* rowOf(second.run), {
            state: 'failed',
            reason: 'result_invalid',
            holder: 'runner-1',
            over: false,
          })
          const before = yield* countOf(task)
          for (const write of [
            Effect.asVoid(submit(second, { plan: 'fits now' })),
            Effect.asVoid(report(second, { state: 'succeeded' })),
          ]) {
            assert.deepInclude(yield* Effect.flip(write), {
              _tag: 'AttemptRefusedError',
              why: 'ended',
            })
          }
          assert.strictEqual(yield* countOf(task), before)
          // A repeat of the call that failed the run is no later write: it
          // gives the kept reply.
          assert.deepStrictEqual(
            yield* submit(second, { plan: 3 }, 'third'),
            reply,
          )
          assert.strictEqual(yield* countOf(task), before)
        }),
      ),
  )

  it.effect(
    'refuses a valid result above the limit of a run, appends nothing and keeps the newest one',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedPlan
          for (let n = 1; n <= 20; n++) {
            assert.deepInclude(yield* submit(attempt, { plan: `plan ${n}` }), {
              ok: true,
            })
          }
          const before = yield* countOf(task)
          assert.deepStrictEqual(
            yield* submit(attempt, { plan: 'plan 21' }, 'over'),
            {
              ok: false,
              fault: 'limit',
              message:
                'A run hands in at most 20 valid results, and the newest one is kept. End your turn.',
            },
          )
          assert.strictEqual(yield* countOf(task), before)
          assert.deepInclude(yield* rowOf(attempt.run), {
            state: 'running',
            result: { plan: 'plan 20' },
          })
          // Nothing was kept under the id, so a repeat is answered anew.
          assert.deepInclude(yield* submit(attempt, { plan: 'x' }, 'over'), {
            fault: 'limit',
          })
          yield* report(attempt, { state: 'succeeded' })
          assert.deepInclude(yield* taskRowOf(task), {
            results: { plan: { plan: 'plan 20' } },
          })
        }),
      ),
  )

  it.effect('goes through the fence of the attempt', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, attempt } = yield* claimedPlan
        yield* moveTask({ task, stage: 'plan', writer: 'person', actor: alice })
        const before = yield* countOf(task)
        assert.deepInclude(
          yield* Effect.flip(submit(attempt, { plan: 'late' })),
          { _tag: 'AttemptRefusedError', why: 'ended' },
        )
        assert.strictEqual(yield* countOf(task), before)
      }),
    ),
  )
})

describe('a tool call', () => {
  it.effect(
    'repeated with its id gives the kept reply and writes nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedPlan
          const kept = yield* submit(attempt, { plan: 'first' }, 'call-1')
          const before = yield* countOf(task)
          assert.deepStrictEqual(
            yield* submit(attempt, { plan: 'other' }, 'call-1'),
            kept,
          )
          assert.strictEqual(yield* countOf(task), before)
          assert.deepInclude(yield* rowOf(attempt.run), {
            result: { plan: 'first' },
          })

          const refused = yield* submit(attempt, { plan: 1 }, 'call-2')
          const after = yield* countOf(task)
          assert.deepStrictEqual(
            yield* submit(attempt, { plan: 'fits' }, 'call-2'),
            refused,
          )
          assert.strictEqual(yield* countOf(task), after)
          // The errors of a kept refusal are read from its result.rejected,
          // so a removal takes them from the reply too.
          const rejected = (yield* readThread(yield* Database, task)).findLast(
            ({ type }) => type === 'result.rejected',
          )
          yield* removePayload(
            task,
            rejected?.cursor ?? '',
            'A path names a secret.',
            alice,
          )
          assert.deepStrictEqual(
            yield* submit(attempt, { plan: 'fits' }, 'call-2'),
            { ...refused, errors: [] } as typeof refused,
          )
        }),
      ),
  )

  it.effect(
    'refuses an unknown tool and arguments that do not fit, appends nothing and keeps nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedPlan
          const before = yield* countOf(task)
          const call = (tool: string, args: unknown) =>
            callTool({
              run: attempt.run,
              attempt: attempt.attempt,
              id: 'call-1',
              tool,
              arguments: args,
            })
          assert.deepStrictEqual(yield* call('submit_answer', {}), {
            ok: false,
            fault: 'unknown_tool',
            message: 'nigel has no tool submit_answer',
          })
          for (const args of [
            undefined,
            [],
            { plan: 'x' },
            { result: { plan: 'x' }, more: 1 },
          ]) {
            assert.deepStrictEqual(yield* call('submit_result', args), {
              ok: false,
              fault: 'arguments',
              message:
                'submit_result takes one argument, result, which holds the result',
            })
          }
          assert.strictEqual(yield* countOf(task), before)
          // Nothing was kept under the id, so the call is carried out.
          assert.deepInclude(
            yield* call('submit_result', { result: { plan: 'x' } }),
            { ok: true },
          )
          assert.strictEqual(yield* countOf(task), before + 1)
        }),
      ),
  )

  it.effect('refuses a call without an id, and writes nothing', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, attempt } = yield* claimedPlan
        const before = yield* countOf(task)
        assert.deepInclude(
          yield* Effect.flip(
            callTool({
              run: attempt.run,
              attempt: attempt.attempt,
              id: '',
              tool: 'submit_result',
              arguments: { result: { plan: 'x' } },
            }),
          ),
          { _tag: 'RunnerInputError', input: 'id' },
        )
        assert.strictEqual(yield* countOf(task), before)
      }),
    ),
  )
})

describe('the fold of a run with results', () => {
  it.effect(
    'gives no result after a removal of result.submitted, also when run.ended holds the same result',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedPlan
          yield* submit(attempt, { plan: 'A secret plan.' })
          yield* report(attempt, { state: 'succeeded' })
          const submitted = (yield* readThread(yield* Database, task)).find(
            ({ type }) => type === 'result.submitted',
          )
          yield* removePayload(
            task,
            submitted?.cursor ?? '',
            'A secret.',
            alice,
          )
          const folded = yield* foldTask(yield* Database, task)
          assert.isNull(folded.runs[attempt.run]?.result)
          assert.notProperty(folded.results, 'plan')
          assert.deepInclude(yield* rowOf(attempt.run), { result: null })
        }),
      ),
  )

  it.effect(
    'gives a run that its runner reports failed with result_invalid as over',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedPlan
          yield* report(attempt, { state: 'failed', reason: 'result_invalid' })
          const { runs } = yield* foldTask(yield* Database, task)
          assert.deepInclude(runs[attempt.run], { holder: null, over: true })
          assert.deepInclude(yield* rowOf(attempt.run), {
            holder: null,
            over: true,
          })
        }),
      ),
  )

  it.effect(
    'gives the result and the reason of a run after a refused and after a valid result',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedPlan
          const database = yield* Database
          const runOf = () =>
            Effect.map(
              foldTask(database, task),
              ({ runs }) => runs[attempt.run],
            )
          yield* submit(attempt, { plan: 1 })
          assert.deepInclude(yield* runOf(), {
            state: 'running',
            result: null,
            reason: null,
          })
          yield* submit(attempt, { plan: 'kept' })
          assert.deepInclude(yield* runOf(), {
            state: 'running',
            result: { plan: 'kept' },
            reason: null,
          })
          yield* submit(attempt, { plan: 2 })
          yield* submit(attempt, { plan: 3 })
          // The third refusal fails the run, also after a valid result.
          assert.deepInclude(yield* runOf(), {
            state: 'failed',
            result: null,
            reason: 'result_invalid',
            holder: 'runner-1',
            over: false,
          })
        }),
      ),
  )
})

const builder = { kind: 'agent', id: 'builder' } as const

// A task of the chain whose plan succeeded and whose run of `implement` the
// runner has claimed.
const claimedImplement = Effect.gen(function* () {
  const { task, attempt: plan } = yield* claimedPlan
  yield* submit(plan, { plan: 'Add GET /health.' })
  yield* report(plan, { state: 'succeeded' })
  return { task, attempt: yield* claimed }
})

describe('get_task', () => {
  for (const extra of [0, 1]) {
    it.effect(
      `keeps whole marked file lines at 16 KiB plus ${extra} bytes`,
      () =>
        withStore(() =>
          Effect.gen(function* () {
            const { task, attempt: plan } = yield* claimedPlan
            // Heading and counts: 182 bytes. Marks, separators and metadata: 134 per path.
            const paths = Array.from(
              { length: 26 },
              (_, i) => `${String(i).padStart(3, '0')}${'猫'.repeat(159)}`,
            )
            const last = '猫'.repeat(34) + 'x'.repeat(2 + extra)
            yield* declaredFiles(
              task,
              [...paths, last, 'short'].map((path) => ({
                path,
                size: 1,
                digest: digestOf(1),
              })),
            )
            yield* submit(plan, { plan: 'Build.' })
            yield* report(plan, { state: 'succeeded' })
            const { spec } = yield* claimed
            if (spec.kind !== 'agent') return assert.fail('expected an agent')
            const section =
              spec.prompt
                .slice(spec.prompt.indexOf('# Files'))
                .split('\n\n# ')[0] ?? ''
            assert.strictEqual(
              Buffer.byteLength(section),
              extra === 0 ? 16384 : 16146,
            )
            assert.strictEqual(section.includes(`\n${last} (`), extra === 0)
            assert.match(section, /<\/data token="[a-f0-9]{32}">$/u)
            assert.notInclude(section, 'short')
          }),
        ),
    )
  }

  it.effect(
    'summarises the first 50 files selected first, without losing catalogue entries',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(
            chain.replace(
              'needs: plan',
              'needs: plan\n      files: ["keep/*"]',
            ),
          )
          const { id: task } = yield* createTask(newTask(project))
          const plan = yield* claimed
          const paths = Array.from(
            { length: 51 },
            (_, i) => `${i % 2 ? 'keep' : 'other'}/猫${i}`,
          )
          yield* declaredFiles(
            task,
            paths.map((path) => ({ path, size: 1, digest: digestOf(1) })),
          )
          yield* submit(plan, { plan: 'Build.' })
          yield* report(plan, { state: 'succeeded' })
          const attempt = yield* claimed
          if (attempt.spec.kind !== 'agent')
            return assert.fail('expected an agent')
          const section =
            attempt.spec.prompt.split('# Files\n\n')[1]?.split('\n\n# ')[0] ??
            ''
          assert.include(section, '51 visible, 25 selected.')
          assert.deepStrictEqual(
            [
              ...section.matchAll(
                /<data level="agent" token="([a-f0-9]{32})">\n(.*?) \(1 bytes, from plan\)\n<\/data token="\1">/gu,
              ),
            ].map((match) => match[2]),
            [
              ...paths.filter((path) => path.startsWith('keep/')),
              ...paths.filter((path) => path.startsWith('other/')).slice(0, 25),
            ],
          )
          const reply = yield* call(attempt, 'get_task', {})
          if (!('task' in reply)) return assert.fail('expected the task')
          assert.deepStrictEqual(
            reply.task.thread.files,
            paths.map((path) => ({
              path,
              size: 1,
              stage: 'plan',
              trust: 'agent',
              available: path.startsWith('keep/'),
            })),
          )
        }),
      ),
  )

  it.effect(
    'pages 100 files and freezes own attachments at the first call',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt: plan } = yield* claimedPlan
          const files = Array.from({ length: 100 }, (_, i) => ({
            path: `猫${i}`,
            size: 2,
            digest: digestOf(1),
          }))
          yield* declaredFiles(task, files)
          yield* submit(plan, { plan: 'Build.' })
          yield* report(plan, { state: 'succeeded' })
          const attempt = yield* claimed
          const read = Effect.fnUntraced(function* (after?: string) {
            const reply = yield* call(
              attempt,
              'get_task',
              after === undefined ? {} : { files: { after } },
            )
            if (!('task' in reply)) return assert.fail('expected the task')
            return reply.task.thread
          })
          const whole = yield* read()
          assert.notProperty(whole, 'filesAfter')
          assert.deepStrictEqual(
            whole.files,
            files.map(({ path }) => ({
              path,
              size: 2,
              stage: 'plan',
              trust: 'agent',
              available: true,
            })),
          )
          const own = (path: string) =>
            ({
              path,
              size: 3,
              stage: 'implement',
              trust: 'agent',
              available: false,
            }) as const
          yield* attach(
            attempt,
            { path: 'one', title: 'Private' },
            { size: 3, digest: digestOf(2) },
          )
          const first = yield* read()
          assert.deepStrictEqual(first.files, whole.files)
          const after = first.filesAfter
          if (!after) return assert.fail('expected a cursor')
          yield* attach(
            attempt,
            { path: 'two' },
            { size: 3, digest: digestOf(2) },
          )
          const before = yield* countOf(task)
          assert.deepStrictEqual(yield* read(after), {
            ...whole,
            files: [own('one')],
          })
          const fresh = yield* read()
          assert.deepStrictEqual(yield* read(fresh.filesAfter), {
            ...whole,
            files: [own('one'), own('two')],
          })
          for (const args of [
            { files: { after: '' } },
            { files: { after: `${after}x` } },
            { files: { after, extra: 1 } },
            { files: { after }, extra: 1 },
          ]) {
            assert.deepInclude(yield* call(attempt, 'get_task', args), {
              ok: false,
              fault: 'arguments',
            })
          }
          assert.strictEqual(yield* countOf(task), before)
          const one = (yield* readThread(yield* Database, task)).find(
            (event) =>
              event.type === 'artifact.added' && event.run === attempt.run,
          )
          if (!one) return assert.fail('expected an attachment')
          yield* removePayload(task, one.cursor, 'Private.', alice)
          assert.deepStrictEqual((yield* read(after)).files, [
            { stage: 'implement', trust: 'agent', size: 3, removed: true },
          ])
          yield* giveBack({
            run: attempt.run,
            attempt: attempt.attempt,
            activeMs: 0,
          })
          const retry = yield* claimed
          assert.deepInclude(
            yield* call(retry, 'get_task', { files: { after } }),
            { ok: false, fault: 'arguments' },
          )
        }),
      ),
  )

  for (const extra of [0, 1]) {
    it.effect(
      `counts JSON escapes and the cursor at 64 KiB plus ${extra} bytes`,
      () =>
        withStore(() =>
          Effect.gen(function* () {
            const { task, attempt: plan } = yield* claimedPlan
            const paths = Array.from(
              { length: 61 },
              (_, i) => `${String(i).padStart(2, '0')}猫${'"'.repeat(495)}`,
            )
            paths.push(`猫${'"'.repeat(259)}${'x'.repeat(extra)}`, 'last')
            yield* declaredFiles(
              task,
              paths.map((path) => ({ path, size: 1, digest: digestOf(1) })),
            )
            yield* submit(plan, { plan: 'Build.' })
            yield* report(plan, { state: 'succeeded' })
            const attempt = yield* claimed
            const first = yield* call(attempt, 'get_task', {})
            if (!('task' in first)) return assert.fail('expected a task')
            const { files, filesAfter } = first.task.thread
            assert.lengthOf(files, 62 - extra)
            assert.strictEqual(
              Buffer.byteLength(JSON.stringify({ files, filesAfter })),
              extra === 0 ? 65536 : 64946,
            )
            const next = yield* call(attempt, 'get_task', {
              files: { after: filesAfter },
            })
            if (!('task' in next)) return assert.fail('expected the next page')
            assert.notProperty(next.task.thread, 'filesAfter')
            assert.deepStrictEqual(
              [...files, ...next.task.thread.files].map(
                (file) => 'path' in file && file.path,
              ),
              paths,
            )
          }),
        ),
    )
  }

  it.effect(
    'answers only the metadata of handed and attached files, even after removal',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt: plan } = yield* claimedPlan
          yield* declaredFiles(task, [
            { path: 'out/a', size: 12, digest: digestOf(1) },
          ])
          yield* submit(plan, { plan: 'Add GET /health.' })
          yield* report(plan, { state: 'succeeded' })
          const attempt = yield* claimed
          yield* declaredFiles(task, [
            { path: 'late', size: 23, digest: digestOf(2) },
          ])
          yield* attach(attempt, { url: 'https://a.example' })
          yield* attach(
            attempt,
            { path: 'out/b', title: 'Private' },
            { size: 0, digest: digestOf(3) },
          )
          const read = Effect.gen(function* () {
            const reply = yield* call(attempt, 'get_task', {})
            if (!('task' in reply)) return assert.fail('expected the task')
            return reply.task.thread.files
          })
          const before = yield* countOf(task)
          assert.deepStrictEqual(yield* read, [
            {
              stage: 'plan',
              trust: 'agent',
              path: 'out/a',
              size: 12,
              available: true,
            },
            {
              stage: 'implement',
              trust: 'agent',
              path: 'out/b',
              size: 0,
              available: false,
            },
          ])
          assert.strictEqual(yield* countOf(task), before)
          for (const event of yield* readThread(yield* Database, task)) {
            if (
              event.type === 'artifact.added' ||
              (event.type === 'run.spec' && event.run === attempt.run)
            ) {
              yield* removePayload(task, event.cursor, 'A secret.', alice)
            }
          }
          assert.deepStrictEqual(yield* read, [
            { stage: 'plan', trust: 'agent', size: 12, removed: true },
            { stage: 'implement', trust: 'agent', size: 0, removed: true },
          ])
        }),
      ),
  )

  it.effect(
    'keeps the memories handed at claim and the newest own write under a key',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt: plan } = yield* claimedPlan
          yield* call(plan, 'remember', { key: 'port', text: '8080' })
          yield* submit(plan, { plan: 'Add GET /health.' })
          yield* report(plan, { state: 'succeeded' })
          const attempt = yield* claimed
          const port = (yield* readThread(yield* Database, task)).find(
            (event) => event.type === 'memory.recorded',
          )
          // Model a concurrent writer replacing the memory after the claim.
          yield* withTask(task, ({ append }) =>
            append({
              type: 'memory.recorded',
              run: plan.run,
              attempt: plan.attempt,
              actor: planner,
              trust: 'agent',
              payload: {
                stage: 'plan',
                key: 'port',
                text: '9090',
                replaces: String(port?.cursor),
              },
            }),
          )
          for (const text of ['old', 'new']) {
            yield* call(attempt, 'remember', { key: 'command', text })
          }
          const read = Effect.gen(function* () {
            const reply = yield* call(attempt, 'get_task', {})
            if (!('task' in reply)) return assert.fail('expected the task')
            return reply.task.thread.memories
          })
          const before = yield* countOf(task)
          assert.deepStrictEqual(yield* read, [
            { stage: 'plan', trust: 'agent', key: 'port', text: '8080' },
            { stage: 'implement', trust: 'agent', key: 'command', text: 'new' },
          ])
          assert.strictEqual(yield* countOf(task), before)
          const newest = (yield* readThread(yield* Database, task)).at(-1)
          // The new write replaces the unseen one, which replaced the port
          // in the prompt. The attempt sees just its own value for the port.
          yield* call(attempt, 'remember', { key: 'port', text: '3000' })
          assert.deepStrictEqual(yield* read, [
            { stage: 'implement', trust: 'agent', key: 'command', text: 'new' },
            { stage: 'implement', trust: 'agent', key: 'port', text: '3000' },
          ])
          const replacement = (yield* readThread(yield* Database, task)).at(-1)
          yield* removePayload(task, String(newest?.cursor), 'A secret.', alice)
          yield* removePayload(
            task,
            String(replacement?.cursor),
            'A secret.',
            alice,
          )
          assert.deepStrictEqual(yield* read, [
            { stage: 'implement', trust: 'agent', removed: true },
            { stage: 'implement', trust: 'agent', removed: true },
          ])
        }),
      ),
  )

  it.effect(
    'answers what the attempt wrote and only the steering it was handed',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedPlan
          const by = { task, actor: alice, writer: 'unknown' } as const
          const read = Effect.gen(function* () {
            const reply = yield* call(attempt, 'get_task', {})
            if (!('task' in reply)) return assert.fail('expected the task')
            return reply.task.thread
          })
          yield* call(attempt, 'post_update', { text: 'Started.' })
          yield* call(attempt, 'add_follow_up', {
            key: 'docs',
            title: 'Write docs',
            reason: 'Private detail.',
          })
          yield* call(attempt, 'ask', {
            questions: [{ text: 'Which port?' }, { text: 'Which host?' }],
          })
          yield* answerQuestion({ ...by, question: 1, text: '8080.' })
          yield* skipQuestion({ ...by, question: 2 })
          yield* commentTask({ ...by, text: 'Check the route.' })
          yield* redirectTask({
            run: attempt.run,
            ...by,
            writer: 'person',
            text: 'Use HTTPS.',
          })
          const update = [
            { text: 'Update from planner:', trust: 'person' },
            { text: 'Started.', trust: 'agent' },
          ] as const
          const port = [
            { text: 'Question 1:', trust: 'person' },
            { text: 'Which port?', trust: 'agent' },
          ] as const
          const host = [
            { text: 'Question 2:', trust: 'person' },
            { text: 'Which host?', trust: 'agent' },
          ] as const
          const open = { text: '(Not answered yet.)', trust: 'person' } as const
          const followUps = [
            { text: 'Follow-up from plan:', trust: 'person' },
            { text: 'docs: Write docs', trust: 'agent' },
          ] as const
          assert.deepStrictEqual(yield* read, {
            memories: [],
            files: [],
            notes: update,
            questions: [...port, open, ...host, open],
            followUps,
          })
          yield* heartbeat({
            attempts: [
              { run: attempt.run, attempt: attempt.attempt, activeMs: 0 },
            ],
          })
          const before = yield* countOf(task)
          assert.deepStrictEqual(yield* read, {
            memories: [],
            files: [],
            notes: [
              ...update,
              { text: 'Comment from alice:', trust: 'external' },
              { text: 'Check the route.', trust: 'external' },
              { text: 'Redirect from alice:', trust: 'person' },
              { text: 'Use HTTPS.', trust: 'person' },
            ],
            questions: [
              ...port,
              { text: 'Answer from alice:', trust: 'external' },
              { text: '8080.', trust: 'external' },
              ...host,
              { text: 'Skipped by alice.', trust: 'external' },
            ],
            followUps,
          })
          assert.strictEqual(yield* countOf(task), before)
          const comment = (yield* readThread(yield* Database, task)).find(
            (event) => event.type === 'comment.added',
          )
          yield* removePayload(
            task,
            String(comment?.cursor),
            'A secret.',
            alice,
          )
          assert.deepStrictEqual((yield* read).notes.slice(2, 3), [
            { text: '(a comment from alice was removed)', trust: 'external' },
          ])
        }),
      ),
  )

  it.effect(
    'answers the texts of the task, each with its trust level, the stage and the latest result of each stage, and appends nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedImplement
          const before = yield* countOf(task)
          const reply = yield* call(attempt, 'get_task', {}, 'read-1')
          assert.deepStrictEqual(reply, {
            ok: true,
            task: {
              title: { text: 'Add a health check', trust: 'person' },
              body: { text: 'GET /health answers 200.', trust: 'person' },
              labels: { values: ['agent'], trust: 'person' },
              stage: 'implement',
              thread: {
                memories: [],
                files: [],
                notes: [],
                questions: [],
                followUps: [],
              },
              results: {
                plan: { value: { plan: 'Add GET /health.' }, trust: 'agent' },
              },
              removed: { title: false, body: false, results: [] },
            },
          })
          assert.strictEqual(yield* countOf(task), before)
          // Nothing was kept under the id, so a repeat is answered anew.
          assert.deepStrictEqual(
            yield* call(attempt, 'get_task', {}, 'read-1'),
            reply,
          )
          assert.strictEqual(yield* countOf(task), before)
        }),
      ),
  )

  it.effect(
    'answers the title and the body with the level of the writer of the task',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(chain)
          yield* createTask(newTask(project, { writer: 'unknown' }))
          const attempt = yield* claimed
          const reply = yield* call(attempt, 'get_task', {})
          assert.deepInclude((reply as { task: object }).task, {
            title: { text: 'Add a health check', trust: 'external' },
            body: { text: 'GET /health answers 200.', trust: 'external' },
            labels: { values: ['agent'], trust: 'external' },
            stage: 'plan',
            results: {},
          })
        }),
      ),
  )

  it.effect(
    'tells a result, a title and a body that a removal emptied from ones that were never made',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedImplement
          const thread = yield* readThread(yield* Database, task)
          for (const type of ['run.ended', 'task.created']) {
            const event = thread.find((one) => one.type === type)
            yield* removePayload(task, event?.cursor ?? '', 'A secret.', alice)
          }
          const before = yield* countOf(task)
          assert.deepStrictEqual(yield* call(attempt, 'get_task', {}), {
            ok: true,
            task: {
              title: { text: '', trust: 'person' },
              body: { text: '', trust: 'person' },
              labels: { values: ['agent'], trust: 'person' },
              stage: 'implement',
              thread: {
                memories: [],
                files: [],
                notes: [],
                questions: [],
                followUps: [],
              },
              results: {},
              removed: { title: true, body: true, results: ['plan'] },
            },
          })
          // A call records no read for a removal.
          assert.strictEqual(yield* countOf(task), before)
        }),
      ),
  )
})

describe('post_update', () => {
  it.effect(
    'appends update.posted with its text as the agent of the attempt',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedImplement
          const from = yield* countOf(task)
          // 64 KB exactly, in characters of two bytes each.
          const longest = 'é'.repeat(32 * 1024)
          for (const text of ['Tests pass now.', longest]) {
            assert.deepStrictEqual(
              yield* call(attempt, 'post_update', { text }),
              { ok: true, message: 'The update is posted.' },
            )
          }
          assert.deepStrictEqual(yield* writtenFrom(task, from), [
            {
              type: 'update.posted',
              payload: { text: 'Tests pass now.' },
              actor: builder,
              trust: 'agent',
              run: attempt.run,
              attempt: 1,
            },
            {
              type: 'update.posted',
              payload: { text: longest },
              actor: builder,
              trust: 'agent',
              run: attempt.run,
              attempt: 1,
            },
          ])
        }),
      ),
  )

  it.effect(
    'refuses a text above 64 KB and the 201st update of a run, and appends nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedImplement
          const before = yield* countOf(task)
          // Fewer than 64 K characters, and more than 64 KB.
          const tooLong = `${'é'.repeat(32 * 1024)}a`
          assert.deepStrictEqual(
            yield* call(attempt, 'post_update', { text: tooLong }),
            {
              ok: false,
              fault: 'limit',
              message:
                'An update holds at most 64 KB of text. Shorten it, or put a long text into a file that you push.',
            },
          )
          assert.strictEqual(yield* countOf(task), before)
          for (let n = 1; n <= 200; n++) {
            yield* call(attempt, 'post_update', { text: `update ${n}` })
          }
          const full = yield* countOf(task)
          assert.strictEqual(full, before + 200)
          assert.deepStrictEqual(
            yield* call(attempt, 'post_update', { text: 'one more' }),
            {
              ok: false,
              fault: 'limit',
              message: 'A run posts at most 200 updates.',
            },
          )
          assert.strictEqual(yield* countOf(task), full)
        }),
      ),
  )
})

describe('add_artifact', () => {
  it.effect('appends artifact.added with a link and an optional title', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, attempt } = yield* claimedImplement
        const from = yield* countOf(task)
        const url = 'https://github.com/acme/api/pull/7'
        for (const args of [{ url, title: 'The pull request' }, { url }]) {
          assert.deepStrictEqual(yield* call(attempt, 'add_artifact', args), {
            ok: true,
            message: 'The artifact is attached.',
          })
        }
        assert.deepStrictEqual(yield* writtenFrom(task, from), [
          {
            type: 'artifact.added',
            payload: { title: 'The pull request', url },
            actor: builder,
            trust: 'agent',
            run: attempt.run,
            attempt: 1,
          },
          {
            type: 'artifact.added',
            payload: { url },
            actor: builder,
            trust: 'agent',
            run: attempt.run,
            attempt: 1,
          },
        ])
      }),
    ),
  )

  it.effect(
    'refuses a link that is no http or https address and the 21st artifact of a run, and appends nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedImplement
          const before = yield* countOf(task)
          for (const url of [
            'javascript:alert(1)',
            'ftp://acme.example/a',
            'https://acme.example/a b',
            'https://acme.example/"onclick',
          ]) {
            assert.deepStrictEqual(
              yield* call(attempt, 'add_artifact', { url }),
              {
                ok: false,
                fault: 'arguments',
                message:
                  'The link is no http or https address without white space, quotes, angle brackets or control characters.',
              },
            )
          }
          assert.strictEqual(yield* countOf(task), before)
          for (let n = 1; n <= 20; n++) {
            yield* call(attempt, 'add_artifact', {
              url: `https://acme.example/${n}`,
            })
          }
          const full = yield* countOf(task)
          assert.strictEqual(full, before + 20)
          assert.deepStrictEqual(
            yield* call(attempt, 'add_artifact', {
              url: 'https://acme.example/21',
            }),
            {
              ok: false,
              fault: 'limit',
              message: 'A run attaches at most 20 artifacts.',
            },
          )
          assert.strictEqual(yield* countOf(task), full)
        }),
      ),
  )
})

// The files of these tests: the digest of the bytes of a file, made of a
// number, and the sizes in bytes.
const digestOf = (n: number) => n.toString(16).padStart(64, '0')
const MB = 1024 * 1024

let attached = 0

// Calls `add_artifact` as the runner does: with the file that it read for
// the path of the agent, when it read one.
const attach = (
  of: { readonly run: string; readonly attempt: number },
  args: unknown,
  file?: { readonly digest: string; readonly size: number },
) =>
  callTool({
    run: of.run,
    attempt: of.attempt,
    id: `attach-${++attached}`,
    tool: 'add_artifact',
    arguments: args,
    ...(file === undefined ? {} : { file }),
  })

// Appends a file for each path, as the files that the stage `plan` declares:
// with no run, by the engine.
const declaredFiles = (
  task: string,
  files: ReadonlyArray<{
    readonly path: string
    readonly digest: string
    readonly size: number
  }>,
) =>
  withTask(task, ({ append }) =>
    Effect.forEach(files, (file) =>
      append({
        type: 'artifact.added',
        payload: { ...file, stage: 'plan' },
        actor: engine,
        trust: 'agent',
      }),
    ),
  )

const attachedOk = { ok: true, message: 'The artifact is attached.' } as const

describe('add_artifact with a path', () => {
  it.effect(
    'appends artifact.added with the file that the runner read, and a later file of its path names the file that it replaces',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedImplement
          const from = yield* countOf(task)
          const pdf = { digest: digestOf(1), size: 1234 }
          const video = { digest: digestOf(2), size: 100 * MB }
          const newer = { digest: digestOf(3), size: 99 }
          for (const [args, file] of [
            [{ path: 'out/report.pdf', title: 'The report' }, pdf],
            [{ path: 'out/video.mp4' }, video],
            [{ path: 'out/report.pdf' }, newer],
          ] as const) {
            assert.deepStrictEqual(
              yield* attach(attempt, args, file),
              attachedOk,
            )
          }
          const written = yield* writtenFrom(task, from)
          const [first] = (yield* readThread(yield* Database, task)).slice(from)
          const ofRun = {
            type: 'artifact.added',
            actor: builder,
            trust: 'agent',
            run: attempt.run,
            attempt: 1,
          } as const
          assert.deepStrictEqual(written, [
            {
              ...ofRun,
              payload: {
                title: 'The report',
                path: 'out/report.pdf',
                ...pdf,
                stage: 'implement',
              },
            },
            {
              ...ofRun,
              payload: { path: 'out/video.mp4', ...video, stage: 'implement' },
            },
            {
              ...ofRun,
              payload: {
                path: 'out/report.pdf',
                ...newer,
                stage: 'implement',
                replaces: first?.cursor,
              },
            },
          ])
        }),
      ),
  )

  it.effect(
    'refuses a path that breaks a rule, a path for which the runner read no file and a file above 100 MB, and appends nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedImplement
          const before = yield* countOf(task)
          const file = { digest: digestOf(1), size: 1 }
          const rules = [
            [
              ['/etc/passwd', '/'],
              'The path is relative to the workspace: it does not start with /.',
            ],
            [['..', 'out/../secret', '../out'], 'The path holds no part `..`.'],
            [['.', './out', 'out/./a'], 'The path holds no part `.`.'],
            [
              ['', 'out//a', 'out/'],
              'The path holds no empty part: no two / in a row and no / at its end.',
            ],
            [
              [
                '..\\..\\secret',
                'out\\a',
                'a\nb',
                'a\tb',
                'a\u007fb',
                'a\u0085b',
              ],
              'The path holds no \\ and no control character.',
            ],
            [
              ['C:/Users/admin/.ssh/id_rsa', 'c:', 'D:secret'],
              'The path does not start with a drive letter and a colon, such as C:.',
            ],
          ] as const
          for (const [paths, message] of rules) {
            for (const path of paths) {
              assert.deepStrictEqual(
                yield* attach(attempt, { path }, file),
                { ok: false, fault: 'arguments', message },
                path,
              )
            }
          }
          // 251 characters, and 501 bytes.
          assert.deepStrictEqual(
            yield* attach(attempt, { path: `${'é'.repeat(250)}a` }, file),
            {
              ok: false,
              fault: 'limit',
              message:
                'A path holds at most 500 bytes, counted in its UTF-8 form.',
            },
          )
          assert.deepStrictEqual(
            yield* attach(attempt, { path: 'out/missing.pdf' }),
            {
              ok: false,
              fault: 'arguments',
              message:
                'The runner read no file at the path. Name a regular file that you made in the workspace.',
            },
          )
          assert.deepStrictEqual(
            yield* attach(
              attempt,
              { path: 'out/large.bin' },
              { digest: digestOf(2), size: 100 * MB + 1 },
            ),
            {
              ok: false,
              fault: 'limit',
              message: 'One file holds at most 100 MB.',
            },
          )
          // A link and a path, and neither.
          for (const args of [
            { url: 'https://acme.example/a', path: 'out/a' },
            { title: 'A file' },
          ]) {
            assert.deepStrictEqual(yield* attach(attempt, args, file), {
              ok: false,
              fault: 'arguments',
              message:
                'add_artifact takes url, which holds a link, or path, which names a file that you made in the workspace, and an optional title',
            })
          }
          assert.strictEqual(yield* countOf(task), before)
          // 500 bytes are taken, and so are white space, quotes and a colon
          // after more than one letter or in a later part.
          for (const path of [
            'é'.repeat(250),
            `out/My "final" report's <draft>.pdf`,
            'notes/C:old.txt',
            'CD:a',
          ]) {
            assert.deepStrictEqual(
              yield* attach(attempt, { path }, file),
              attachedOk,
              path,
            )
          }
        }),
      ),
  )

  it.effect('counts a file among the artifacts of its run', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, attempt } = yield* claimedImplement
        for (let n = 1; n <= 19; n++) {
          yield* call(attempt, 'add_artifact', {
            url: `https://acme.example/${n}`,
          })
        }
        const file = { digest: digestOf(1), size: 1 }
        assert.deepStrictEqual(
          yield* attach(attempt, { path: 'a' }, file),
          attachedOk,
        )
        const full = yield* countOf(task)
        assert.deepStrictEqual(yield* attach(attempt, { path: 'b' }, file), {
          ok: false,
          fault: 'limit',
          message: 'A run attaches at most 20 artifacts.',
        })
        assert.strictEqual(yield* countOf(task), full)
      }),
    ),
  )

  it.effect(
    'refuses a new path above 200 paths of the task, and still replaces a taken path',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedImplement
          const kept = yield* declaredFiles(
            task,
            Array.from({ length: 200 }, (_, n) => ({
              path: `p${n + 1}`,
              digest: digestOf(n + 1),
              size: 1,
            })),
          )
          const file = { digest: digestOf(1000), size: 1 }
          const full = yield* countOf(task)
          assert.deepStrictEqual(
            yield* attach(attempt, { path: 'p201' }, file),
            {
              ok: false,
              fault: 'limit',
              message:
                'A task holds at most 200 paths. Put a file under a path that it holds, or pack files into one.',
            },
          )
          assert.strictEqual(yield* countOf(task), full)
          assert.deepStrictEqual(
            yield* attach(attempt, { path: 'p7' }, file),
            attachedOk,
          )
          const thread = yield* readThread(yield* Database, task)
          assert.deepInclude(thread.at(-1)?.payload, {
            path: 'p7',
            replaces: kept[6]?.cursor,
          })
        }),
      ),
  )

  it.effect(
    'refuses a file above 1 GB of the task, and counts a replaced file and each digest once, and no removed file',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedImplement
          // 1000 MB in ten files.
          const kept = yield* declaredFiles(
            task,
            Array.from({ length: 10 }, (_, n) => ({
              path: `f${n + 1}`,
              digest: digestOf(n + 1),
              size: 100 * MB,
            })),
          )
          const over = {
            ok: false,
            fault: 'limit',
            message:
              'The files of a task hold at most 1 GB together. Attach a smaller file, or ask an owner to remove a file.',
          } as const
          // The file that it would replace still counts.
          assert.deepStrictEqual(
            yield* attach(
              attempt,
              { path: 'f1' },
              { digest: digestOf(11), size: 24 * MB + 1 },
            ),
            over,
          )
          // Exactly 1 GB.
          assert.deepStrictEqual(
            yield* attach(
              attempt,
              { path: 'f1' },
              { digest: digestOf(11), size: 24 * MB },
            ),
            attachedOk,
          )
          // The same bytes under another path count once.
          assert.deepStrictEqual(
            yield* attach(
              attempt,
              { path: 'copy' },
              { digest: digestOf(2), size: 100 * MB },
            ),
            attachedOk,
          )
          const one = { digest: digestOf(12), size: 1 }
          assert.deepStrictEqual(
            yield* attach(attempt, { path: 'more' }, one),
            over,
          )
          yield* removePayload(task, kept[2]?.cursor ?? '', 'Too large.', alice)
          assert.deepStrictEqual(
            yield* attach(attempt, { path: 'more' }, one),
            attachedOk,
          )
        }),
      ),
  )

  it.effect(
    'names no file in the place of a file whose newest event was removed',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedImplement
          const cursorOfNewest = Effect.map(
            readThread(yield* Database, task),
            (thread) => thread.at(-1)?.cursor ?? '',
          )
          const payloadOfNewest = Effect.map(
            readThread(yield* Database, task),
            (thread) => thread.at(-1)?.payload,
          )
          const file = (n: number) => ({ digest: digestOf(n), size: 1 })
          yield* attach(attempt, { path: 'out/a' }, file(1))
          const first = yield* cursorOfNewest
          yield* attach(attempt, { path: 'out/a' }, file(2))
          assert.deepInclude(yield* payloadOfNewest, { replaces: first })
          yield* removePayload(task, yield* cursorOfNewest, 'Wrong.', alice)
          yield* attach(attempt, { path: 'out/a' }, file(3))
          const third = yield* payloadOfNewest
          assert.deepStrictEqual(third, {
            path: 'out/a',
            ...file(3),
            stage: 'implement',
          })
          const thirdCursor = yield* cursorOfNewest
          yield* attach(attempt, { path: 'out/a' }, file(4))
          assert.deepInclude(yield* payloadOfNewest, { replaces: thirdCursor })
        }),
      ),
  )

  it.effect(
    'refuses a file of the runner whose digest or size has another form',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedImplement
          const before = yield* countOf(task)
          for (const file of [
            { digest: 'abc', size: 1 },
            { digest: digestOf(1).toUpperCase().replace('0', 'A'), size: 1 },
            { digest: digestOf(1), size: -1 },
            { digest: digestOf(1), size: 1.5 },
          ]) {
            assert.deepInclude(
              yield* Effect.flip(attach(attempt, { path: 'a' }, file)),
              { _tag: 'RunnerInputError', input: 'file' },
              JSON.stringify(file),
            )
          }
          assert.strictEqual(yield* countOf(task), before)
        }),
      ),
  )
})

describe('add_follow_up', () => {
  const followUp = {
    key: 'flaky-login-test',
    title: 'The login test is flaky',
    reason: 'It fails one run in ten, and this task does not touch it.',
  }

  it.effect(
    'appends follow_up.added with the stage, and changes nothing else of the task',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedImplement
          const row = yield* taskRowOf(task)
          const from = yield* countOf(task)
          assert.deepStrictEqual(
            yield* call(attempt, 'add_follow_up', followUp),
            { ok: true, message: 'The follow-up is recorded.' },
          )
          assert.deepStrictEqual(yield* writtenFrom(task, from), [
            {
              type: 'follow_up.added',
              payload: { ...followUp, stage: 'implement' },
              actor: builder,
              trust: 'agent',
              run: attempt.run,
              attempt: 1,
            },
          ])
          assert.deepStrictEqual(yield* taskRowOf(task), row)
          assert.deepInclude(yield* rowOf(attempt.run), { state: 'running' })
        }),
      ),
  )

  it.effect(
    'gives a repeat of the key the first reply and appends nothing, also in a later attempt',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt: first } = yield* claimedImplement
          const reply = yield* call(first, 'add_follow_up', followUp)
          const before = yield* countOf(task)
          assert.deepStrictEqual(
            yield* call(first, 'add_follow_up', {
              ...followUp,
              title: 'Worded anew',
            }),
            reply,
          )
          assert.strictEqual(yield* countOf(task), before)
          // The lease runs out, and a second attempt finds the same work.
          yield* passing('1 minute')
          const second = yield* claimed
          assert.strictEqual(second.attempt, 2)
          const claimedAt = yield* countOf(task)
          assert.deepStrictEqual(
            yield* call(second, 'add_follow_up', followUp),
            reply,
          )
          assert.strictEqual(yield* countOf(task), claimedAt)
        }),
      ),
  )

  it.effect(
    'refuses the 51st follow-up of a task, a key above 200 bytes, a title above 500 bytes and a payload above 2 MB, and appends nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedImplement
          const before = yield* countOf(task)
          // Fewer than 200 characters, and more than 200 bytes.
          const key = `${'é'.repeat(100)}a`
          assert.deepStrictEqual(
            yield* call(attempt, 'add_follow_up', { ...followUp, key }),
            {
              ok: false,
              fault: 'limit',
              message: 'The key of a follow-up holds at most 200 bytes.',
            },
          )
          assert.strictEqual(yield* countOf(task), before)
          // Fewer than 500 characters, and more than 500 bytes.
          const title = `${'é'.repeat(250)}a`
          assert.deepStrictEqual(
            yield* call(attempt, 'add_follow_up', {
              ...followUp,
              key: 'long-title',
              title,
            }),
            {
              ok: false,
              fault: 'limit',
              message:
                'The title of a follow-up holds at most 500 bytes. Put the rest into the reason.',
            },
          )
          assert.strictEqual(yield* countOf(task), before)
          // A text of any size reaches the tool, and one event holds 2 MB.
          assert.deepStrictEqual(
            yield* call(attempt, 'add_follow_up', {
              ...followUp,
              key: 'large',
              reason: 'a'.repeat(2 * 1024 * 1024),
            }),
            {
              ok: false,
              fault: 'limit',
              message: 'One event holds at most 2 MB. Shorten the texts.',
            },
          )
          // Text that the canonical form writes with escapes: 350 KB of
          // control characters take 2.1 MB there.
          const escaped = '\u0001'.repeat(350_000)
          for (const [tool, args] of [
            ['add_follow_up', { ...followUp, key: 'escaped', reason: escaped }],
            ['add_artifact', { url: 'https://acme.example/a', title: escaped }],
          ] as const) {
            assert.deepStrictEqual(yield* call(attempt, tool, args), {
              ok: false,
              fault: 'limit',
              message: 'One event holds at most 2 MB. Shorten the texts.',
            })
          }
          assert.strictEqual(yield* countOf(task), before)
          for (let n = 1; n <= 50; n++) {
            yield* call(attempt, 'add_follow_up', { ...followUp, key: `k${n}` })
          }
          const full = yield* countOf(task)
          assert.strictEqual(full, before + 50)
          assert.deepStrictEqual(
            yield* call(attempt, 'add_follow_up', { ...followUp, key: 'k51' }),
            {
              ok: false,
              fault: 'limit',
              message: 'A task holds at most 50 follow-ups.',
            },
          )
          // A repeat of a key that was recorded still gets its reply, also
          // with a title that is worded anew and above its limit.
          for (const worded of [followUp.title, title]) {
            assert.deepStrictEqual(
              yield* call(attempt, 'add_follow_up', {
                ...followUp,
                key: 'k1',
                title: worded,
              }),
              { ok: true, message: 'The follow-up is recorded.' },
            )
          }
          assert.strictEqual(yield* countOf(task), full)
        }),
      ),
  )
  it.effect('counts a removed follow-up for the limit of the task', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, attempt } = yield* claimedImplement
        for (let n = 1; n <= 50; n++) {
          yield* call(attempt, 'add_follow_up', { ...followUp, key: `k${n}` })
        }
        const first = (yield* readThread(yield* Database, task)).find(
          ({ type }) => type === 'follow_up.added',
        )
        yield* removePayload(task, first?.cursor ?? '', 'A secret.', alice)
        const before = yield* countOf(task)
        // The key of the removed one is free, and the task is still full.
        for (const key of ['k1', 'k51']) {
          assert.deepStrictEqual(
            yield* call(attempt, 'add_follow_up', { ...followUp, key }),
            {
              ok: false,
              fault: 'limit',
              message: 'A task holds at most 50 follow-ups.',
            },
          )
        }
        assert.strictEqual(yield* countOf(task), before)
      }),
    ),
  )
})

describe('remember', () => {
  const recorded = { ok: true, message: 'The memory is recorded.' } as const
  const replaced = {
    ok: true,
    message:
      'The memory is recorded in the place of the one before it under this key.',
  } as const

  // The `memory.recorded` events of a task, with their cursors.
  const memoriesOf = (task: string) =>
    Effect.gen(function* () {
      const events = yield* readThread(yield* Database, task)
      return events.filter(({ type }) => type === 'memory.recorded')
    })

  it.effect(
    'appends memory.recorded with the stage, the run and the attempt, and a later memory under the key names the one before it, from any stage and attempt',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt: plan } = yield* claimedPlan
          const from = yield* countOf(task)
          const command = 'Run the tests with `npm test -- --run`.'
          assert.deepStrictEqual(
            yield* call(plan, 'remember', { key: 'tests', text: command }),
            recorded,
          )
          assert.deepStrictEqual(yield* writtenFrom(task, from), [
            {
              type: 'memory.recorded',
              payload: { key: 'tests', text: command, stage: 'plan' },
              actor: planner,
              trust: 'agent',
              run: plan.run,
              attempt: 1,
            },
          ])
          yield* submit(plan, { plan: 'Add GET /health.' })
          yield* report(plan, { state: 'succeeded' })
          const first = yield* claimed
          const flag = 'The tests need `--run`, or they never end.'
          assert.deepStrictEqual(
            yield* call(
              first,
              'remember',
              { key: 'tests', text: flag },
              'replace-1',
            ),
            replaced,
          )
          // A repeat of the call by its id gets the kept reply and appends
          // nothing.
          const repeated = yield* countOf(task)
          assert.deepStrictEqual(
            yield* call(
              first,
              'remember',
              { key: 'tests', text: flag },
              'replace-1',
            ),
            replaced,
          )
          assert.strictEqual(yield* countOf(task), repeated)
          // A second call with the same key and text is a new memory.
          assert.deepStrictEqual(
            yield* call(first, 'remember', { key: 'tests', text: flag }),
            replaced,
          )
          assert.deepStrictEqual(
            yield* call(first, 'remember', { key: 'port', text: '8080' }),
            recorded,
          )
          // The lease runs out, and a second attempt replaces the newest.
          yield* passing('1 minute')
          const second = yield* claimed
          assert.strictEqual(second.attempt, 2)
          assert.deepStrictEqual(
            yield* call(second, 'remember', {
              key: 'tests',
              text: 'Use vitest.',
            }),
            replaced,
          )
          const memories = yield* memoriesOf(task)
          assert.deepStrictEqual(
            memories.map(({ payload, run, attempt }) => ({
              payload,
              run,
              attempt,
            })),
            [
              {
                payload: { key: 'tests', text: command, stage: 'plan' },
                run: plan.run,
                attempt: 1,
              },
              {
                payload: {
                  key: 'tests',
                  text: flag,
                  stage: 'implement',
                  replaces: memories[0]?.cursor,
                },
                run: first.run,
                attempt: 1,
              },
              {
                payload: {
                  key: 'tests',
                  text: flag,
                  stage: 'implement',
                  replaces: memories[1]?.cursor,
                },
                run: first.run,
                attempt: 1,
              },
              {
                payload: { key: 'port', text: '8080', stage: 'implement' },
                run: first.run,
                attempt: 1,
              },
              {
                payload: {
                  key: 'tests',
                  text: 'Use vitest.',
                  stage: 'implement',
                  replaces: memories[2]?.cursor,
                },
                run: second.run,
                attempt: 2,
              },
            ],
          )
          assert.deepInclude(memories[4], { actor: builder, trust: 'agent' })
        }),
      ),
  )

  it.effect(
    'names no memory after the removal of the one that held the key, so an older text does not come back',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedImplement
          for (const text of ['oldest', 'older', 'leaked']) {
            yield* call(attempt, 'remember', { key: 'token', text })
          }
          const newest = (yield* memoriesOf(task)).at(-1)
          yield* removePayload(task, newest?.cursor ?? '', 'A secret.', alice)
          // The removal is removed too, and its event keeps what it replaced.
          const removal = (yield* readThread(yield* Database, task)).at(-1)
          yield* removePayload(
            task,
            removal?.cursor ?? '',
            'Its reason.',
            alice,
          )
          assert.deepStrictEqual(
            yield* call(attempt, 'remember', { key: 'token', text: 'new' }),
            recorded,
          )
          const memories = yield* memoriesOf(task)
          assert.deepStrictEqual(memories.at(-1)?.payload, {
            key: 'token',
            text: 'new',
            stage: 'implement',
          })
        }),
      ),
  )

  it.effect(
    'refuses a key above 200 bytes, a text above 2 KB and a 51st key of a task, and still replaces a taken key',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedImplement
          const before = yield* countOf(task)
          // Fewer characters than bytes: 201 bytes, and 2 KB and one byte.
          const refusals = [
            [
              { key: `${'é'.repeat(100)}a`, text: 'x' },
              'The key of a memory holds at most 200 bytes.',
            ],
            [
              { key: 'long', text: `${'é'.repeat(1024)}a` },
              'A memory holds at most 2 KB of text. Shorten it.',
            ],
          ] as const
          for (const [args, message] of refusals) {
            assert.deepStrictEqual(yield* call(attempt, 'remember', args), {
              ok: false,
              fault: 'limit',
              message,
            })
          }
          assert.strictEqual(yield* countOf(task), before)
          // A key and a text at their limits are taken.
          assert.deepStrictEqual(
            yield* call(attempt, 'remember', {
              key: 'é'.repeat(100),
              text: 'é'.repeat(1024),
            }),
            recorded,
          )
          for (let n = 2; n <= 50; n++) {
            yield* call(attempt, 'remember', { key: `k${n}`, text: 'x' })
          }
          const full = yield* countOf(task)
          assert.strictEqual(full, before + 50)
          assert.deepStrictEqual(
            yield* call(attempt, 'remember', { key: 'k51', text: 'x' }),
            {
              ok: false,
              fault: 'limit',
              message:
                'A task holds at most 50 keys of memories. Replace the memory of a key that is taken.',
            },
          )
          assert.strictEqual(yield* countOf(task), full)
          assert.deepStrictEqual(
            yield* call(attempt, 'remember', { key: 'k2', text: 'y' }),
            replaced,
          )
        }),
      ),
  )

  it.effect(
    'refuses the 101st memory of a run over its attempts, and counts a removed memory among the keys of the task',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt: first } = yield* claimedImplement
          for (let n = 1; n <= 50; n++) {
            yield* call(first, 'remember', { key: `k${n}`, text: 'x' })
          }
          // The memory of k1 is replaced and the replacement removed, and the
          // memory of k2 is removed: their keys are free, and the task still
          // holds 50 keys.
          yield* call(first, 'remember', { key: 'k1', text: 'y' })
          const memories = yield* memoriesOf(task)
          for (const removed of [memories.at(-1), memories[1]]) {
            yield* removePayload(
              task,
              removed?.cursor ?? '',
              'A secret.',
              alice,
            )
          }
          const before = yield* countOf(task)
          for (const key of ['k1', 'k2', 'k51']) {
            assert.deepStrictEqual(
              yield* call(first, 'remember', { key, text: 'z' }),
              {
                ok: false,
                fault: 'limit',
                message:
                  'A task holds at most 50 keys of memories. Replace the memory of a key that is taken.',
              },
            )
          }
          assert.strictEqual(yield* countOf(task), before)
          // The lease runs out, and the second attempt records the rest of
          // the 100 of the run.
          yield* passing('1 minute')
          const second = yield* claimed
          assert.strictEqual(second.attempt, 2)
          for (let n = 52; n <= 100; n++) {
            assert.deepStrictEqual(
              yield* call(second, 'remember', { key: 'k3', text: `${n}` }),
              replaced,
            )
          }
          const full = yield* countOf(task)
          assert.deepStrictEqual(
            yield* call(second, 'remember', { key: 'k3', text: 'one more' }),
            {
              ok: false,
              fault: 'limit',
              message: 'A run records at most 100 memories.',
            },
          )
          assert.strictEqual(yield* countOf(task), full)
        }),
      ),
  )
})

describe('the engine tools', () => {
  it.effect(
    'refuse arguments that do not fit, append nothing and keep nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt } = yield* claimedImplement
          const before = yield* countOf(task)
          const cases = [
            {
              tool: 'get_task',
              wrong: [
                undefined,
                [],
                { stage: 'plan' },
                { files: {} },
                { files: { after: 1 } },
              ],
              message:
                'get_task takes {} or a continuation cursor in files.after',
            },
            {
              tool: 'post_update',
              wrong: [{}, { text: 7 }, { text: 'x', more: 1 }],
              message:
                'post_update takes one argument, text, which holds the update',
            },
            {
              tool: 'add_artifact',
              wrong: [
                {},
                { url: 7 },
                { url: 'https://a.example', title: 1 },
                { url: 'https://a.example', file: 'x' },
              ],
              message:
                'add_artifact takes url, which holds a link, or path, which names a file that you made in the workspace, and an optional title',
            },
            {
              tool: 'add_follow_up',
              wrong: [
                {},
                { key: 'k', title: 't' },
                { key: '', title: 't', reason: 'r' },
                { key: 'k', title: 't', reason: 'r', stage: 'plan' },
                { key: 'k', title: 'a\u0000b' },
              ],
              message:
                'add_follow_up takes key, title and reason, each a text, and the key is not empty',
            },
            {
              tool: 'remember',
              wrong: [
                {},
                { key: 'k' },
                { key: '', text: 't' },
                { key: 'k', text: '' },
                { key: 'k', text: 't', stage: 'plan' },
              ],
              message:
                'remember takes key and text, each a text that is not empty',
            },
          ]
          for (const { tool, wrong, message } of cases) {
            for (const args of wrong) {
              assert.deepStrictEqual(
                yield* call(attempt, tool, args, `wrong-${tool}`),
                { ok: false, fault: 'arguments', message },
              )
            }
          }
          assert.strictEqual(yield* countOf(task), before)
        }),
      ),
  )

  it.effect('keep the reply of a call that appended under its id', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, attempt } = yield* claimedImplement
        const reply = yield* call(
          attempt,
          'post_update',
          { text: 'first' },
          'update-1',
        )
        const before = yield* countOf(task)
        assert.deepStrictEqual(
          yield* call(attempt, 'post_update', { text: 'other' }, 'update-1'),
          reply,
        )
        assert.strictEqual(yield* countOf(task), before)
      }),
    ),
  )

  it.effect('refuse every call of an action run', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        yield* createTask(newTask(project, { start: 'triage' }))
        const attempt = yield* claimed
        assert.deepStrictEqual(
          yield* call(attempt, 'post_update', { text: 'x' }),
          {
            ok: false,
            fault: 'unknown_tool',
            message: 'an action run calls no engine tool',
          },
        )
      }),
    ),
  )
})
