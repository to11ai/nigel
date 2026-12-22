import { once } from 'node:events'
import { createServer } from 'node:http'
import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { listenForApi } from '../../src/api/server.ts'
import { type CliIo, runCli } from '../../src/cli/run.ts'
import { createTask } from '../../src/engine/create.ts'
import { Database } from '../../src/store/database.ts'
import { newTask } from '../helpers/engine.ts'
import { applyFiles, fixtureFiles, named } from '../helpers/snapshots.ts'
import { withStore } from '../helpers/store.ts'

const list = (port: number, args: string[], options: Partial<CliIo> = {}) =>
  Effect.promise(async () => {
    const stdout: string[] = []
    const stderr: string[] = []
    const code = await runCli(['task', 'list', ...args], {
      env: { NIGEL_URL: `http://127.0.0.1:${port}`, NIGEL_TOKEN: 'local' },
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
      ...options,
    })
    return { code, stdout, stderr }
  })

it('makes one collection read and never treats a missing route as a missing task', async () => {
  const requests: string[] = []
  let status = 200
  await using server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`)
    res.writeHead(status, { 'content-type': 'application/json' })
    const code = status === 404 ? 'not_found' : 'internal'
    res.end(
      JSON.stringify(
        status === 200
          ? { tasks: [] }
          : { error: { code, message: 'private detail' } },
      ),
    )
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('No port')
  const read = list(address.port, ['--json'])
  assert.equal((await Effect.runPromise(read)).code, 0)
  assert.deepEqual(requests, ['GET /tasks'])
  for (status of [404, 500]) {
    const result = await Effect.runPromise(read)
    assert.equal(result.code, 1)
    const { error } = JSON.parse(result.stdout.join(''))
    assert.equal(error.code, status === 404 ? 'incompatible_reply' : 'internal')
    assert.include(error.message, 'server')
    assert.notInclude(result.stdout.join(''), 'private detail')
  }
})

it.effect(
  'lists the newest twenty creations across projects, breaking ties by id',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const port = yield* listenForApi('local', yield* Database)
        const json = list(port, ['--json'])
        assert.deepEqual(yield* json, {
          code: 0,
          stdout: ['{"tasks":[]}'],
          stderr: [],
        })
        assert.deepEqual(yield* list(port, []), {
          code: 0,
          stdout: ['No tasks.'],
          stderr: [],
        })
        const files = yield* fixtureFiles
        const { project } = yield* applyFiles(named(files, 'api'))
        const other = yield* applyFiles(named(files, 'web'))
        const { id } = yield* createTask(newTask(other.project))
        yield* TestClock.adjust(1000)
        const tied = []
        for (let i = 1; i <= 19; i++) {
          const task = yield* createTask(newTask(project))
          tied.push({
            id: task.id,
            reference: `api#${i}`,
            state: 'open',
            stage: 'plan',
            title: 'Add a health check',
          })
        }
        yield* TestClock.adjust(1000)
        const title = 'Check\n? Approve\t\x1b[31m\u202e'
        const last = yield* createTask(
          newTask(other.project, { title, needs: [id] }),
        )
        const result = yield* json
        assert.equal(result.code, 0)
        assert.deepEqual(result.stderr, [])
        assert.notInclude(result.stdout.join(''), '\u202e')
        assert.deepEqual(JSON.parse(result.stdout.join('')), {
          tasks: [
            {
              id: last.id,
              reference: 'web#2',
              state: 'blocked',
              stage: null,
              title,
            },
            ...tied.sort((a, b) => b.id.localeCompare(a.id)),
          ],
        })
        const text = yield* list(port, [])
        assert.equal(text.code, 0)
        assert.deepEqual(text.stderr, [])
        const lines = text.stdout.join('').split('\n')
        assert.lengthOf(lines, 21)
        assert.equal(lines[0], 'Task    State    Stage  Title')
        assert.equal(
          lines[1],
          'web#2   blocked  -      │ Check ? Approve �[31m�',
        )
        const narrow = yield* list(port, ['--no-color'], {
          tty: true,
          ascii: true,
          columns: 25,
        })
        assert.include(narrow.stdout.join(''), '\n  | Check ? Approve �[31')
        const wide = yield* list(port, [], { tty: true, columns: 100 })
        assert.include(wide.stdout.join(''), '\x1b[36mweb#2\x1b[0m')
        const filtered = yield* list(port, [
          '--project',
          'web',
          '--state',
          'open',
          '--json',
        ])
        assert.equal(filtered.code, 0)
        assert.deepEqual(
          JSON.parse(filtered.stdout.join('')).tasks.map(
            (t: { id: string }) => t.id,
          ),
          [id],
        )
        const blocked = yield* list(port, ['--state', 'blocked'])
        assert.include(blocked.stdout.join(''), 'web#2')
        assert.notInclude(blocked.stdout.join(''), 'api#')
        assert.deepEqual((yield* list(port, ['--project', 'unknown'])).stdout, [
          'No tasks.',
        ])
      }),
    ),
)

it.effect(
  'rejects invalid filters before connecting and distinguishes authentication failure',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const port = yield* listenForApi('local', yield* Database)
        for (const args of [
          ['--state', 'unknown'],
          ['--state', 'open', '--state', 'waiting'],
          ['--project', ' '],
        ]) {
          const usage = yield* list(port, [...args, '--json'], {
            env: { NIGEL_URL: 'invalid' },
          })
          assert.equal(usage.code, 2)
          assert.equal(JSON.parse(usage.stdout.join('')).error.code, 'usage')
        }
        const refused = yield* list(port, ['--json'], {
          env: { NIGEL_URL: `http://127.0.0.1:${port}`, NIGEL_TOKEN: 'wrong' },
        })
        assert.equal(refused.code, 1)
        assert.equal(
          JSON.parse(refused.stdout.join('')).error.code,
          'unauthorized',
        )
        assert.deepEqual(refused.stderr, [])
      }),
    ),
)
