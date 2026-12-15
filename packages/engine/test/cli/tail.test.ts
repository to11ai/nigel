import { once } from 'node:events'
import { createServer } from 'node:http'
import { assert, it } from '@effect/vitest'
import { Effect, Fiber } from 'effect'
import { listenForApi } from '../../src/api/server.ts'
import { runCli } from '../../src/cli/run.ts'
import { createTask } from '../../src/engine/create.ts'
import { cancelTask, moveTask } from '../../src/engine/move.ts'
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

function tail(
  port: number,
  args: string[],
  tty = false,
  stop?: AbortController,
) {
  return Effect.promise(async () => {
    const stdout: string[] = []
    const stderr: string[] = []
    const code = await runCli(['task', 'tail', 'issue-to-pr#1', ...args], {
      env: { NIGEL_URL: `http://127.0.0.1:${port}`, NIGEL_TOKEN: 'local' },
      signal: stop?.signal,
      tty,
      ascii: true,
      columns: 48,
      stdout: (s) => {
        stdout.push(s)
        if (s.includes('paused')) stop?.abort()
      },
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
      const live = { ...future, cursor: 'second', v: 2 }
      const last = { ...future, cursor: 'last' }
      const frame = (event: typeof future) =>
        `id: ${event.cursor}\ndata: ${JSON.stringify(event)}\n\n`
      let following = false
      const server = createServer((req, res) => {
        paths.push(req.url ?? '')
        if (following && req.url?.includes('/stream')) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end(
            paths.length === 2
              ? frame(live) + frame(last).slice(0, -1)
              : frame(last) + 'event: end\ndata: {}\n\n',
          )
          return
        }
        const first = paths.length === 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            task: future.task,
            through: following ? 'opaque' : 'last',
            actions: [],
            events: [
              first ? future : { ...future, cursor: 'last', actor: null },
            ],
            next_cursor: first ? 'opaque' : 'last',
            has_more: first && !following,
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
      paths.length = 0
      following = true
      const feed = yield* tail(addr.port, ['--json', '-f'])
      assert.equal(feed.code, 0)
      assert.deepEqual(feed.stderr, [])
      assert.deepEqual(
        feed.stdout.map((line) => JSON.parse(line)),
        [future, live, last],
      )
      assert.deepEqual(
        paths.slice(1),
        ['opaque', 'second'].map(
          (cursor) => `/tasks/${future.task}/events/stream?after=${cursor}`,
        ),
      )
    }),
)

it.effect(
  'drains activity committed after the initial snapshot exactly once',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { task } = yield* createProjectAndTask
        const old = yield* comment(task, 'earlier')
        const port = yield* listenForApi('local', app)
        const started = Promise.withResolvers<void>()
        const output: string[] = []
        const feed = yield* Effect.forkChild(
          Effect.promise((signal) =>
            runCli(['task', 'tail', task, '-n', '0', '-f'], {
              env: {
                NIGEL_URL: `http://127.0.0.1:${port}`,
                NIGEL_TOKEN: 'local',
              },
              signal,
              stdout: (line) => {
                output.push(line)
                started.resolve()
              },
              stderr: (line) => assert.fail(line),
            }),
          ),
        )
        yield* Effect.promise(() => started.promise)
        const next = yield* comment(task, 'handoff')
        yield* cancelTask({ task, writer: 'person', actor: alice })
        assert.equal(yield* Fiber.join(feed), 0)
        assert.notInclude(output.join('\n'), old.cursor)
        assert.lengthOf(
          output.filter((line) => line.includes(next.cursor)),
          1,
        )
        assert.include(output.join('\n'), 'task.cancelled')
      }),
    ),
)

it.effect('follows from zero through waits and resumes only the watch', () =>
  withStore(({ app }) =>
    Effect.gen(function* () {
      const { task } = yield* createProjectAndTask
      const old = yield* comment(task, 'old')
      const port = yield* listenForApi('local', app)
      const requests: string[] = []
      const frame = (type: string, cursor: string, reason?: string) =>
        `id: ${cursor}\ndata: ${JSON.stringify({ ...old, type, cursor, payload: { text: '? Continue?\x1b', number: 3, reason } })}\n\n`
      let mode = 'disconnect'
      let recovery: string
      const server = createServer(async (req, res) => {
        requests.push(`${req.method} ${req.url}`)
        if (!req.url?.includes('/stream')) {
          const response = await fetch(`http://127.0.0.1:${port}${req.url}`, {
            headers: { Authorization: 'Bearer local' },
          })
          res.writeHead(response.status, { 'content-type': 'application/json' })
          res.end(await response.text())
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (mode === 'disconnect') {
          mode = 'broken'
          res.end(
            frame('gate.opened', 'gate') +
              frame('question.asked', 'question') +
              frame('task.needs_decision', 'decision') +
              frame('future.kind', 'unknown'),
          )
        } else if (mode === 'broken')
          res.end(frame('comment.added', 'new') + 'id: bad\ndata: {}\n\n')
        else if (mode === 'recover') res.write(recovery)
        else {
          res.write(
            frame('question.asked', 'before') +
              frame('task.moved', 'move') +
              frame('question.asked', 'ask') +
              frame('question.answered', 'paused') +
              'id: unfinished\ndata: {',
          )
        }
      }).listen(0, '127.0.0.1')
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => server[Symbol.asyncDispose]()),
      )
      yield* Effect.promise(() => once(server, 'listening'))
      const addr = server.address()
      if (!addr || typeof addr === 'string') throw Error('No port')
      const result = yield* tail(addr.port, ['--follow', '-n', '0'])
      assert.equal(result.code, 1)
      assert.include(result.text, 'Question 3:\n  | ? Continue?�')
      assert.include(result.text, 'task.needs_decision')
      assert.notInclude(result.text, 'future.kind')
      assert.notInclude(result.text, '  | old')
      assert.include(result.text, 'comment.added')
      assert.deepEqual(
        requests.slice(-2),
        [old.cursor, 'unknown'].map(
          (c) => `GET /tasks/${task}/events/stream?after=${c}`,
        ),
      )
      assert.match(
        result.stderr.join('\n'),
        /Connection lost.*reconnected.*Watch failed.*incompatible_reply/is,
      )
      assert.include(
        result.stderr.join('\n'),
        `nigel task tail ${task} -f --after new`,
      )
      const broken = yield* tail(addr.port, ['--json', '-n', '0', '-f'])
      assert.equal(broken.code, 1)
      assert.lengthOf(broken.stdout, 1)
      assert.equal(JSON.parse(broken.text).cursor, 'new')
      assert.lengthOf(broken.stderr, 1)
      assert.equal(
        JSON.parse(broken.stderr.join('')).error.code,
        'incompatible_reply',
      )
      mode = 'stop'
      const stopped = yield* tail(
        addr.port,
        ['-f'],
        false,
        new AbortController(),
      )
      assert.equal(stopped.code, 130)
      assert.include(stopped.text, '  | old')
      assert.include(stopped.stderr.join('\n'), 'Last known state: open')
      assert.include(
        stopped.stderr.join('\n'),
        `nigel task tail ${task} -f --after paused`,
      )
      const interrupted = yield* tail(
        addr.port,
        ['--json', '-n', '0', '-f'],
        false,
        new AbortController(),
      )
      assert.equal(interrupted.code, 130)
      assert.deepEqual(interrupted.stderr, [])
      assert.equal(
        requests.at(-1),
        `GET /tasks/${task}/events/stream?after=${old.cursor}`,
      )
      assert.deepEqual(
        interrupted.stdout.map((line) => JSON.parse(line).cursor),
        ['before', 'move', 'ask', 'paused'],
      )
      mode = 'recover'
      const decision = (reason: string, event: string) =>
        frame('task.needs_decision', 'decision', reason) +
        frame(event, 'recovery')
      const waiting =
        frame('question.asked', 'ask') + frame('gate.opened', 'gate')
      for (const [events, expected] of [
        [decision('engine_fault', 'background.armed'), 'blocked'],
        [decision('budget_time', 'budget.raised'), 'open'],
        [decision('engine_fault', 'budget.raised'), 'needs_decision'],
        [decision('budget_time', 'background.armed'), 'needs_decision'],
        [waiting + frame('question.answered', 'answer'), 'waiting'],
        [waiting + frame('question.skipped', 'skip'), 'waiting'],
        [
          waiting +
            frame('question.skipped', 'skip') +
            frame('gate.answered', 'answer'),
          'open',
        ],
      ] as const) {
        recovery = events + frame('comment.added', 'paused')
        const resumed = yield* tail(
          addr.port,
          ['-f'],
          false,
          new AbortController(),
        )
        assert.equal(resumed.code, 130)
        assert.include(
          resumed.stderr.join('\n'),
          `Last known state: ${expected}.`,
        )
      }
      assert.isTrue(requests.every((request) => request.startsWith('GET ')))
    }),
  ),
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

it.effect('offers only a watch on initial failure', () =>
  Effect.gen(function* () {
    const server = createServer().listen(0, '127.0.0.1')
    yield* Effect.promise(() => once(server, 'listening'))
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw Error('No port')
    yield* Effect.promise(() => server[Symbol.asyncDispose]())
    const failure = yield* tail(addr.port, ['-f'])
    assert.equal(failure.code, 1)
    assert.deepEqual(failure.stdout, [])
    assert.include(failure.stderr.join('\n'), 'Watch failed')
    assert.equal(
      failure.stderr.at(-1),
      '  Resume: nigel task tail issue-to-pr#1 -f',
    )
    const json = yield* tail(addr.port, ['--json', '-f'])
    assert.equal(json.code, 1)
    assert.deepEqual(json.stdout, [])
    assert.lengthOf(json.stderr, 1)
    assert.equal(JSON.parse(json.stderr.join('')).error.code, 'unavailable')
  }),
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
      ['-f', '--follow'],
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
