import { join } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { startCase } from '../../src/cases/agent.ts'
import { checkSuite } from '../../src/definition/cases.ts'
import { Blobs } from '../../src/runner/blobs.ts'
import { Database } from '../../src/store/database.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import { eventsOf, signal } from '../helpers/engine.ts'
import { awaitTask } from '../helpers/execution.ts'
import { fixtures } from '../helpers/fixtures.ts'
import { runPrompted } from '../helpers/mcp.ts'
import { applyFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

const edit = Effect.fnUntraced(function* (holdRelease: boolean) {
  const { suite, problems } = yield* checkSuite(join(fixtures, 'editorial'))
  assert.isDefined(suite, JSON.stringify(problems))
  const [article] = suite.cases
  assert.isDefined(article)
  const { project } = yield* applyFiles(suite.files)
  const { release, ...review } = article.gates
  const run = yield* startCase(
    project,
    holdRelease ? { ...article, gates: review } : article,
  )
  const { sandboxes, sessions, claimStage, nextPrompt } = yield* runPrompted(
    run.script,
    {
      blobs: yield* Blobs,
      overrides: run.form,
      answer: (_, command) => run.answer(command),
    },
  )
  for (const gate of ['review:1', 'review:2']) {
    yield* awaitTask(run.id, (task) => task.gates[gate] !== undefined)
    yield* run.observe()
    if (gate === 'review:1') {
      yield* claimStage(run.id, 'write', 2)
      yield* nextPrompt
    } else yield* claimStage(run.id, 'revise')
  }
  const task = yield* awaitTask(
    run.id,
    (task) => task.gates['release:1'] !== undefined,
  )
  assert.include(sessions[0]?.messages[0], 'Explain how solar panels work.')
  const env = sessions[0]?.env
  const box = sandboxes[0]
  assert.isDefined(box)
  assert.isDefined(env?.NIGEL_FILE_CATALOGUE)
  const inputs = [
    ['input/brief.txt', 'Énergie ☀\n'],
    ['1', '/etc/hosts'],
  ] as const
  assert.deepStrictEqual(
    JSON.parse(
      new TextDecoder().decode(box.files.get(env.NIGEL_FILE_CATALOGUE)),
    ),
    inputs.map(([path, text]) => ({
      path,
      size: Buffer.byteLength(text),
      stage: '@input',
      trust: 'person',
      available: true,
    })),
  )
  for (const [path, text] of inputs)
    assert.deepStrictEqual(
      box.files.get(`${env.NIGEL_FILES}/${path}`),
      new TextEncoder().encode(text),
    )
  assert.equal(task.gates['review:1']?.state, 'rejected')
  assert.equal(task.gates['review:2']?.state, 'approved')
  const drafts = (yield* readThread(yield* Database, run.id)).filter(
    (e) =>
      e.type === 'artifact.added' &&
      (e.payload as { path: string }).path === 'article.md',
  )
  assert.lengthOf(drafts, 3)
  const [first, approved, replacement] = drafts
  assert.isDefined(approved)
  assert.deepInclude(approved.payload, { replaces: first?.cursor })
  assert.deepInclude(replacement?.payload, { replaces: approved.cursor })
  const publisher = () =>
    sandboxes.find((sandbox) =>
      sandbox.commands.some(({ env }) => env.NIGEL_STAGE === 'publish'),
    )
  return { run, article, publisher, approved, claimStage }
})

it.effect(
  'publish receives only the approved draft after another revision',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { run, article, publisher, claimStage } = yield* edit(false)
        yield* run.observe()
        yield* claimStage(run.id, 'publish')
        yield* awaitTask(run.id, (task) => task.state === 'finished')
        assert.deepStrictEqual(yield* run.observe(), {
          expected: article.expect,
          actual: article.expect,
          problems: [],
        })
        const box = publisher()
        assert.isDefined(box)
        const folder = box.commands.at(-1)?.env.NIGEL_FILES
        assert.isDefined(folder)
        assert.deepStrictEqual(
          box.files.get(`${folder}/article.md`),
          new TextEncoder().encode(
            'Solar cells turn sunlight into electricity. ☀\n',
          ),
        )
        assert.isFalse(box.files.has(`${folder}/notes.txt`))
      }),
    ),
)

it.effect(
  'removing the approved draft stops publication despite the replacement',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { run, approved, publisher, claimStage } = yield* edit(true)
        yield* removePayload(
          run.id,
          approved.cursor,
          'Withdraw the article.',
          alice,
        )
        yield* signal(run.id, 'release', {})
        yield* claimStage(run.id, 'publish')
        const task = yield* awaitTask(
          run.id,
          (task) =>
            task.state === 'needs_decision' || task.state === 'finished',
        )
        assert.isUndefined(publisher())
        assert.equal(task.state, 'needs_decision')
        assert.deepStrictEqual((yield* eventsOf(run.id)).at(-1)?.payload, {
          stage: 'publish',
          reason: 'file_fault',
          files: [{ fault: 'missing', paths: ['approved_by: review'] }],
        })
      }),
    ),
)
