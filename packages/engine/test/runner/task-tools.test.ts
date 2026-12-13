import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { commentTask } from '../../src/engine/comment.ts'
import { createTask } from '../../src/engine/create.ts'
import { engine } from '../../src/engine/enter.ts'
import { promptLimits } from '../../src/engine/prompt.ts'
import { answerQuestion } from '../../src/engine/questions.ts'
import { redirectTask } from '../../src/engine/redirect.ts'
import type { TaskView } from '../../src/engine/tools.ts'
import type { SessionSpec } from '../../src/harness/types.ts'
import { inProcess, losing } from '../../src/runner/api.ts'
import { ToolServer } from '../../src/runner/tools.ts'
import { claimRun } from '../../src/runs/claim.ts'
import { giveBack } from '../../src/runs/give-back.ts'
import { heartbeat } from '../../src/runs/heartbeat.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import { withTask } from '../../src/store/with-task.ts'
import { memoryBlobs } from '../helpers/blobs.ts'
import {
  applyProcess,
  approve,
  chain,
  createProjectAndTask,
  newTask,
  queuedRun,
} from '../helpers/engine.ts'
import { runWithFakes, untilTask } from '../helpers/execution.ts'
import { marks, toolCaller } from '../helpers/mcp.ts'
import { call, claimed, report, submit } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'

const read = Effect.fnUntraced(function* (
  invoke: Effect.Success<ReturnType<typeof toolCaller>>,
  after?: string,
) {
  const reply = yield* invoke(
    'get_task',
    after === undefined ? {} : { files: { after } },
  )
  if (!('task' in reply)) return assert.fail(JSON.stringify(reply))
  return reply.task
})

for (const path of ['call', 'http'] as const) {
  describe(path, () => {
    const start = Effect.fnUntraced(function* (
      task: string,
      options: Parameters<typeof runWithFakes>[1] = {},
      steps: Parameters<typeof runWithFakes>[0] = [{ type: 'hang' }],
    ) {
      const handles = yield* Queue.unbounded<SessionSpec>()
      const { sessions } = yield* runWithFakes(steps, {
        ...options,
        server: path === 'http' ? yield* ToolServer.http : ToolServer.inProcess,
        adapter: (fake) => ({
          ...fake,
          engineTools: path,
          start: (spec) =>
            Effect.tap(fake.start(spec), () => Queue.offer(handles, spec)),
        }),
      })
      const next = Effect.gen(function* () {
        const { tools, sandbox } = yield* Queue.take(handles)
        const invoke = yield* toolCaller(path, tools)
        yield* untilTask(task, () => !!sessions.at(-1)?.messages.length)
        return { invoke, sandbox }
      })
      return { ...(yield* next), sessions, next }
    })

    it.effect(
      'flushes the stream and repeats a masked write under one id after losing the answer',
      () =>
        withStore(({ app }) =>
          Effect.gen(function* () {
            const { task } = yield* createProjectAndTask
            const api = yield* inProcess
            const ids: string[] = []
            const overrides = yield* losing(
              {
                ...api,
                callTool: (input) =>
                  Effect.suspend(() => {
                    ids.push(input.id)
                    return api.callTool(input)
                  }),
              },
              [{ call: 'callTool', when: 'after' }],
            )
            const { invoke } = yield* start(task, { overrides }, [
              { type: 'say', text: 'First.' },
              { type: 'hang' },
            ])
            const pending = yield* Effect.forkChild(
              invoke('post_update', { text: 'setup-value and auth-value' }),
            )
            yield* untilTask(task, () => ids.length === 2)
            assert.deepStrictEqual(yield* Fiber.join(pending), {
              ok: true,
              message: 'The update is posted.',
            })
            assert.lengthOf(ids, 2)
            assert.strictEqual(ids[0], ids[1])
            const events = (yield* readThread(app, task)).filter(
              (e) => e.type === 'agent.message' || e.type === 'update.posted',
            )
            assert.deepStrictEqual(
              events.map((e) => e.type),
              ['agent.message', 'update.posted'],
            )
            assert.deepStrictEqual(events[1]?.actor, {
              kind: 'agent',
              id: 'planner',
            })
            assert.deepStrictEqual(events[1]?.payload, { text: '*** and ***' })
          }),
        ),
    )

    it.effect(
      'counts only accepted updates across attempts and keeps findings and replacement memories',
      () =>
        withStore(({ app }) =>
          Effect.gen(function* () {
            const { task } = yield* createProjectAndTask
            const run = yield* queuedRun(task)
            const api = yield* inProcess
            const updates: string[] = []
            const { invoke, next, sessions } = yield* start(
              task,
              {
                overrides: {
                  callTool: (input) =>
                    Effect.tap(api.callTool(input), (reply) =>
                      Effect.sync(() => {
                        if (input.tool === 'post_update')
                          updates.push(reply.ok ? 'posted' : reply.fault)
                      }),
                    ),
                },
              },
              [
                { type: 'wait', duration: 3000 },
                { type: 'stop', reason: 'overloaded' },
              ],
            )
            const limit = 'é'.repeat(32768)
            assert.deepInclude(
              yield* invoke('post_update', { text: `${limit}x` }),
              { ok: false, fault: 'limit' },
            )
            for (let i = 0; i < 199; i++) {
              const text = i === 0 ? limit : `Update ${i}`
              assert.isTrue((yield* invoke('post_update', { text })).ok)
            }
            const finding = {
              key: 'docs',
              title: 'Write docs',
              reason: 'Missing.',
            }
            const reply = yield* invoke('add_follow_up', finding)
            assert.isTrue(reply.ok)
            assert.deepInclude(
              yield* invoke('add_follow_up', {
                title: 'Missing key',
                reason: 'Missing.',
              }),
              { ok: false, fault: 'arguments' },
            )
            for (const args of [
              { key: '', text: 'a' },
              { key: 'port', text: '' },
            ])
              assert.deepInclude(yield* invoke('remember', args), {
                ok: false,
                fault: 'arguments',
              })
            for (const text of ['old port', 'new port'])
              assert.isTrue(
                (yield* invoke('remember', { key: 'port', text })).ok,
              )
            yield* TestClock.adjust(3000)
            yield* untilTask(task, (t) => t.runs[run]?.state === 'queued')
            yield* TestClock.adjust('11 seconds')
            yield* untilTask(task, () => sessions.length === 2)
            const { invoke: retry } = yield* next
            const prompt = sessions[1]?.messages[0] ?? ''
            assert.include(prompt, 'new port')
            assert.notInclude(prompt, 'old port')
            assert.deepStrictEqual(
              yield* retry('add_follow_up', {
                ...finding,
                title: 'Different',
                reason: 'Different.',
              }),
              reply,
            )
            assert.isTrue((yield* retry('post_update', { text: 'Last.' })).ok)
            assert.deepStrictEqual(
              yield* retry('post_update', { text: 'Too many.' }),
              {
                ok: false,
                fault: 'limit',
                message: 'A run posts at most 200 updates.',
              },
            )
            assert.deepStrictEqual(updates, [
              'limit',
              ...Array(200).fill('posted'),
              'limit',
            ])
            const events = yield* readThread(app, task)
            const posted = events.filter((e) => e.type === 'update.posted')
            assert.lengthOf(posted, 200)
            assert.deepStrictEqual(posted[0]?.payload, { text: limit })
            assert.strictEqual(posted[198]?.attempt, 1)
            assert.strictEqual(posted[199]?.attempt, 2)
            assert.deepStrictEqual(
              events
                .filter((e) => e.type === 'follow_up.added')
                .map((e) => e.payload),
              [{ ...finding, stage: 'plan' }],
            )
            const memories = events.filter((e) => e.type === 'memory.recorded')
            assert.deepStrictEqual(
              memories.map((e) => e.payload),
              [
                { key: 'port', text: 'old port', stage: 'plan' },
                {
                  key: 'port',
                  text: 'new port',
                  stage: 'plan',
                  replaces: memories[0]?.cursor,
                },
              ],
            )
          }),
        ),
      30000,
    )

    const withFiles = Effect.fnUntraced(function* (
      paths: string[],
      selectors = '',
    ) {
      const { project } = yield* applyProcess(
        chain.replace('needs: plan', `needs: plan${selectors}`),
      )
      const { id: task } = yield* createTask(newTask(project))
      const plan = yield* claimed
      const blobs = memoryBlobs()
      const digest = yield* blobs.put(task, Stream.succeed(Buffer.from('a')))
      yield* withTask(task, ({ append }) =>
        Effect.forEach(paths, (path) =>
          append({
            type: 'artifact.added',
            actor: engine,
            trust: 'agent',
            payload: { stage: 'plan', path, size: 1, digest },
          }),
        ),
      )
      yield* submit(plan, { plan: 'Build.' })
      yield* report(plan, { state: 'succeeded' })
      const { invoke, sandbox } = yield* start(task, { blobs })
      const page = Effect.fnUntraced(function* (
        expected: string[],
        after?: string,
      ) {
        const { thread } = yield* read(invoke, after)
        const first = thread.files[0]
        if (!first || !('path' in first)) return assert.fail('expected files')
        const mark = marks(first.path)
        const files = expected.map((name) =>
          paths.includes(name)
            ? ({
                path: name,
                size: 1,
                stage: 'plan',
                trust: 'agent',
                available: !name.startsWith('skip/'),
              } as const)
            : ({
                path: name,
                size: 3,
                stage: 'implement',
                trust: 'agent',
                available: false,
              } as const),
        )
        assert.deepStrictEqual(
          thread.files,
          files.map((file) => ({ ...file, path: mark(file.path) })),
        )
        const filesAfter = thread.filesAfter
        if (filesAfter === undefined) assert.notProperty(thread, 'filesAfter')
        return {
          filesAfter,
          bytes: Buffer.byteLength(JSON.stringify({ files, filesAfter })),
        }
      })
      return { task, invoke, page, sandbox }
    })

    it.effect(
      'freezes 100 claim entries and own attachments until a fresh traversal',
      () =>
        withStore(({ app }) =>
          Effect.gen(function* () {
            const paths = Array.from(
              { length: 100 },
              (_, i) => `${i % 2 ? 'keep' : 'skip'}/猫${i}`,
            )
            const { task, invoke, page, sandbox } = yield* withFiles(
              paths,
              '\n      files: ["keep/*"]',
            )
            assert.isUndefined((yield* page(paths)).filesAfter)
            const attach = Effect.fnUntraced(function* (path: string) {
              yield* sandbox.writeFile(path, Buffer.from('abc'))
              return yield* invoke('add_artifact', { path, title: 'Private' })
            })
            assert.isTrue((yield* attach('one')).ok)
            const { filesAfter: after } = yield* page(paths)
            if (!after) return assert.fail('expected a cursor')
            assert.isTrue((yield* attach('two')).ok)
            const before = yield* readThread(app, task)
            assert.isUndefined((yield* page(['one'], after)).filesAfter)
            const fresh = yield* page(paths)
            assert.isDefined(fresh.filesAfter)
            assert.isUndefined(
              (yield* page(['one', 'two'], fresh.filesAfter)).filesAfter,
            )
            for (const args of [
              { extra: 1 },
              { files: { after: '' } },
              { files: { after: `${after}x` } },
              { files: { after, extra: 1 } },
              { files: { after }, extra: 1 },
            ]) {
              assert.deepInclude(yield* invoke('get_task', args), {
                ok: false,
                fault: 'arguments',
              })
            }
            assert.deepStrictEqual(yield* readThread(app, task), before)
            const one = before.find((e) => e.type === 'artifact.added' && e.run)
            yield* removePayload(task, one?.cursor ?? '', 'Private.', alice)
            const last = (yield* read(invoke, after)).thread
            assert.notProperty(last, 'filesAfter')
            assert.deepStrictEqual(last.files, [
              { stage: 'implement', size: 3, trust: 'agent', removed: true },
            ])
          }),
        ),
    )

    it.effect.each([0, 1])(
      'counts the cursor before marks at 64 KiB plus %i bytes',
      (extra) =>
        withStore(() =>
          Effect.gen(function* () {
            const paths = Array.from(
              { length: 61 },
              (_, i) => `${String(i).padStart(2, '0')}猫${'"'.repeat(495)}`,
            )
            paths.push(`猫${'"'.repeat(259)}${'x'.repeat(extra)}`, 'last')
            const { page } = yield* withFiles(paths)
            const { filesAfter, bytes } = yield* page(
              paths.slice(0, 62 - extra),
            )
            assert.strictEqual(bytes, extra === 0 ? 65536 : 64946)
            assert.isDefined(filesAfter)
            assert.isUndefined(
              (yield* page(paths.slice(62 - extra), filesAfter)).filesAfter,
            )
          }),
        ),
    )

    it.effect(
      'returns a shortened result whole but omits an unseen update of the same run',
      () =>
        withStore(() =>
          Effect.gen(function* () {
            const { task } = yield* createProjectAndTask
            const plan = yield* claimed
            const result = { plan: `${'x'.repeat(12000)}Last line.` }
            yield* submit(plan, result)
            yield* report(plan, { state: 'succeeded' })
            const first = yield* claimed
            assert.isTrue(
              (yield* call(first, 'post_update', { text: 'Unseen.' })).ok,
            )
            yield* giveBack({
              run: first.run,
              attempt: first.attempt,
              activeMs: 0,
            })
            const context =
              yield* Effect.context<
                Effect.Services<ReturnType<typeof claimRun>>
              >()
            const { invoke, sessions } = yield* start(task, {
              overrides: {
                claim: (input) =>
                  Effect.provideContext(
                    claimRun(input, {
                      prompt: { ...promptLimits, chars: 8000 },
                    }),
                    context,
                  ),
              },
            })
            const prompt = sessions[0]?.messages[0] ?? ''
            assert.include(
              prompt,
              '(1 older update of this stage was left out)',
            )
            assert.notInclude(prompt, 'Unseen.')
            assert.notInclude(prompt, 'Last line.')
            const view = yield* read(invoke)
            assert.deepStrictEqual(view.thread.notes, [])
            assert.strictEqual(view.title.text, 'Add a health check')
            const value = view.results.plan?.value
            if (typeof value !== 'string')
              return assert.fail('expected a marked result')
            assert.strictEqual(value, marks(value)(JSON.stringify(result)))
          }),
        ),
    )

    it.effect(
      'marks only lower-trust texts once and reads the full task without writing',
      () =>
        withStore(({ app }) =>
          Effect.gen(function* () {
            const { project } = yield* applyProcess(
              chain.replace(
                '    implement:\n      needs: plan',
                `    review:
      needs: plan
      approval: { who: approver, timeout: 72h }
    implement:
      needs: review`,
              ),
            )
            const { id: task } = yield* createTask(
              newTask(project, { writer: 'unknown' }),
            )
            const by = { task, actor: alice, writer: 'person' } as const
            const plan = yield* claimed
            yield* redirectTask({ ...by, text: 'Use HTTPS.' })
            const beat = { run: plan.run, attempt: 1, activeMs: 0 }
            yield* heartbeat({ attempts: [beat] })
            yield* heartbeat({
              attempts: [{ ...beat, confirmed: [{ id: 1, way: 'next_turn' }] }],
            })
            yield* call(plan, 'post_update', { text: 'Other stage.' })
            yield* call(plan, 'ask', { questions: [{ text: 'Port?' }] })
            yield* answerQuestion({ ...by, question: 1, text: '8080' })
            yield* commentTask({
              ...by,
              writer: 'unknown',
              text: 'Check route.',
            })
            const result = { plan: 'Build.' }
            yield* submit(plan, result)
            yield* report(plan, { state: 'succeeded' })
            yield* approve(task, 'review', 'Looks good.')
            const api = yield* inProcess
            const raw: TaskView[] = []
            const { invoke } = yield* start(task, {
              overrides: {
                callTool: (input) =>
                  Effect.tap(api.callTool(input), (reply) =>
                    Effect.sync(() => {
                      if ('task' in reply) raw.push(reply.task)
                    }),
                  ),
              },
            })
            yield* invoke('post_update', { text: 'Started.' })
            yield* invoke('remember', { key: 'host', text: 'example.org' })
            yield* invoke('add_follow_up', {
              key: 'docs',
              title: 'Write docs',
              reason: 'Private.',
            })
            const before = yield* readThread(app, task)
            const view = yield* read(invoke)
            const mark = marks(view.title.text)
            assert.notInclude(JSON.stringify(raw[0]), '<data')
            assert.deepStrictEqual(raw[0]?.results.plan?.value, result)
            const person = (text: string) =>
              ({ text, trust: 'person' }) as const
            const agent = (text: string) =>
              ({ text: mark(text), trust: 'agent' }) as const
            const external = (text: string) =>
              ({ text: mark(text, 'external'), trust: 'external' }) as const
            const review = {
              trust: 'person',
              value: { approved: true, rejected: false },
            } as const
            assert.deepStrictEqual(view, {
              title: external('Add a health check'),
              body: external('GET /health answers 200.'),
              labels: {
                values: [mark('agent', 'external')],
                trust: 'external',
              },
              stage: 'implement',
              results: {
                plan: { value: mark(JSON.stringify(result)), trust: 'agent' },
                review,
              },
              removed: { title: false, body: false, results: [] },
              thread: {
                files: [],
                memories: [
                  {
                    stage: 'implement',
                    key: mark('host'),
                    ...agent('example.org'),
                  },
                ],
                notes: [
                  person('Redirect from alice:'),
                  person('Use HTTPS.'),
                  external('Comment from alice:'),
                  external('Check route.'),
                  person('alice approved the gate review with a note:'),
                  person('Looks good.'),
                  person('Update from builder:'),
                  agent('Started.'),
                ],
                questions: [
                  person('Question 1:'),
                  agent('Port?'),
                  person('Answer from alice:'),
                  person('8080'),
                ],
                followUps: [
                  person('Follow-up from implement:'),
                  agent('docs: Write docs'),
                ],
              },
            })
            assert.notStrictEqual(
              (yield* read(invoke)).title.text,
              view.title.text,
            )
            assert.deepStrictEqual(yield* readThread(app, task), before)
            for (const type of [
              'comment.added',
              'memory.recorded',
              'run.ended',
              'task.created',
            ]) {
              yield* removePayload(
                task,
                before.find((e) => e.type === type)?.cursor ?? '',
                'Private.',
                alice,
              )
            }
            const removed = yield* read(invoke)
            assert.deepStrictEqual(removed.removed, {
              title: true,
              body: true,
              results: ['plan'],
            })
            assert.deepStrictEqual(removed.results, { review })
            assert.deepStrictEqual(removed.thread.memories, [
              { stage: 'implement', trust: 'agent', removed: true },
            ])
            assert.strictEqual(
              removed.thread.notes[2]?.text,
              marks(removed.thread.notes[2]?.text ?? '')(
                '(a comment from alice was removed)',
                'external',
              ),
            )
          }),
        ),
    )
  })
}
