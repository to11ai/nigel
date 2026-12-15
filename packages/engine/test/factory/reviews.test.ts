import { ok } from 'node:assert/strict'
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
  'independent reviews recheck security findings, then skip security after a clean report',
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
        const sensitive = suite.cases.find((c) => c.name === 'sensitive')
        assert.isDefined(sensitive)
        const { project } = yield* applyFiles(suite.files)
        const run = yield* startCase(project, sensitive)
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
            if (stage?.endsWith('_review') || stage === 'security') {
              const peer =
                stage === 'standards_review'
                  ? 'requirements.json'
                  : 'standards.json'
              return [
                ...(
                  [
                    ['read', 'references/ve.txt'],
                    ['read', 'base/unchanged.ts'],
                    ['execute', 'git grep verifyExpiry'],
                    ['edit', 'base/unchanged.ts'],
                    ['edit', 'standards.json'],
                    ['edit', 'requirements.json'],
                    ['edit', 'security.json'],
                  ] as const
                ).map(([kind, subject]) => ({
                  type: 'permission' as const,
                  id: `${kind}:${subject}`,
                  kind,
                  subject,
                  title: subject,
                  allow:
                    subject === peer
                      ? [
                          {
                            type: 'write' as const,
                            path: peer,
                            text: 'Forged report',
                          },
                        ]
                      : [],
                  deny: [],
                })),
                { type: 'call', name: 'add_artifact', args: { path: peer } },
                { type: 'call', name: 'get_task', args: {} },
                ...steps,
              ]
            }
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
        yield* untilTask(run.id, (t) => t.state === 'waiting')
        yield* run.observe()
        yield* stopped
        assert.deepStrictEqual((yield* run.observe())?.problems, [])
        const original = sensitive.outputs?.security?.[0]?.[0]?.[1]
        assert.isDefined(original)
        const clean = JSON.stringify({
          ...JSON.parse(original),
          entry: 2,
          findings: [],
        })
        const check = small.stages.check?.[0]
        ok(typeof check === 'object' && typeof check.result === 'object')
        for (const entry of [2, 3]) {
          script = stageScript(
            {
              ...small.stages,
              check: [{ exit_code: 0, result: { ...check.result, entry } }],
              security: [{ status: 'complete', summary: 'Owner verified.' }],
              check_security: [
                { exit_code: 0, result: { valid: true, pending: false } },
              ],
            },
            { ...small.outputs, security: [[['security.json', clean]]] },
          )
          yield* moveTask({
            task: run.id,
            stage: entry === 2 ? 'implement' : 'check',
            writer: 'person',
            actor: alice,
          })
          yield* stopped
        }
        const events = yield* readThread(yield* Database, run.id)
        for (const marker of [
          'Builder rationale',
          'draft.txt',
          'No rule violations',
          'The example is correct',
          'Approval boundary unclear',
          'Owner verified',
        ])
          assert.include(JSON.stringify(events), marker)
        const reviews = sessions.filter(
          (s) =>
            s.env.NIGEL_STAGE?.endsWith('_review') ||
            s.env.NIGEL_STAGE === 'security',
        )
        assert.deepStrictEqual(
          reviews.map((s) => s.env.NIGEL_STAGE),
          [
            'standards_review',
            'requirements_review',
            'security',
            'standards_review',
            'requirements_review',
            'security',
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
          assert.equal(
            env.BASE_COMMIT,
            'abcdef0123456789abcdef0123456789abcdef01',
          )
          assert.equal(
            env.HEAD_COMMIT,
            'bcdef0123456789abcdef0123456789abcdef012',
          )
          assert.equal(env.BUILD_ENTRY, env.CHECK_ENTRY)
          const decisions = events
            .filter((e) => e.run === id && e.type === 'permission.decided')
            .map((e) => (e.payload as { decision: string }).decision)
          assert.deepStrictEqual(decisions, [
            'allow',
            'allow',
            'deny',
            'deny',
            ...['standards_review', 'requirements_review', 'security'].map(
              (stage) => (stage === env.NIGEL_STAGE ? 'allow' : 'deny'),
            ),
          ])
          const reply = replies.get(id)
          assert.isDefined(reply)
          for (const text of [messages.join(''), reply]) {
            assert.include(text, 'Use approval in the example.')
            assert.include(
              text,
              env.BUILD_ENTRY === '1' ? 'SECURITY.md' : 'README.md',
            )
            assert.include(text, 'passed')
            assert.notMatch(
              text,
              /Builder rationale|draft\.txt|No rule violations|The example is correct|Approval boundary unclear|Owner verified/,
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
            ...(env.BUILD_ENTRY === '1' ? [] : ['gate.answered']),
            'check:run.ended',
            'measure:run.ended',
            ...(env.BUILD_ENTRY === '1' ? ['gate.answered'] : []),
            'evaluate:run.ended',
          ])
        }
        const verdicts = sandboxes.filter((b) =>
          b.commands.some((c) => c.env.NIGEL_STAGE === 'review_verdict'),
        )
        assert.lengthOf(verdicts, 3)
        const checks = sandboxes.filter((b) =>
          b.commands.some((c) => c.env.NIGEL_STAGE === 'check_security'),
        )
        assert.deepStrictEqual(
          checks.map((box) => {
            const folder = box.commands.at(-1)?.env.NIGEL_FILES
            return new TextDecoder().decode(
              box.files.get(`${folder}/security.json`),
            )
          }),
          [original, clean],
        )
        for (const verdict of verdicts)
          assert.isFalse(
            verdict.files.has(
              `${verdict.commands.at(-1)?.env.NIGEL_FILES}/security.json`,
            ),
          )
        for (const source of ['standards', 'requirements']) {
          const stage = `${source}_review`
          const reports = events.filter(
            (e) =>
              e.type === 'artifact.added' &&
              (e.payload as { path: string }).path === `${source}.json`,
          )
          assert.lengthOf(reports, 3)
          for (const report of reports)
            assert.deepInclude(report.payload, { stage })
          for (const [index, verdict] of verdicts.entries()) {
            const expected: string | undefined = (
              index === 0 ? sensitive : small
            ).outputs?.[stage]?.[0]?.[0]?.[1]
            assert.isDefined(expected)
            assert.deepInclude(JSON.parse(expected), {
              version: 2,
              source: stage,
            })
            const folder = verdict.commands.at(-1)?.env.NIGEL_FILES
            const file = verdict.files.get(`${folder}/${source}.json`)
            assert.deepStrictEqual(file, new TextEncoder().encode(expected))
          }
        }
      }),
    ),
  20_000,
)
