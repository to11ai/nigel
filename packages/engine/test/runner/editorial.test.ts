import { assert, it } from '@effect/vitest'
import { Deferred, Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { validateDefinition } from '../../src/definition/validate.ts'
import { createTask } from '../../src/engine/create.ts'
import { answerQuestion } from '../../src/engine/questions.ts'
import type { TaskView } from '../../src/engine/tools.ts'
import { ToolServer } from '../../src/runner/tools.ts'
import { readContent } from '../../src/store/content.ts'
import type { PayloadOf } from '../../src/store/event-types.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import {
  applyProcess,
  approve,
  newTask,
  withProcess,
} from '../helpers/engine.ts'
import { awaitTask, runWithFakes } from '../helpers/execution.ts'
import { marks, sessionReceipts, toolCaller } from '../helpers/mcp.ts'
import { afterIdle } from '../helpers/receipts.ts'
import { fixtureFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

const review = (producer: string) => `agent: planner
      reads: [draft]
      files: [{ approved_by: publish }]
      with: { TITLE: task.results.${producer}.text }
      result: { type: object, properties: { text: { type: string } } }`

const editorial = (factsInput: string) => `process:
  start: draft
  stages:
    draft:
      agent: planner
      prompt: Write an article.
      result: { type: object, required: [text], properties: { text: { type: string } } }
    publish:
      needs: draft
      approval: { who: owner, files: [article] }
    style:
      needs: publish
      prompt: Check style.
      ${review('draft')}
    facts:
      needs: style
      prompt: Check facts.
      ${review(factsInput)}
`

const submit = (text: string) =>
  ({ type: 'call', name: 'submit_result', args: { result: { text } } }) as const

it.effect.each(['call', 'http'] as const)(
  'two editors judge the approved article independently over %s',
  (path) =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const denied = editorial('style')
        assert.deepInclude(
          validateDefinition(
            withProcess(yield* fixtureFiles, denied),
          ).problems.map(({ code, path }) => ({ code, path })),
          { code: 'undeclared_read', path: '/process/stages/facts/with/TITLE' },
        )
        const { project } = yield* applyProcess(editorial('draft'))
        const { id: task } = yield* createTask(
          newTask(project, { title: 'Autumn issue' }),
        )
        const views: TaskView[] = []
        const receipts = yield* sessionReceipts
        const factsIdle = yield* Deferred.make<void>()
        const runner = yield* runWithFakes(
          (turn, prompt, session) => {
            if (session.env.NIGEL_STAGE === 'draft')
              return [
                { type: 'write', path: 'article', text: 'Falling leaves' },
                {
                  type: 'call',
                  name: 'add_artifact',
                  args: { path: 'article' },
                },
                {
                  type: 'call',
                  name: 'remember',
                  args: { key: 'season', text: 'September' },
                },
                submit('A walk'),
              ]
            if (turn > 1) return [submit('Private style verdict')]
            const style = session.env.NIGEL_STAGE === 'style'
            if (prompt.includes('# Earlier attempts'))
              return [submit('Dates verified')]
            return [
              { type: 'call', name: 'get_task', args: {} },
              { type: 'write', path: 'notes', text: 'Private notes' },
              { type: 'call', name: 'add_artifact', args: { path: 'notes' } },
              {
                type: 'call',
                name: 'ask',
                args: {
                  questions: [
                    { text: style ? 'Private style question' : 'Which year?' },
                  ],
                },
              },
            ]
          },
          {
            warmPeriod: 3000,
            server:
              path === 'http' ? yield* ToolServer.http : ToolServer.inProcess,
            adapter: (fake) => ({
              ...fake,
              engineTools: path,
              start: (spec) =>
                Effect.gen(function* () {
                  const invoke = yield* toolCaller(path, spec.tools)
                  const session = yield* fake.start({
                    ...spec,
                    tools: {
                      ...spec.tools,
                      call: (name, args) =>
                        Effect.tap(
                          invoke(name, args as Record<string, unknown>),
                          (reply) =>
                            Effect.sync(() => {
                              if ('task' in reply) views.push(reply.task)
                            }),
                        ),
                    },
                  })
                  const tracked = yield* receipts.track(spec, session)
                  return spec.env.NIGEL_STAGE === 'facts' &&
                    spec.env.NIGEL_ATTEMPT === '1'
                    ? {
                        ...tracked,
                        events: afterIdle(tracked.events, factsIdle),
                      }
                    : tracked
                }),
            }),
          },
        )
        const { sessions, sandboxes, claimStage, tickClaim } = runner
        yield* (yield* receipts.next).receipt(1)
        yield* awaitTask(task, (t) => t.stage === 'publish')
        yield* approve(task, 'publish')
        yield* claimStage(task, 'style')
        const styleSession = yield* receipts.next
        yield* styleSession.receipt(1)
        const answer = (question: number, text: string) =>
          answerQuestion({
            task,
            question,
            text,
            actor: alice,
            writer: 'person',
          })
        yield* awaitTask(task, (t) => t.questions[1]?.state === 'open')
        // Why: the draft can still have a heartbeat in flight when style starts.
        const previous = runner.beats.at(-1)
        if (previous) yield* previous.settled
        yield* answer(1, 'Private style answer')
        yield* TestClock.adjust('1 second')
        yield* styleSession.receipt(2)
        yield* claimStage(task, 'facts')
        yield* (yield* receipts.next).receipt(1)
        yield* Deferred.await(factsIdle)
        const facts = sessions[2]?.env.NIGEL_RUN_ID
        assert.isDefined(facts)
        yield* TestClock.adjust(2999)
        assert.isFalse(sessions[2]?.ended)
        yield* TestClock.adjust(1)
        yield* awaitTask(
          task,
          (t) =>
            t.runs[facts]?.attempt === 1 && t.runs[facts]?.state === 'paused',
        )
        yield* answer(2, '2025')
        const resumed = yield* awaitTask(task, (t) => {
          const run = t.runs[facts]
          return (
            run?.attempt === 2 || (run?.attempt === 1 && run.state === 'queued')
          )
        })
        if (resumed.runs[facts]?.attempt === 1) yield* tickClaim
        yield* (yield* receipts.next).receipt(1)
        yield* awaitTask(task, (t) => t.state === 'finished')
        assert.strictEqual(sessions[3]?.env.NIGEL_RUN_ID, facts)
        assert.strictEqual(sessions[3]?.env.NIGEL_ATTEMPT, '2')
        assert.deepStrictEqual(
          sessions.map((s) => s.env.NIGEL_STAGE),
          ['draft', 'style', 'facts', 'facts'],
        )
        assert.include(sessions[1]?.messages[1], 'Private style answer')
        assert.include(sessions[3]?.messages[0], 'Which year?')
        assert.include(sessions[3]?.messages[0], '2025')
        for (const [i, session] of sessions.entries()) {
          if (!i) continue
          assert.strictEqual(session.env.TITLE, 'A walk')
          assert.include(session.messages[0], 'September')
          assert.notInclude(session.messages[0], 'Private')
          assert.notInclude(JSON.stringify(session.env), 'Private')
          const folder = session.env.NIGEL_FILES
          assert.deepStrictEqual(
            sandboxes[i]?.files.get(`${folder}/article`),
            new TextEncoder().encode('Falling leaves'),
          )
          assert.isFalse(sandboxes[i]?.files.has(`${folder}/notes`))
        }
        assert.lengthOf(views, 2)
        for (const view of views) {
          assert.deepStrictEqual(Object.keys(view.results), ['draft'])
          assert.notInclude(JSON.stringify(view), 'Private')
          const value = view.results.draft?.value
          if (typeof value !== 'string')
            return assert.fail('expected marked text')
          assert.strictEqual(value, marks(value)('{"text":"A walk"}'))
          assert.deepStrictEqual(
            view.thread.files.map((f) => f.stage),
            ['draft'],
          )
        }
        const events = yield* readThread(app, task)
        assert.include(JSON.stringify(events), 'Private style verdict')
        assert.deepInclude(
          events.find((e) => e.type === 'steering.delivered')?.payload,
          { messages: [{ id: 1, kind: 'answers', way: 'next_turn' }] },
        )
        const memory = events.find((e) => e.type === 'memory.recorded')
        assert.isDefined(memory)
        const specs = events
          .filter((e) => e.type === 'run.spec')
          .map((e) => e.payload as PayloadOf<'run.spec'>)
        assert.lengthOf(specs, 4)
        const style = events.filter((e) => e.type === 'result.submitted')[1]
        assert.isDefined(style)
        yield* removePayload(task, memory.cursor, 'Out of date.', alice)
        for (const [i, spec] of specs.entries()) {
          if (spec.kind !== 'agent') return assert.fail('expected an agent')
          assert.notInclude(spec.events, style.cursor)
          assert.strictEqual(spec.events.includes(memory.cursor), i !== 0)
          assert.strictEqual(
            yield* Effect.isFailure(readContent(app, task, spec.prompt.digest)),
            i !== 0,
          )
        }
        assert.include(
          JSON.stringify(yield* readThread(app, task)),
          'Private style verdict',
        )
      }),
    ),
)
