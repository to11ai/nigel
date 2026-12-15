import { resolve } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { stageScript, startCase } from '../../src/cases/agent.ts'
import { checkSuite } from '../../src/definition/cases.ts'
import { moveTask } from '../../src/engine/move.ts'
import { Database } from '../../src/store/database.ts'
import { readThread } from '../../src/store/thread.ts'
import { runWithFakes, untilTask } from '../helpers/execution.ts'
import { applyFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

it.effect(
  'both reviewers see the issue and verified facts but no private work, even on re-entry',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const root = resolve(import.meta.dirname, '../../../..')
        const { suite, problems } = yield* checkSuite(resolve(root, '.nigel'), {
          root,
        })
        assert.isDefined(suite, JSON.stringify(problems))
        const small = suite.cases.find((c) => c.name === 'small')
        assert.isDefined(small)
        const { project } = yield* applyFiles(suite.files)
        const run = yield* startCase(project, small)
        const replies = new Map<string, string>()
        let script = { script: run.script, answer: run.answer }
        const { sessions, sandboxes } = yield* runWithFakes(
          (turn, message, session) => {
            const steps = script.script(turn, message, session)
            const stage = session.env.NIGEL_STAGE
            if (stage === 'implement')
              return [
                {
                  type: 'call',
                  name: 'post_update',
                  args: { text: 'Builder rationale' },
                },
                { type: 'write', path: 'draft.txt', text: 'Private draft' },
                {
                  type: 'call',
                  name: 'add_artifact',
                  args: { path: 'draft.txt' },
                },
                ...steps,
              ]
            if (stage?.endsWith('_review'))
              return [{ type: 'call', name: 'get_task', args: {} }, ...steps]
            return steps
          },
          {
            provider: (fake) => ({ ...fake, name: 'local' }),
            secrets: [
              ['ANTHROPIC_API_KEY', 'auth-value'],
              ['FACTORY_PUSH_TOKEN', 'push-value'],
            ],
            answer: (_, command) => script.answer(command),
            overrides: {
              callTool: (input) =>
                Effect.tap(run.form.callTool(input), (reply) =>
                  Effect.sync(() => {
                    if (input.tool === 'get_task')
                      replies.set(input.run, JSON.stringify(reply))
                  }),
                ),
            },
          },
        )
        const stopped = untilTask(run.id, (t) => t.state === 'needs_decision')
        yield* stopped
        script = stageScript(small.stages, small.outputs)
        yield* moveTask({
          task: run.id,
          stage: 'check',
          writer: 'person',
          actor: alice,
        })
        yield* stopped
        const events = yield* readThread(yield* Database, run.id)
        for (const marker of [
          'Builder rationale',
          'draft.txt',
          'No rule violations',
          'The example is correct',
        ])
          assert.include(JSON.stringify(events), marker)
        const reviews = sessions.filter((s) =>
          s.env.NIGEL_STAGE?.endsWith('_review'),
        )
        assert.deepStrictEqual(
          reviews.map((s) => s.env.NIGEL_STAGE),
          [
            'standards_review',
            'requirements_review',
            'standards_review',
            'requirements_review',
          ],
        )
        const boxFor = (run: string) => {
          const box = sandboxes.find((b) =>
            b.commands.some((c) => c.env.NIGEL_RUN_ID === run),
          )
          assert.isDefined(box)
          return box
        }
        for (const { messages, env } of reviews) {
          const id = env.NIGEL_RUN_ID
          assert.isDefined(id)
          const reply = replies.get(id)
          assert.isDefined(reply)
          for (const text of [messages.join(''), reply]) {
            assert.include(text, 'Use approval in the example.')
            assert.include(text, 'README.md')
            assert.include(text, 'passed')
            assert.notMatch(
              text,
              /Builder rationale|draft\.txt|No rule violations|The example is correct/,
            )
          }
          const box = boxFor(id)
          assert.isDefined(env.NIGEL_FILE_CATALOGUE)
          assert.equal(
            new TextDecoder().decode(box.files.get(env.NIGEL_FILE_CATALOGUE)),
            '[]',
          )
          assert.isFalse(
            [...box.files.keys()].some((path) =>
              path.startsWith(`${env.NIGEL_FILES}/`),
            ),
          )
          const spec = events.find((e) => e.type === 'run.spec' && e.run === id)
          assert.isDefined(spec)
          const { events: sources } = spec.payload as { events: string[] }
          const inputs = sources.map((cursor) => {
            const event = events.find((e) => e.cursor === cursor)
            assert.isDefined(event)
            if (!event.run) return event.type
            const stage = boxFor(event.run).commands.at(-1)?.env.NIGEL_STAGE
            return `${stage}:${event.type}`
          })
          assert.deepStrictEqual(inputs, [
            'task.created',
            'triage:result.submitted',
            'triage:run.ended',
            'check:run.ended',
            'measure:run.ended',
            'evaluate:run.ended',
          ])
        }
        const verdict = sandboxes.find((b) =>
          b.commands.some((c) => c.env.NIGEL_STAGE === 'review_verdict'),
        )
        assert.isDefined(verdict)
        const folder = verdict.commands.at(-1)?.env.NIGEL_FILES
        for (const source of ['standards', 'requirements']) {
          const file = verdict.files.get(`${folder}/${source}.json`)
          assert.isDefined(file)
          assert.deepInclude(JSON.parse(new TextDecoder().decode(file)), {
            version: 2,
            source: `${source}_review`,
          })
        }
      }),
    ),
  20_000,
)
