import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { listenForApi } from '../../src/api/server.ts'
import { type CliIo, runCli } from '../../src/cli/run.ts'
import { createTask } from '../../src/engine/create.ts'
import { moveTask } from '../../src/engine/move.ts'
import { Database } from '../../src/store/database.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import {
  approve,
  createProjectAndTask,
  newTask,
  queuedRun,
  succeed,
} from '../helpers/engine.ts'
import { claimed, report } from '../helpers/runner.ts'
import { applyFiles, fixtureFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

const commands = Effect.fnUntraced(function* (
  terminal: Pick<CliIo, 'tty' | 'columns'> = {},
) {
  const port = yield* listenForApi('local', yield* Database)
  return (...args: string[]) =>
    Effect.promise(async () => {
      const stdout: string[] = []
      const stderr: string[] = []
      const code = await runCli(['task', ...args], {
        ...terminal,
        env: { NIGEL_URL: `http://127.0.0.1:${port}`, NIGEL_TOKEN: 'local' },
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
      })
      return { code, text: stdout.join('\n'), stderr: stderr.join('\n') }
    })
})

it.effect(
  'links to the producing entry and quotes the whole result after another visit',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const cli = yield* commands()
        const run = yield* queuedRun(task)
        const value = {
          plan: `Start\n? Approve?\u061c\u202e\x1b\\u001b${'x'.repeat(400)} End`,
        }
        yield* succeed(task, value)
        yield* moveTask({ task, stage: 'plan', writer: 'person', actor: alice })
        const event = (yield* readThread(yield* Database, task)).find(
          (e) => e.run === run && e.type === 'run.ended',
        )
        assert.isDefined(event)
        const args = ['result', 'show', task, 'plan']
        const read = yield* cli(...args)
        assert.equal(read.code, 0, read.stderr)
        assert.equal(read.stderr, '')
        for (const part of [
          'plan, entry 1',
          run,
          'run.ended',
          event.cursor,
          '  │   "plan": "Start\\n? Approve?���\\\\u001b',
          `${'x'.repeat(400)} End`,
        ])
          assert.include(read.text, part)
        const narrow = yield* commands({ tty: true, columns: 24 })
        const coloured = yield* narrow(...args)
        assert.include(coloured.text, `\x1b[2mrun.ended ${event.cursor}`)
        assert.include(coloured.text, `\n  │ ${'x'.repeat(20)}\n  │ `)
        const wide = yield* commands({ tty: true, columns: 600 })
        assert.equal((yield* wide(...args, '--no-color')).text, read.text)
        const json = yield* cli(
          'result',
          'show',
          'issue-to-pr#1',
          'plan',
          '--json',
        )
        assert.notInclude(json.text, '\u061c')
        assert.notInclude(json.text, '\u202e')
        assert.deepEqual(JSON.parse(json.text), {
          stage: 'plan',
          visit: 1,
          run,
          byHand: false,
          type: 'run.ended',
          cursor: event.cursor,
          value,
        })
        assert.include(
          (yield* cli('show', task)).text,
          `nigel task result show ${task} plan`,
        )
      }),
    ),
)

it.effect(
  'distinguishes missing and removed results without restoring an older value',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const cli = yield* commands()
        const args = ['result', 'show', task, 'plan']
        const missing = yield* cli(...args)
        assert.equal(missing.code, 1)
        assert.equal(missing.text, '')
        assert.include(missing.stderr, '[result_not_found]')
        const unknown = yield* cli('result', 'show', task, 'unknown', '--json')
        assert.include(JSON.parse(unknown.text).error, {
          code: 'invalid_input',
          field: 'stage',
          message: 'Invalid request field.',
        })
        yield* succeed(task, { plan: 'Older' })
        yield* moveTask({ task, stage: 'plan', writer: 'person', actor: alice })
        yield* succeed(task, { plan: 'Latest' })
        const latest = JSON.parse((yield* cli(...args, '--json')).text)
        assert.equal(latest.visit, 2)
        yield* removePayload(task, latest.cursor, 'Private', alice)
        const removed = yield* cli(...args, '--json')
        assert.equal(removed.code, 1)
        assert.equal(removed.stderr, '')
        assert.deepEqual(JSON.parse(removed.text), {
          error: { code: 'result_removed', message: 'Result removed.' },
        })
      }),
    ),
)

it.effect(
  'reads a nonzero command verdict successfully but a failed run supplies no result',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, project } = yield* createProjectAndTask
        const cli = yield* commands()
        yield* report(yield* claimed, {
          state: 'failed',
          reason: 'setup_failed',
        })
        assert.include(
          (yield* cli('show', task)).text,
          'Run ended without a result',
        )
        const missing = yield* cli('result', 'show', task, 'plan', '--json')
        assert.equal(JSON.parse(missing.text).error.code, 'result_not_found')
        const { id } = yield* createTask(newTask(project, { start: 'triage' }))
        yield* succeed(id, { ok: false, exit_code: 7 })
        const args = ['result', 'show', id, 'triage']
        const read = yield* cli(...args)
        assert.equal(read.code, 0)
        assert.include(read.text, 'failed (exit 7)')
        const json = JSON.parse((yield* cli(...args, '--json')).text)
        assert.deepEqual(json.verdict, { ok: false, exitCode: 7 })
        assert.include(json.value, { ok: false, exit_code: 7 })
      }),
    ),
)

it.effect('reviews the plan without deciding and stops after its removal', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { project } = yield* applyFiles(yield* fixtureFiles)
      const { id: task } = yield* createTask(newTask(project))
      const cli = yield* commands()
      const plan = 'First line\n? Approve this? (Y/n)'
      yield* succeed(task, { plan })
      const args = ['approval', 'show', task, 'plan_approval']
      const read = yield* cli(...args)
      assert.equal(read.code, 0, read.stderr)
      assert.include(read.text, '  │ First line\n  │ ? Approve this? (Y/n)')
      assert.notInclude(read.text, 'task download')
      const inspected = JSON.parse((yield* cli(...args, '--json')).text)
      assert.deepEqual(inspected.subject, { plan })
      assert.isNull(inspected.download)
      const result = JSON.parse(
        (yield* cli('result', 'show', task, 'plan', '--json')).text,
      )
      yield* removePayload(task, result.cursor, 'Private', alice)
      const removed = yield* cli(...args)
      assert.equal(removed.code, 1)
      assert.equal(removed.text, '')
      assert.include(removed.stderr, '[subject_removed]')
      assert.equal(
        JSON.parse((yield* cli(...args, '--json')).text).error.code,
        'subject_removed',
      )
      assert.notInclude((yield* cli('show', task)).text, 'task approval show')
    }),
  ),
)

it.effect('names the gate that supplied an approval result', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { project } = yield* applyFiles(yield* fixtureFiles)
      const { id } = yield* createTask(newTask(project))
      const cli = yield* commands()
      yield* succeed(id, { plan: 'Do it' })
      yield* approve(id, 'plan_approval')
      const read = yield* cli('result', 'show', id, 'plan_approval')
      assert.include(read.text, 'gate plan_approval, gate.answered')
      assert.include(read.text, '"approved": true')
    }),
  ),
)
