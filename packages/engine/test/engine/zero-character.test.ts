import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { decideGate, signalGate } from '../../src/engine/answer.ts'
import { armActions, runAction } from '../../src/engine/background.ts'
import { commentTask } from '../../src/engine/comment.ts'
import { createTask } from '../../src/engine/create.ts'
import { foldTask, inspectUsage } from '../../src/engine/fold.ts'
import { readGate } from '../../src/engine/gates.ts'
import {
  conditionReads,
  currentResult,
  inspectTask,
  observeTask,
  recentTasks,
} from '../../src/engine/inspection.ts'
import { cancelTask, moveTask, raiseBudget } from '../../src/engine/move.ts'
import { answerQuestion, skipQuestion } from '../../src/engine/questions.ts'
import { redirectTask } from '../../src/engine/redirect.ts'
import { handInResult, retryTask } from '../../src/engine/retry.ts'
import { readSteering } from '../../src/engine/steering.ts'
import { walkTask } from '../../src/engine/walk.ts'
import { Admission } from '../../src/runs/admission.ts'
import { appendEvents } from '../../src/runs/append.ts'
import { confirmOver } from '../../src/runs/confirm.ts'
import { giveBack } from '../../src/runs/give-back.ts'
import { heartbeat } from '../../src/runs/heartbeat.ts'
import { runnerGone } from '../../src/runs/leases.ts'
import { pauseAttempt } from '../../src/runs/pause.ts'
import {
  acceptExecutionRisk,
  executionRecovery,
  inspectExecution,
  inspectionDelay,
} from '../../src/runs/recovery.ts'
import { callTool } from '../../src/runs/tool-call.ts'
import { readContent } from '../../src/store/content.ts'
import { Database } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import { removePayload } from '../../src/store/removal.ts'
import { activeDefinition, applyDefinition } from '../../src/store/snapshots.ts'
import { findTask } from '../../src/store/task.ts'
import {
  readEvent,
  readFileVersions,
  readLivePage,
  readPage,
  readThread,
  threadHead,
  verifyThread,
} from '../../src/store/thread.ts'
import {
  deletedTranscripts,
  transcriptDeleted,
} from '../../src/store/transcripts.ts'
import { testTransactionClock } from '../helpers/clock.ts'
import { applyProcess, eventsOf, newTask } from '../helpers/engine.ts'
import { call, claim, claimed, report, submit } from '../helpers/runner.ts'
import { applyFiles, fixtureFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

// A text that the database refuses: it holds a zero character.
const zero = 'a\u0000b'

// Two starts: an agent stage with a result schema, and an action without one.
const process = `process:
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
    triage:
      run: npm run triage
      environment: docker-node
`

const who = { writer: 'person', actor: alice } as const
const nameless = { ...alice, name: zero }

// What a refused result holds: its errors.
interface Rejected {
  readonly errors: ReadonlyArray<{ path: string; message: string }>
}

// What an effect fails with. A test that expects a refusal fails here when
// the call went through.
const refusalOf = <R>(effect: Effect.Effect<unknown, unknown, R>) =>
  Effect.map(Effect.flip(effect), (error) => error as object)

// Why a query: a read of a thread gives one page.
const countOf = (task: string) =>
  Effect.gen(function* () {
    const [row] = yield* (yield* Database).query(
      'select count(*)::int as events from events where task = $1',
      [task],
    )
    return Number(row?.events)
  })

const tasks = Effect.gen(function* () {
  const [row] = yield* (yield* Database).query(
    'select count(*)::int as tasks from tasks',
  )
  return Number(row?.tasks)
})

describe('a zero character in text that enters the engine', () => {
  it.effect(
    'refuses a new task by the input that holds it, and creates nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(process)
          const ways = [
            ['title', { title: zero }],
            ['creationRef', { creationRef: zero }],
            ['files', { files: { uploadId: zero, entries: [] } }],
            ['body', { body: zero }],
            ['labels', { labels: ['bug', zero] }],
            ['actor', { actor: nameless }],
            ['actor', { actor: { ...alice, id: zero } }],
            ['needs', { needs: [`${zero}#1`] }],
          ] as const
          for (const [input, more] of ways) {
            const refused = yield* refusalOf(createTask(newTask(project, more)))
            assert.deepInclude(
              refused,
              { _tag: 'TaskRefusedError', input },
              input,
            )
          }
          assert.deepInclude(yield* refusalOf(createTask(newTask(zero))), {
            _tag: 'NotFoundError',
            what: 'project',
          })
          assert.strictEqual(yield* tasks, 0)
        }),
      ),
  )

  it.effect(
    'refuses a change of an owner by the input that holds it, and writes nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyFiles(yield* fixtureFiles)
          const { id: task } = yield* createTask(newTask(project))
          const before = yield* countOf(task)
          const answer = {
            task,
            gate: 'plan_approval',
            digest: 'sha256:0',
            ...who,
            board: 'api',
            shown: 'client',
          } as const
          const signal = { ...answer, gate: 'merged' } as const
          const byHand = {
            task,
            stage: 'plan',
            result: { plan: 'Add GET /health.' },
            comment: 'Found in the CI log of the branch.',
            actor: alice,
          }
          const ways = [
            ['current result', 'stage', currentResult({ task, stage: zero })],
            [
              'move',
              'comment',
              moveTask({ task, stage: 'plan', comment: zero, ...who }),
            ],
            [
              'move',
              'actor',
              moveTask({ task, stage: 'plan', ...who, actor: nameless }),
            ],
            ['cancel', 'comment', cancelTask({ task, comment: zero, ...who })],
            ['comment', 'text', commentTask({ task, text: zero, ...who })],
            [
              'comment',
              'actor',
              commentTask({
                task,
                text: 'Keep it small.',
                ...who,
                actor: nameless,
              }),
            ],
            [
              'redirect',
              'text',
              redirectTask({ run: 'run', task, text: zero, ...who }),
            ],
            [
              'redirect',
              'actor',
              redirectTask({
                run: 'run',
                task,
                text: 'Use port 8080.',
                ...who,
                actor: nameless,
              }),
            ],
            ['cancel', 'actor', cancelTask({ task, ...who, actor: nameless })],
            [
              'answer',
              'text',
              answerQuestion({ task, question: 1, text: zero, ...who }),
            ],
            [
              'answer',
              'actor',
              answerQuestion({
                task,
                question: 1,
                text: '8080.',
                ...who,
                actor: nameless,
              }),
            ],
            [
              'skip',
              'actor',
              skipQuestion({ task, question: 1, ...who, actor: nameless }),
            ],
            [
              'raise',
              'comment',
              raiseBudget({
                task,
                durationMs: 99_000_000,
                comment: zero,
                ...who,
              }),
            ],
            [
              'raise',
              'actor',
              raiseBudget({
                task,
                durationMs: 99_000_000,
                ...who,
                actor: nameless,
              }),
            ],
            ['arm', 'comment', armActions({ task, comment: zero, ...who })],
            ['arm', 'actor', armActions({ task, ...who, actor: nameless })],
            ['retry', 'failure', retryTask({ task, failure: zero, ...who })],
            [
              'retry',
              'comment',
              retryTask({ task, failure: '1', comment: zero, ...who }),
            ],
            [
              'retry',
              'actor',
              retryTask({ task, failure: '1', ...who, actor: nameless }),
            ],
            ['by hand', 'comment', handInResult({ ...byHand, comment: zero })],
            ['by hand', 'actor', handInResult({ ...byHand, actor: nameless })],
            [
              'decide',
              'digest',
              decideGate({ ...answer, digest: zero, decision: 'approved' }),
            ],
            [
              'decide',
              'note',
              decideGate({ ...answer, decision: 'approved', note: zero }),
            ],
            [
              'decide',
              'actor',
              decideGate({ ...answer, actor: nameless, decision: 'approved' }),
            ],
            [
              'signal',
              'digest',
              signalGate({ ...signal, digest: zero, payload: {} }),
            ],
            [
              'signal',
              'payload',
              signalGate({ ...signal, payload: { merged: true, by: [zero] } }),
            ],
            [
              'signal',
              'payload',
              signalGate({ ...signal, payload: { merged: true, [zero]: 1 } }),
            ],
          ] as const
          for (const [way, input, change] of ways) {
            const refused = yield* refusalOf(change)
            assert.deepInclude(
              refused,
              { _tag: 'TaskRefusedError', input },
              `${way}: ${input}`,
            )
          }
          const inValue = yield* refusalOf(
            signalGate({ ...signal, payload: { merged: true, by: [zero] } }),
          )
          assert.match(
            String((inValue as Error).message),
            /the text at \/by\/0 holds a zero character/u,
          )
          assert.strictEqual(yield* countOf(task), before)
        }),
      ),
  )

  it.effect(
    'refuses a change of an owner by the same input in every state of its task',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyFiles(yield* fixtureFiles)
          const { id: task } = yield* createTask(newTask(project))
          // Each change also holds a fault that the state of the task, or
          // a check under its lock, would refuse first.
          const ways = [
            [
              'result',
              handInResult({
                task,
                stage: 'plan',
                result: { plan: zero },
                comment: 'Found in the CI log of the branch.',
                actor: alice,
              }),
            ],
            ['stage', moveTask({ task, stage: zero, ...who })],
            [
              'digest',
              signalGate({
                task,
                gate: 'no_such_gate',
                digest: zero,
                payload: {},
                ...who,
                board: 'api',
                shown: 'client',
              }),
            ],
            [
              'note',
              decideGate({
                task,
                gate: 'plan_approval',
                decision: 'approved',
                note: zero,
                writer: 'agent',
                actor: { kind: 'agent', id: 'planner' },
                board: 'api',
                shown: 'client',
              }),
            ],
          ] as const
          const refusals = Effect.forEach(ways, ([, change]) =>
            Effect.map(refusalOf(change), (refused) => {
              const { _tag, input, errors } = refused as Partial<Rejected> & {
                readonly _tag: string
                readonly input: string
              }
              return { _tag, input, paths: errors?.map(({ path }) => path) }
            }),
          )
          const expected: ReadonlyArray<object> = ways.map(([input]) => ({
            _tag: 'TaskRefusedError',
            input,
            paths: input === 'result' ? ['/plan'] : undefined,
          }))
          assert.deepStrictEqual(yield* refusals, expected, 'open')
          yield* cancelTask({ task, ...who })
          const before = yield* countOf(task)
          assert.deepStrictEqual(yield* refusals, expected, 'cancelled')
          assert.strictEqual(yield* countOf(task), before)
        }),
      ),
  )

  it.effect(
    'refuses a result by hand with the path of the text that holds it',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(process)
          const { id: task } = yield* createTask(newTask(project))
          yield* report(yield* claimed, {
            state: 'failed',
            reason: 'setup_failed',
          })
          const before = yield* countOf(task)
          const refused = yield* refusalOf(
            handInResult({
              task,
              stage: 'plan',
              result: { plan: zero },
              comment: 'Found in the CI log of the branch.',
              actor: alice,
            }),
          )
          assert.deepInclude(refused, {
            _tag: 'TaskRefusedError',
            input: 'result',
          })
          const { errors } = refused as Rejected
          assert.strictEqual(errors[0]?.path, '/plan')
          assert.match(String(errors[0]?.message), /zero character/u)
          assert.strictEqual(yield* countOf(task), before)
        }),
      ),
  )

  it.effect(
    'refuses a JSON value of an owner for the character, also when it is too large',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyFiles(yield* fixtureFiles)
          const { id: task } = yield* createTask(newTask(project))
          yield* report(yield* claimed, {
            state: 'failed',
            reason: 'setup_failed',
          })
          const before = yield* countOf(task)
          // A text that is as long as one result may be, so that the value
          // around it is too large.
          const large = 'x'.repeat(defaults.run.resultBytes)
          const signal = (text: string) =>
            refusalOf(
              signalGate({
                task,
                gate: 'merged',
                digest: 'sha256:0',
                payload: { text },
                ...who,
                board: 'api',
                shown: 'client',
              }),
            )
          const byHand = (plan: string) =>
            refusalOf(
              handInResult({
                task,
                stage: 'plan',
                result: { plan },
                comment: 'Found in the CI log of the branch.',
                actor: alice,
              }),
            )
          // Why the value alone first: it shows that the size is a fault of
          // its own, which the character then answers before.
          const payloadSize = yield* signal(large)
          assert.deepInclude(payloadSize, {
            _tag: 'TaskRefusedError',
            input: 'payload',
          })
          assert.match(String((payloadSize as Error).message), /larger than/u)
          const payloadBoth = yield* signal(`${large}${zero}`)
          assert.deepInclude(payloadBoth, {
            _tag: 'TaskRefusedError',
            input: 'payload',
          })
          assert.match(
            String((payloadBoth as Error).message),
            /the text at \/text holds a zero character/u,
          )
          const resultSize = yield* byHand(large)
          assert.deepInclude(resultSize, {
            _tag: 'TaskRefusedError',
            input: 'result',
          })
          const [size] = (resultSize as Rejected).errors
          assert.strictEqual(size?.path, '/')
          assert.match(String(size?.message), /larger than/u)
          const resultBoth = yield* byHand(`${large}${zero}`)
          assert.deepInclude(resultBoth, {
            _tag: 'TaskRefusedError',
            input: 'result',
          })
          const { errors } = resultBoth as Rejected
          assert.deepStrictEqual(
            errors.map(({ path }) => path),
            ['/plan'],
          )
          assert.match(String(errors[0]?.message), /zero character/u)
          assert.strictEqual(yield* countOf(task), before)
        }),
      ),
  )

  it.effect(
    'refuses a removal and an apply by the input that holds it, and writes nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(process)
          const { id: task } = yield* createTask(newTask(project))
          const [first] = yield* readThread(yield* Database, task)
          const cursor = first?.cursor ?? ''
          const before = yield* countOf(task)
          assert.deepInclude(
            yield* refusalOf(removePayload(task, cursor, zero, alice)),
            { _tag: 'UnstorableTextError', input: 'reason' },
          )
          assert.deepInclude(
            yield* refusalOf(
              removePayload(task, cursor, 'It held a token.', nameless),
            ),
            { _tag: 'UnstorableTextError', input: 'actor' },
          )
          assert.strictEqual(yield* countOf(task), before)
          const files = yield* fixtureFiles
          assert.deepInclude(
            yield* refusalOf(applyDefinition(files, nameless)),
            { _tag: 'UnstorableTextError', input: 'actor' },
          )
          assert.deepInclude(
            yield* refusalOf(applyDefinition(files, alice, { project: zero })),
            { _tag: 'NotFoundError', what: 'project' },
          )
          assert.deepInclude(
            yield* refusalOf(
              applyDefinition(files, alice, { subAgents: [zero] }),
            ),
            { _tag: 'UnstorableTextError', input: 'subAgents' },
          )
          const [projects] = yield* (yield* Database).query(
            'select count(*)::int as n from projects',
          )
          assert.strictEqual(projects?.n, 1)
        }),
      ),
  )

  it.effect(
    'names no task, no project and no run: each lookup answers that nothing is there',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const database = yield* Database
          const { project } = yield* applyFiles(yield* fixtureFiles)
          const { id: task } = yield* createTask(newTask(project))
          const [first] = yield* readThread(database, task)
          const of = { run: zero, attempt: 1 }
          assert.deepInclude(yield* refusalOf(recentTasks({ project: zero })), {
            _tag: 'NotFoundError',
            what: 'project',
          })
          const noTask = [
            ['inspect task', inspectTask({ task: zero })],
            ['execution recovery', executionRecovery({ task: zero })],
            ['observe task', observeTask({ task: zero })],
            ['current result', currentResult({ task: zero, stage: 'plan' })],
            ['move', moveTask({ task: zero, stage: 'plan', ...who })],
            ['cancel', cancelTask({ task: zero, ...who })],
            ['read gate', readGate({ task: zero, gate: 'plan_approval' })],
            ['inspect usage', inspectUsage({ task: zero })],
            ['read steering', readSteering({ task: zero })],
            ['walk', walkTask(zero)],
            [
              'run action',
              runAction({ task: zero, kind: 'unblock', key: 'tsk_x' }),
            ],
            ['remove', removePayload(zero, first?.cursor ?? '', 'r', alice)],
            ['read', readThread(database, zero)],
            ['head', threadHead(database, zero)],
            ['verify', verifyThread(database, zero)],
          ] as const
          for (const [way, lookup] of noTask) {
            assert.deepInclude(
              yield* refusalOf(lookup),
              { _tag: 'NotFoundError', what: 'task' },
              way,
            )
          }
          const noRun = [
            [
              'redirect',
              redirectTask({
                task,
                run: zero,
                text: 'Stop.',
                writer: 'person',
                actor: alice,
              }),
            ],
            ['inspection delay', inspectionDelay(of)],
            ['inspect', inspectExecution({ ...of, evidence: 'unknown' })],
            [
              'accept risk',
              acceptExecutionRisk({
                ...of,
                cursor: 'e1',
                note: 'Checked.',
              }),
            ],
            ['append', appendEvents({ ...of, key: 'k', events: [] })],
            ['heartbeat', heartbeat({ attempts: [{ ...of, activeMs: 1 }] })],
            ['give back', giveBack({ ...of, activeMs: 1 })],
            [
              'pause',
              pauseAttempt({ ...of, activeMs: 1, reason: 'warm_period' }),
            ],
            ['confirm', confirmOver({ ...of, activeMs: 1 })],
            ['end', report(of, { state: 'succeeded' })],
            ['tool', call(of, 'get_task', {})],
          ] as const
          for (const [way, lookup] of noRun) {
            assert.deepInclude(
              yield* refusalOf(lookup),
              { _tag: 'NotFoundError', what: 'run' },
              way,
            )
          }
          const digest = `sha256:${'0'.repeat(64)}`
          for (const lookup of [
            readContent(database, zero, digest),
            readContent(database, task, zero),
          ]) {
            assert.deepInclude(yield* refusalOf(lookup), {
              _tag: 'NotFoundError',
              what: 'content',
            })
          }
          // The key of an action names no row, as a row that is not there.
          assert.isFalse(
            yield* runAction({ task, kind: 'expire', key: zero, attempts: 0 }),
          )
          assert.isUndefined(yield* activeDefinition(database, zero))
          // It names the raw transcript of no attempt either.
          yield* transcriptDeleted(zero, 1)
          assert.deepStrictEqual(
            yield* deletedTranscripts([{ run: zero, attempt: 1 }]),
            [],
          )
        }),
      ),
  )

  it.effect(
    'names no run for a call of a runner, also inside a list, and asks the database nothing',
    () =>
      Effect.gen(function* () {
        const of = { run: zero, attempt: 1 }
        const calls = [
          ['append', appendEvents({ ...of, key: 'k', events: [] })],
          [
            'heartbeat',
            heartbeat({
              attempts: [
                { run: 'run_x', attempt: 1, activeMs: 1 },
                { ...of, activeMs: 1 },
              ],
            }),
          ],
          ['give back', giveBack({ ...of, activeMs: 1 })],
          [
            'pause',
            pauseAttempt({ ...of, activeMs: 1, reason: 'warm_period' }),
          ],
          ['confirm', confirmOver({ ...of, activeMs: 1 })],
          ['end', report(of, { state: 'succeeded' })],
        ] as const
        for (const [way, lookup] of calls) {
          assert.deepInclude(
            yield* refusalOf(lookup),
            { _tag: 'NotFoundError', what: 'run', id: zero },
            way,
          )
        }
      }).pipe(
        // A database that fails the test when a statement runs on it.
        Effect.provideService(Database, {
          query: () => Effect.die(new Error('a statement ran')),
          transaction: () => Effect.die(new Error('a transaction began')),
        }),
        Effect.provide([testTransactionClock, Admission.layer]),
      ),
  )

  it.effect(
    'names no task for a change or a read of an owner, and asks the database nothing',
    () =>
      Effect.gen(function* () {
        const answer = {
          task: zero,
          gate: 'plan_approval',
          digest: 'sha256:0',
          ...who,
          board: 'api',
          shown: 'client',
        } as const
        const noTask = [
          ['move', moveTask({ task: zero, stage: 'plan', ...who })],
          ['cancel', cancelTask({ task: zero, ...who })],
          ['raise', raiseBudget({ task: zero, durationMs: 1, ...who })],
          ['comment', commentTask({ task: zero, text: 'Keep it.', ...who })],
          [
            'answer',
            answerQuestion({ task: zero, question: 1, text: '8080.', ...who }),
          ],
          ['skip', skipQuestion({ task: zero, question: 1, ...who })],
          [
            'redirect',
            redirectTask({ run: 'run', task: zero, text: 'Stop.', ...who }),
          ],
          ['arm', armActions({ task: zero, ...who })],
          ['retry', retryTask({ task: zero, failure: '1', ...who })],
          [
            'by hand',
            handInResult({
              task: zero,
              stage: 'plan',
              result: {},
              comment: 'Found in the CI log.',
              actor: alice,
            }),
          ],
          ['decide', decideGate({ ...answer, decision: 'approved' })],
          ['signal', signalGate({ ...answer, gate: 'merged', payload: {} })],
          ['read gate', readGate({ task: zero, gate: 'plan_approval' })],
          ['inspect usage', inspectUsage({ task: zero })],
          ['read steering', readSteering({ task: zero })],
          ['walk', walkTask(zero)],
          [
            'run action',
            runAction({ task: zero, kind: 'unblock', key: 'tsk_x' }),
          ],
        ] as const
        for (const [way, lookup] of noTask) {
          assert.deepInclude(
            yield* refusalOf(lookup),
            { _tag: 'NotFoundError', what: 'task', id: zero },
            way,
          )
        }
        assert.deepInclude(
          yield* refusalOf(commentTask({ task: 'tsk_x', text: zero, ...who })),
          { _tag: 'TaskRefusedError', input: 'text' },
        )
      }).pipe(
        // A database that fails the test when a statement runs on it.
        Effect.provideService(Database, {
          query: () => Effect.die(new Error('a statement ran')),
          transaction: () => Effect.die(new Error('a transaction began')),
        }),
        Effect.provide([testTransactionClock, Admission.layer]),
      ),
  )

  it.effect(
    'refuses a claim, a batch, a tool call and an end by the input that holds it',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(process)
          const { id: task } = yield* createTask(newTask(project))
          const queued = yield* countOf(task)
          const claims = [
            ['runner', { runner: zero }],
            ['providers', { providers: ['docker', zero] }],
            ['subAgents', { subAgents: [zero] }],
            ['harnesses', { harnesses: { 'claude-code': ['1.0.0', zero] } }],
            [
              'harnesses',
              { harnesses: { 'claude-code': ['1.0.0'], [zero]: [] } },
            ],
          ] as const
          for (const [input, more] of claims) {
            assert.deepInclude(
              yield* refusalOf(claim(more)),
              { _tag: 'RunnerInputError', input },
              `claim: ${input}`,
            )
          }
          // No claim took the run.
          assert.strictEqual(yield* countOf(task), queued)

          const of = yield* claimed
          const before = yield* countOf(task)
          const message = (text: string) => ({
            type: 'agent.message',
            payload: { text },
          })
          assert.deepInclude(
            yield* refusalOf(
              appendEvents({ ...of, key: zero, events: [message('one')] }),
            ),
            { _tag: 'RunnerInputError', input: 'key' },
          )
          const inBatch = yield* refusalOf(
            appendEvents({
              ...of,
              key: 'batch-1',
              events: [message('one'), message(zero)],
            }),
          )
          assert.deepInclude(inBatch, {
            _tag: 'RunnerInputError',
            input: 'events',
            event: 1,
          })
          assert.match(
            String((inBatch as Error).message),
            /the text at \/text holds a zero character/u,
          )
          assert.deepInclude(yield* refusalOf(call(of, 'get_task', {}, zero)), {
            _tag: 'RunnerInputError',
            input: 'id',
          })
          assert.deepInclude(
            yield* refusalOf(
              callTool({
                ...of,
                id: 'call-file',
                tool: 'add_artifact',
                arguments: { path: 'out/a' },
                file: { digest: zero, size: 1 },
              }),
            ),
            { _tag: 'RunnerInputError', input: 'file' },
          )
          for (const file of [
            { path: zero, fault: 'missing' } as const,
            { path: 'out/a', digest: zero, size: 1 },
          ]) {
            assert.deepInclude(
              yield* refusalOf(
                report(of, { state: 'succeeded', files: [file] }),
              ),
              { _tag: 'RunnerInputError', input: 'outcome' },
            )
          }
          assert.strictEqual(yield* countOf(task), before)

          // A runner of that name holds nothing, so nothing ends.
          yield* runnerGone(zero)
          const [alive] = yield* heartbeat({
            attempts: [{ ...of, activeMs: 1 }],
          })
          assert.isTrue(alive?.alive)
          assert.strictEqual(yield* countOf(task), before)
        }),
      ),
  )

  it.effect(
    'refuses the reason of a failed attempt that holds it by the input reason',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(process)
          const { id: task } = yield* createTask(newTask(project))
          const of = yield* claimed
          const before = yield* countOf(task)
          assert.deepInclude(
            yield* refusalOf(report(of, { state: 'failed', reason: zero })),
            { _tag: 'RunnerInputError', input: 'reason' },
          )
          assert.strictEqual(yield* countOf(task), before)
        }),
      ),
  )

  it.effect(
    'answers a tool call with the fault arguments, names the argument and keeps no reply',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(process)
          const { id: task } = yield* createTask(newTask(project))
          const of = yield* claimed
          const before = yield* countOf(task)
          const url = 'https://github.com/acme/api/pull/7'
          const followUp = {
            key: 'flaky-login-test',
            title: 'The login test is flaky',
            reason: 'It fails one run in ten.',
          }
          const calls = [
            ['get_task', 'files.after', { files: { after: zero } }],
            ['post_update', 'text', { text: zero }],
            [
              'ask',
              'text',
              { questions: [{ text: 'Which port?' }, { text: zero }] },
            ],
            ['add_artifact', 'title', { url, title: zero }],
            ['add_artifact', 'path', { path: zero }],
            ['add_follow_up', 'key', { ...followUp, key: zero }],
            ['add_follow_up', 'title', { ...followUp, title: zero }],
            ['add_follow_up', 'reason', { ...followUp, reason: zero }],
            ['remember', 'key', { key: zero, text: 'Port 8080.' }],
            ['remember', 'text', { key: 'port', text: zero }],
          ] as const
          for (const [tool, argument, args] of calls) {
            const reply = yield* call(of, tool, args, `call-${argument}`)
            assert.deepInclude(
              reply,
              { ok: false, fault: 'arguments' },
              `${tool}: ${argument}`,
            )
            assert.match(
              'message' in reply ? reply.message : '',
              new RegExp(`${argument}\\b.* zero character`, 'u'),
            )
          }
          // A name of a tool that holds it names no tool.
          assert.deepInclude(yield* call(of, zero, {}, 'call-tool'), {
            ok: false,
            fault: 'unknown_tool',
          })
          assert.strictEqual(yield* countOf(task), before)
          // The id of a refused call is free: the same call with a text
          // that can be stored goes through.
          assert.deepInclude(
            yield* call(of, 'post_update', { text: 'Half done.' }, 'call-text'),
            { ok: true },
          )
        }),
      ),
  )

  it.effect(
    'rejects a result that holds it with a path that can be stored',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(process)
          const { id: task } = yield* createTask(newTask(project))
          const of = yield* claimed
          const inValue = yield* submit(of, { plan: zero })
          const inName = yield* submit(of, { plan: 'p', [zero]: 1 })
          assert.deepInclude(inValue, { ok: false, fault: 'result_invalid' })
          assert.deepInclude(inName, { ok: false, fault: 'result_invalid' })
          const rejected = (yield* eventsOf(task))
            .filter(({ type }) => type === 'result.rejected')
            .map(({ payload }) => (payload as Rejected).errors[0])
          assert.deepStrictEqual(
            rejected.map((error) => error?.path),
            ['/plan', '/'],
          )
          assert.match(String(rejected[0]?.message), /zero character/u)
          assert.match(String(rejected[1]?.message), /name.* zero character/u)
        }),
      ),
  )

  it.effect(
    'rejects a result with a second fault below a name that holds it, with a path that can be stored',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(process)
          const { id: task } = yield* createTask(newTask(project))
          // The canonical form refuses each before the zero character is
          // looked for: half of a character pair, and a value that nests
          // too deep.
          const deep = Array.from({ length: 70 }).reduce<unknown>(
            (inner) => [inner],
            'x',
          )
          const of = yield* claimed
          for (const result of [{ [zero]: '\ud800' }, { [zero]: deep }]) {
            assert.deepInclude(yield* submit(of, result), {
              ok: false,
              fault: 'result_invalid',
            })
          }
          const paths = (yield* eventsOf(task))
            .filter(({ type }) => type === 'result.rejected')
            .map(({ payload }) => (payload as Rejected).errors[0]?.path)
          assert.strictEqual(paths.length, 2)
          for (const path of paths) {
            assert.isTrue(path?.startsWith('/a\ufffdb'), path)
          }

          const other = yield* createTask(newTask(project, { start: 'triage' }))
          yield* report(yield* claimed, {
            state: 'succeeded',
            result: { ok: true, exit_code: 0, file: { [zero]: '\ud800' } },
          })
          const events = yield* eventsOf(other.id)
          const rejected = events.find(({ type }) => type === 'result.rejected')
            ?.payload as Rejected | undefined
          assert.strictEqual(rejected?.errors[0]?.path, '/a\ufffdb')
          assert.deepInclude(
            events.find(({ type }) => type === 'run.ended')?.payload,
            { state: 'failed', reason: 'result_invalid' },
          )
        }),
      ),
  )

  it.effect(
    'rejects the result of an action that holds it, and the run fails with result_invalid',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { project } = yield* applyProcess(process)
          const { id: task } = yield* createTask(
            newTask(project, { start: 'triage' }),
          )
          yield* report(yield* claimed, {
            state: 'succeeded',
            result: { ok: true, exit_code: 0, file: { note: zero } },
          })
          const events = yield* eventsOf(task)
          const rejected = events.find(({ type }) => type === 'result.rejected')
            ?.payload as Rejected | undefined
          assert.strictEqual(rejected?.errors[0]?.path, '/note')
          assert.deepInclude(
            events.find(({ type }) => type === 'run.ended')?.payload,
            { state: 'failed', reason: 'result_invalid' },
          )
        }),
      ),
  )

  it.effect(
    'answers a read or a change of the store before it asks the database anything',
    () => {
      // A connection and a database that fail the test when a statement
      // runs on them.
      const none = { query: () => Effect.die(new Error('a statement ran')) }
      const nothing = Database.of({
        ...none,
        transaction: () => Effect.die(new Error('a transaction began')),
      })
      return Effect.gen(function* () {
        const task = 'tsk_absent'
        const cursor = 'e1.00000000'
        const files = yield* fixtureFiles
        const digest = `sha256:${'0'.repeat(64)}`
        const refused = [
          [
            'remove: task',
            removePayload(zero, cursor, 'r', alice),
            'NotFoundError',
            { what: 'task', id: zero },
          ],
          [
            'remove: cursor',
            removePayload(task, zero, 'r', alice),
            'CursorError',
            {},
          ],
          [
            'remove: reason',
            removePayload(task, cursor, zero, alice),
            'UnstorableTextError',
            { input: 'reason' },
          ],
          [
            'remove: actor',
            removePayload(task, cursor, 'r', nameless),
            'UnstorableTextError',
            { input: 'actor' },
          ],
          [
            'apply: actor',
            applyDefinition(files, nameless),
            'UnstorableTextError',
            { input: 'actor' },
          ],
          [
            'apply: project',
            applyDefinition(files, alice, { project: zero }),
            'NotFoundError',
            { what: 'project', id: zero },
          ],
          [
            'read',
            readThread(none, zero),
            'NotFoundError',
            { what: 'task', id: zero },
          ],
          [
            'read: cursor',
            readThread(none, task, { after: zero }),
            'CursorError',
            {},
          ],
          [
            'live: cursor',
            readLivePage(nothing, task, zero),
            'CursorError',
            {},
          ],
          [
            'live: cutoff',
            readLivePage(nothing, task, undefined, zero),
            'CursorError',
            {},
          ],
          [
            'live: task',
            readLivePage(nothing, zero),
            'NotFoundError',
            { what: 'task', id: zero },
          ],
          [
            'page',
            readPage(nothing, zero, {}),
            'NotFoundError',
            { what: 'task', id: zero },
          ],
          [
            'page: cursor',
            readPage(nothing, task, { after: zero }),
            'CursorError',
            {},
          ],
          [
            'event',
            readEvent(none, zero, 'cursor'),
            'NotFoundError',
            { what: 'task', id: zero },
          ],
          ['event: cursor', readEvent(none, task, zero), 'CursorError', {}],
          [
            'condition: task',
            conditionReads(nothing, zero, 'cursor'),
            'NotFoundError',
            { what: 'task', id: zero },
          ],
          [
            'condition: cursor',
            conditionReads(nothing, task, zero),
            'CursorError',
            {},
          ],
          [
            'page: through',
            readPage(nothing, task, { through: zero }),
            'CursorError',
            {},
          ],
          [
            'resolve short task',
            findTask(none, `${zero}#1`),
            'NotFoundError',
            { what: 'task', id: `${zero}#1` },
          ],
          [
            'file versions',
            readFileVersions(none, zero, []),
            'NotFoundError',
            { what: 'task', id: zero },
          ],
          [
            'file versions: cursor',
            readFileVersions(none, task, [zero]),
            'CursorError',
            {},
          ],
          [
            'find task',
            findTask(none, zero),
            'NotFoundError',
            { what: 'task', id: zero },
          ],
          [
            'head',
            threadHead(none, zero),
            'NotFoundError',
            { what: 'task', id: zero },
          ],
          [
            'verify',
            verifyThread(none, zero),
            'NotFoundError',
            { what: 'task', id: zero },
          ],
          [
            'verify: cursor',
            verifyThread(none, task, { cursor: zero, hash: '0' }),
            'CursorError',
            {},
          ],
          [
            'content: task',
            readContent(none, zero, digest),
            'NotFoundError',
            { what: 'content', id: digest },
          ],
          [
            'content: digest',
            readContent(none, task, zero),
            'NotFoundError',
            { what: 'content', id: zero },
          ],
        ] as const
        for (const [way, call, tag, fields] of refused) {
          assert.deepInclude(
            yield* refusalOf(call),
            { _tag: tag, ...fields },
            way,
          )
        }
        assert.isUndefined(yield* activeDefinition(none, zero))
        yield* transcriptDeleted(zero, 1)
        assert.deepStrictEqual(
          yield* deletedTranscripts([{ run: zero, attempt: 1 }]),
          [],
        )
      }).pipe(
        Effect.provideService(Database, nothing),
        Effect.provide([testTransactionClock, Admission.layer]),
      )
    },
  )

  it.effect(
    'folds what it names as a task that is not there, and asks the database nothing',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const absent = yield* foldTask(yield* Database, 'tsk_absent')
          // A connection that fails the test when a statement runs on it.
          const none = {
            query: () => Effect.die(new Error('a statement ran')),
          }
          assert.deepStrictEqual(yield* foldTask(none, zero), absent)
        }),
      ),
  )
})
