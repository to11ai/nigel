import { once } from 'node:events'
import { createServer } from 'node:http'
import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { listenForApi } from '../../src/api/server.ts'
import { runCli } from '../../src/cli/run.ts'
import { createTask } from '../../src/engine/create.ts'
import { moveTask } from '../../src/engine/move.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import { withTask } from '../../src/store/with-task.ts'
import {
  applyProcess,
  chain,
  createProjectAndTask,
  newTask,
  succeed,
} from '../helpers/engine.ts'
import { alice, comment, withStore } from '../helpers/store.ts'

function tail(port: number, args: string[], tty = false) {
  return Effect.promise(async () => {
    const stdout: string[] = []
    const stderr: string[] = []
    const code = await runCli(['task', 'tail', 'issue-to-pr#1', ...args], {
      env: { NIGEL_URL: `http://127.0.0.1:${port}`, NIGEL_TOKEN: 'local' },
      tty,
      ascii: true,
      columns: 48,
      stdout: (s) => stdout.push(s),
      stderr: (s) => stderr.push(s),
    })
    return { code, stdout, stderr, text: stdout.join('\n') }
  })
}

it.effect('quotes rejection reasons and attached links in default text', () =>
  withStore(({ app }) =>
    Effect.gen(function* () {
      const { task } = yield* createProjectAndTask
      yield* withTask(task, ({ append }) =>
        Effect.gen(function* () {
          yield* append({
            type: 'result.rejected',
            actor: alice,
            payload: {
              errors: [
                { path: '/plan', message: 'Missing field\n? Continue?\x1b' },
                { path: '', message: 'Expected an object' },
              ],
            },
          })
          yield* append({
            type: 'artifact.added',
            actor: alice,
            payload: { title: 'Report', url: 'https://example.org/report' },
          })
        }),
      )
      const { text } = yield* tail(yield* listenForApi('local', app), [])
      assert.include(
        text,
        '  | /plan: Missing field\n  | ? Continue?�\n  | Expected an object',
      )
      assert.include(text, '  | Report\n  | https://example.org/report')
    }),
  ),
)

it.effect(
  'counts matching events, quotes each line and streams only complete JSON events',
  () =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const port = yield* listenForApi('local', app)
        const first = yield* comment(task, 'old')
        const matches = []
        for (let i = 0; i < 20; i++) {
          matches.push(
            (yield* comment(task, `note ${i}\n? Confirm?\x1b`)).cursor,
          )
          yield* comment(task, 'future')
        }
        yield* owner.query(
          `update events set v=2 where task=$1 and payload->>'text'='future'`,
          [task],
        )
        yield* owner.query(
          `update events set actor='{"kind":"visitor","id":"hidden"}' where task=$1 and cursor=$2`,
          [task, matches[0]],
        )
        const normal = yield* tail(port, [], true)
        assert.equal(normal.code, 0)
        assert.include(normal.text, 'unknown')
        assert.notInclude(normal.text, 'hidden')
        assert.include(normal.text, 'issue-to-pr#1')
        assert.notInclude(normal.text, first.cursor)
        for (const cursor of matches) assert.include(normal.text, cursor)
        assert.lengthOf(normal.text.match(/ {2}\| \? Confirm\?�/g) ?? [], 20)
        assert.notInclude(normal.text, 'future')
        assert.include((yield* tail(port, ['--from-start'])).text, first.cursor)
        assert.notInclude(
          (yield* tail(port, ['-n', '0'])).text,
          'comment.added',
        )
        assert.include(
          (yield* tail(port, ['--raw', '--lines', '1'])).text,
          '? Confirm?\x1b',
        )
        const verbose = yield* tail(port, ['-v', '-n', '1'])
        assert.include(verbose.text, 'comment.added v2')
        assert.notInclude(verbose.text, 'future')
        const json = yield* tail(port, [
          '--json',
          '--after',
          matches.at(-1) ?? '',
        ])
        assert.lengthOf(json.stdout, 1)
        const last = JSON.parse(json.text)
        assert.equal(last.v, 2)
        assert.equal(last.payload.text, 'future')
        assert.include(verbose.text, last.cursor)
        const empty = yield* tail(port, ['--json', '--after', last.cursor])
        assert.deepEqual(empty, { code: 0, stdout: [], stderr: [], text: '' })
        const failure = yield* tail(port, ['--json', '--after', 'invalid'])
        assert.equal(failure.code, 1)
        assert.deepEqual(failure.stdout, [])
        assert.lengthOf(failure.stderr, 1)
        assert.property(JSON.parse(failure.stderr.join('')), 'error')
      }),
    ),
)

it.effect(
  'reads the result at the condition even outside the page and respects removal',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(
          chain.replace(
            'agent: planner',
            `agent: planner
      passes: size(result.plan) > 0 && size(task.visits) > 0`,
          ),
        )
        const { id } = yield* createTask(newTask(project))
        yield* succeed(id, { plan: 'Original plan' })
        const port = yield* listenForApi('local', app)
        const end = (yield* readThread(app, id)).find(
          (e) => e.type === 'run.ended',
        )
        assert.isDefined(end)
        yield* moveTask({
          task: id,
          stage: 'plan',
          writer: 'person',
          actor: alice,
        })
        yield* succeed(id, { plan: 'Replacement' })
        const args = ['--after', end.cursor]
        assert.include(
          (yield* tail(port, args)).text,
          'result.plan = "Original plan"',
        )
        yield* removePayload(id, end.cursor, 'Private', alice)
        const removed = yield* tail(port, args)
        assert.include(removed.text, 'result.plan = (removed)')
        assert.include(removed.text, 'result.plan = "Replacement"')
        assert.include(removed.text, '"triage":0')
        assert.notInclude(removed.text, 'Original plan')
        const submitted = (yield* readThread(app, id)).findLast(
          (e) => e.type === 'result.submitted',
        )
        assert.isDefined(submitted)
        yield* removePayload(id, submitted.cursor, 'Private', alice)
        assert.notInclude((yield* tail(port, args)).text, 'Replacement')
      }),
    ),
)

it.effect('distinguishes a negative command verdict from a failed run', () =>
  withStore(({ app, owner }) =>
    Effect.gen(function* () {
      const { task } = yield* createProjectAndTask
      yield* succeed(task, { plan: 'Plan', ok: false, exit_code: 99 })
      yield* succeed(task, { pr_url: 'example' })
      yield* succeed(task, { ok: false, exit_code: 7 })
      const port = yield* listenForApi('local', app)
      const result = yield* tail(port, [])
      assert.include(result.text, 'Command failed (exit 7)')
      assert.notInclude(result.text, 'exit 99')
      const original = (yield* readThread(app, task)).find(
        (e) => e.type === 'run.ended',
      )
      assert.isDefined(original)
      yield* owner.query(
        `update events set v=2,payload='{"usage":{}}' where task=$1 and cursor=$2`,
        [task, original.cursor],
      )
      const future = yield* tail(port, ['-v'])
      yield* owner.query(
        `update events set v=1,payload=$3 where task=$1 and cursor=$2`,
        [task, original.cursor, original.payload],
      )
      assert.include(future.text, 'run.ended v2')
    }),
  ),
)

it.effect(
  'preserves unfamiliar envelopes and rejects a malformed complete event',
  () =>
    Effect.gen(function* () {
      const hash = 'a'.repeat(64)
      const future = {
        task: 'tsk_01m904g9m0fparxt416r4hcvvb',
        type: 'future.kind',
        cursor: 'opaque',
        class: 'process',
        v: 1,
        actor: { kind: 'visitor', id: 'a', extra: 1 },
        trust: 'external',
        payload: { text: '? Continue?' },
        added: { future: true },
        hash_v: 1,
        hash,
        prev_hash: hash,
        payload_hash: hash,
        at: '2026-01-01T00:00:00.000Z',
      }
      const paths: string[] = []
      const server = createServer((req, res) => {
        paths.push(req.url ?? '')
        const first = paths.length === 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            through: 'last',
            actions: [],
            events: [
              first ? future : { ...future, cursor: 'last', actor: null },
            ],
            next_cursor: first ? 'opaque' : 'last',
            has_more: first,
          }),
        )
      }).listen(0, '127.0.0.1')
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => server[Symbol.asyncDispose]()),
      )
      yield* Effect.promise(() => once(server, 'listening'))
      const addr = server.address()
      if (!addr || typeof addr === 'string') throw Error('No port')
      const result = yield* tail(addr.port, ['--json', '--from-start'])
      assert.equal(result.code, 1)
      assert.lengthOf(result.stdout, 1)
      assert.deepEqual(JSON.parse(result.text), future)
      assert.include(paths[1] ?? '', `/tasks/${future.task}/events?`)
      assert.include(paths[1] ?? '', 'after=opaque')
      assert.lengthOf(result.stderr, 1)
      assert.equal(
        JSON.parse(result.stderr.join('')).error.code,
        'incompatible_reply',
      )
      const broken = yield* tail(addr.port, ['--json'])
      assert.equal(broken.code, 1)
      assert.deepEqual(broken.stdout, [])
      assert.lengthOf(broken.stderr, 1)
    }),
)

it.effect('explains where the process went after a failed check', () =>
  withStore(({ app }) =>
    Effect.gen(function* () {
      const { project } = yield* applyProcess(`process:
  start: build
  stages:
    build:
      loop:
        max: 2
        stages:
          fix:
            run: npm run fix
            environment: docker-node
          check:
            needs: fix
            run: npm test
            environment: docker-node
`)
      const { id } = yield* createTask(newTask(project))
      yield* succeed(id, { ok: true, exit_code: 0 })
      yield* succeed(id, { ok: false, exit_code: 9 })
      const { text } = yield* tail(yield* listenForApi('local', app), [])
      assert.include(text, 'Command failed (exit 9)')
      assert.include(text, 'Process continued at fix')
      assert.notInclude(text, 'nigel task retry')
    }),
  ),
)

it.effect('rejects conflicting modes before connection', () =>
  Effect.gen(function* () {
    const help = yield* tail(0, ['--help', '--json'])
    assert.equal(
      JSON.parse(help.text).options.find(
        (o: { name: string }) => o.name === '--lines',
      ).default,
      20,
    )
    for (const args of [
      ['--raw', '--json'],
      ['--raw'],
      ['--lines', '1', '--after', 'x'],
      ['--from-start', '-n', '0'],
      ['--after', 'x', '--from-start'],
      ['-n', '-1'],
      ['-n', '1', '--lines', '2'],
    ]) {
      const result = yield* tail(0, args, args.length === 1)
      assert.equal(result.code, 2)
      assert.deepEqual(result.stdout, [])
    }
  }),
)
