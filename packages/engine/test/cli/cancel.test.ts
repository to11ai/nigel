import { once } from 'node:events'
import { createServer, type RequestListener } from 'node:http'
import { assert, it } from '@effect/vitest'
import { Clock, Effect } from 'effect'
import { apiClient } from '../../src/api/client.ts'
import { ContentCheck } from '../../src/api/content.ts'
import { listenForApi } from '../../src/api/server.ts'
import { type CliIo, runCli } from '../../src/cli/run.ts'
import { Admission } from '../../src/runs/admission.ts'
import { Database } from '../../src/store/database.ts'
import { readThread } from '../../src/store/thread.ts'
import { TransactionClock } from '../../src/store/transaction-clock.ts'
import { createProjectAndTask, succeed } from '../helpers/engine.ts'
import { applyFiles, fixtureFiles, named } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

const token = 'local-control'
async function invoke(args: string[], settings: Partial<CliIo> = {}) {
  const stdout: string[] = []
  const stderr: string[] = []
  const code = await runCli(['task', 'cancel', ...args], {
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
    ...settings,
  })
  return { code, stdout, stderr }
}

it.effect(
  'confirmation follows the original task across a stage change and reuse of its project name',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project, task } = yield* createProjectAndTask
        const clock = yield* TransactionClock
        const time = yield* Clock.Clock
        const port = yield* listenForApi(token, yield* Database, {
          writes: {
            user: alice,
            clock: {
              time: (tx) =>
                clock.time(tx).pipe(Effect.provideService(Clock.Clock, time)),
            },
            admission: yield* Admission,
            content: ContentCheck.local(
              Effect.succeed({
                token,
                stored: new Map(),
                declared: [],
                environment: {},
              }),
            ),
          },
        })
        const api = apiClient(port, token)
        const change = Effect.gen(function* () {
          yield* succeed(task, { plan: 'Start' })
          yield* applyFiles(named(yield* fixtureFiles, 'renamed'), { project })
          yield* createProjectAndTask
        })
        const run = Effect.runPromiseWith(
          yield* Effect.context<Effect.Services<typeof change>>(),
        )
        const result = yield* Effect.promise(() =>
          invoke(['issue-to-pr#1', '--comment', `stop ${token}`], {
            env: { NIGEL_URL: `http://127.0.0.1:${port}`, NIGEL_TOKEN: token },
            tty: true,
            noColor: true,
            readLine: async () => {
              await run(change)
              return 'y'
            },
          }),
        )
        assert.equal(result.code, 0, result.stderr.join('\n'))
        assert.include(result.stdout[0], task)
        assert.include(result.stdout[0], 'cannot resume')
        assert.equal(result.stdout[1], '? Cancel task issue-to-pr#1? (y/N)')
        assert.include(result.stdout[2], `Cancelled ${task}`)
        assert.equal((yield* api.task(task)).state, 'cancelled')
        assert.equal((yield* api.task('issue-to-pr#1')).state, 'open')
        const events = yield* readThread(yield* Database, task)
        assert.deepInclude(events.at(-2), {
          type: 'comment.added',
          payload: { text: 'stop ***' },
        })
        assert.equal(events.at(-1)?.type, 'task.cancelled')
      }),
    ),
)

const task = 'tsk_01m904g9m0fparxt416r4hcvvb'
const head = { task, cursor: '9', hash: 'a'.repeat(64) }
async function local(write: RequestListener) {
  const writes: string[] = []
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.method === 'GET') {
      res.end(JSON.stringify({ state: 'open', reason: null, head }))
    } else {
      writes.push(`${req.method} ${req.url}`)
      write(req, res)
    }
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('No port')
  return {
    env: { NIGEL_URL: `http://127.0.0.1:${address.port}`, NIGEL_TOKEN: token },
    server,
    writes,
    [Symbol.asyncDispose]: () => server[Symbol.asyncDispose](),
  }
}

it('Enter, no, EOF and interruption leave the task alone', async () => {
  await using api = await local((_req, res) => res.end())
  for (const answer of ['', 'N', 'no', undefined, 'interrupt']) {
    const stop = new AbortController()
    const result = await invoke(['api#42'], {
      env: api.env,
      tty: true,
      signal: stop.signal,
      readLine: async () => {
        if (answer === 'interrupt') {
          stop.abort('SIGINT')
          return 'yes'
        }
        return answer
      },
    })
    assert.equal(result.code, answer === 'interrupt' ? 130 : 1)
    assert.include(result.stderr[0], 'No change sent')
    assert.deepEqual(api.writes, [])
  }
})

it('asks again on invalid input and accepts yes', async () => {
  await using api = await local((_req, res) =>
    res.end(JSON.stringify({ cursor: '9', head })),
  )
  const answers = ['maybe', 'YES']
  const result = await invoke(['api#42'], {
    env: api.env,
    tty: true,
    columns: 18,
    readLine: async () => answers.shift(),
  })
  assert.equal(result.code, 0)
  assert.equal(result.stdout[1], result.stdout[2])
  assert.include(result.stdout[1], '\x1b[36m?')
  assert.deepEqual(api.writes, [`POST /tasks/${task}/cancel`])
})

it('requires explicit confirmation before configuration without both terminals, in CI and in JSON', async () => {
  const readLine = async () => 'y'
  for (const settings of [
    { tty: true },
    { readLine },
    { tty: true, ci: true, readLine },
  ]) {
    const result = await invoke(['api#42'], settings)
    assert.equal(result.code, 2)
    assert.include(result.stderr[0], '--yes')
    assert.deepEqual(result.stdout, [])
  }
  const result = await invoke(['api#42', '--json'], { tty: true, readLine })
  assert.equal(result.code, 2)
  assert.equal(JSON.parse(result.stdout.join('')).error.code, 'usage')
  assert.deepEqual(result.stderr, [])
})

it('help and argument checks are offline', async () => {
  const env = { NIGEL_URL: 'broken' }
  const misplaced = await runCli(
    ['task', '--comment', 'cancel', task, '--yes'],
    {
      env,
      stdout: assert.fail,
      stderr: (line) => assert.include(line, '--comment'),
    },
  )
  assert.equal(misplaced, 2)
  const help = await invoke(['--help', '--json'], { env })
  assert.equal(help.code, 0)
  assert.include(
    JSON.parse(help.stdout.join('')).options.map(
      (option: { name: string }) => option.name,
    ),
    '--comment',
  )
  for (const args of [
    ['-y'],
    ['--comment'],
    ['--comment', ' '],
    ['--comment', 'one', '--comment', 'two'],
    ['--comment', '--yes'],
    ['--comment', '--'],
    ['--comment', '--', '- note', '--json'],
    ['--timeout', '1s'],
  ]) {
    assert.equal((await invoke([task, '--yes', ...args], { env })).code, 2)
  }
})

it('takes a dash-prefixed comment literally after -- without treating it as confirmation', async () => {
  const bodies: unknown[] = []
  await using api = await local((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      bodies.push(JSON.parse(body))
      res.end(JSON.stringify({ cursor: '9', head }))
    })
  })
  const args = [task, '--comment', '--']
  assert.equal((await invoke([...args, '--yes'], { env: api.env })).code, 2)
  assert.equal(
    (await invoke([task, '--comment', '--yes'], { env: api.env })).code,
    2,
  )
  assert.deepEqual(api.writes, [])
  for (const comment of ['- duplicate', '--yes']) {
    const result = await invoke(['-y', ...args, comment], { env: api.env })
    assert.equal(result.code, 0)
  }
  assert.deepEqual(bodies, [{ comment: '- duplicate' }, { comment: '--yes' }])
})

it('returns one JSON receipt without prompting or adding a comment', async () => {
  let body = ''
  await using api = await local((req, res) => {
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => res.end(JSON.stringify({ cursor: '9', head })))
  })
  const result = await invoke([task, '-y', '--json'], {
    env: api.env,
    tty: true,
    readLine: async () => 'n',
  })
  assert.equal(result.code, 0)
  assert.deepEqual(JSON.parse(result.stdout.join('')), {
    id: task,
    state: 'cancelled',
    cursor: '9',
    head,
  })
  assert.deepEqual(JSON.parse(body), {})
  assert.deepEqual(result.stderr, [])
})

it('groups masking counts in plain output', async () => {
  await using api = await local((_req, res) =>
    res.end(
      JSON.stringify({ cursor: '9', head, masking: { replacements: 1234 } }),
    ),
  )
  const result = await invoke([task, '--yes', '--comment', 'hidden'], {
    env: api.env,
    ascii: true,
    columns: 120,
  })
  assert.deepEqual(result.stdout, [
    `OK Cancelled ${task}`,
    '  Masked values: 1,234',
  ])
})

it('reports oversized and invalid comments without copying server text', async () => {
  for (const [status, code] of [
    [413, 'body_too_large'],
    [422, 'invalid_input'],
    [422, 'possible_secret'],
    [503, 'masking_unavailable'],
  ] as const) {
    await using api = await local((_req, res) => {
      res.writeHead(status)
      res.end(
        JSON.stringify({
          error: {
            code,
            message: token,
            field: status === 422 ? 'comment' : undefined,
          },
        }),
      )
    })
    const result = await invoke([task, '-y', '--comment', 'review', '--json'], {
      env: api.env,
    })
    assert.equal(result.code, 1)
    const { error } = JSON.parse(result.stdout.join(''))
    assert.equal(error.code, code)
    if (status === 422) assert.equal(error.field, 'comment')
    assert.include(error.message, 'comment')
    assert.notInclude(error.message, token)
  }
})

it('interrupting before HTTP Continue sends no cancellation body', async () => {
  const stop = new AbortController()
  await using api = await local((_req, res) => res.end())
  let bytes = 0
  let requests = 0
  api.server.on('checkContinue', (req) => {
    requests++
    req.on('data', (chunk) => {
      bytes += chunk.length
    })
    stop.abort('SIGINT')
  })
  const result = await invoke(['api#42', '--yes', '--json'], {
    env: api.env,
    signal: stop.signal,
  })
  assert.equal(requests, 1)
  assert.equal(bytes, 0)
  assert.deepEqual(api.writes, [])
  assert.equal(result.code, 130)
  assert.equal(JSON.parse(result.stdout.join('')).error.code, 'interrupted')
})

it('distinguishes refusal from unknown outcomes and never resends', async () => {
  for (const mode of ['refused', 'lost', 'mismatch', 'interrupted']) {
    const stop = new AbortController()
    let body = ''
    await using api = await local((req, res) => {
      if (mode === 'lost') return req.socket.destroy()
      if (mode === 'interrupted') {
        req.on('data', (chunk) => {
          body += chunk
        })
        req.on('end', () => stop.abort('SIGINT'))
        return
      }
      if (mode === 'mismatch')
        return res.end(
          JSON.stringify({ cursor: '9', head: { ...head, task: 'another' } }),
        )
      res.writeHead(409)
      res.end(
        JSON.stringify({ error: { code: 'invalid_state', message: token } }),
      )
    })
    const result = await invoke(['api#42', '--yes', '--json'], {
      env: api.env,
      signal: stop.signal,
    })
    assert.equal(result.code, mode === 'interrupted' ? 130 : 1, mode)
    if (mode === 'interrupted') assert.equal(body, '{}')
    const { error } = JSON.parse(result.stdout.join(''))
    assert.equal(
      error.code,
      mode === 'refused' ? 'invalid_state' : 'outcome_unknown',
    )
    if (mode !== 'refused')
      assert.include(error.message, `nigel task wait ${task}`)
    assert.notInclude(error.message, token)
    assert.deepEqual(api.writes, [`POST /tasks/${task}/cancel`])
  }
})
