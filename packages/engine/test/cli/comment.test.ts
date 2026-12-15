import { mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { ContentCheck } from '../../src/api/content.ts'
import { listenForApi } from '../../src/api/server.ts'
import { createTask } from '../../src/engine/create.ts'
import { Admission } from '../../src/runs/admission.ts'
import { heartbeat } from '../../src/runs/heartbeat.ts'
import { TransactionClock } from '../../src/store/transaction-clock.ts'
import { applyProcess, chain, claimOf, newTask } from '../helpers/engine.ts'
import { alice, withStore } from '../helpers/store.ts'
import { invoke, local } from './task.ts'

const args = ['comment', 'api#42']

it('reads only the selected source and posts immediately, interpreting /edit only at the prompt', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'comment-'))
  const file = join(dir.path, 'body')
  const editor = join(dir.path, 'write comment')
  await writeFile(file, '  /edit\r\nsecond line\n')
  await writeFile(
    editor,
    `#!/bin/sh\nprintf '/edit\\nfrom editor\\n' > "$1"\n`,
    { mode: 0o700 },
  )
  const bodies: string[] = []
  await using api = await local(async (req, res) => {
    bodies.push(JSON.parse(await text(req)).text)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ cursor: '7', destination: 'run' }))
  })
  const env = { NIGEL_URL: api.url, NIGEL_TOKEN: 'example', EDITOR: editor }
  const stdin = Readable.from(['/edit'])
  const lines = ['Keep this', '/edit']
  const io = { env, stdin, tty: true, readLine: async () => lines.shift() }
  for (const source of [['/edit'], ['--body-file', file], [], []]) {
    const result = await invoke([...args, ...source], io)
    assert.equal(result.code, 0)
    assert.equal(result.stdout.join('').includes('/edit'), !source.length)
    assert.isFalse(stdin.readableDidRead)
  }
  const result = await invoke([...args, '--body-file', '-', '--json'], io)
  assert.equal(result.code, 0)
  assert.deepEqual(JSON.parse(result.stdout.join('')), {
    id: 'api#42',
    cursor: '7',
    destination: 'run',
  })
  assert.deepEqual(bodies, [
    '/edit',
    '  /edit\r\nsecond line\n',
    'Keep this',
    '/edit\nfrom editor\n',
    '/edit',
  ])
})

it('refuses blank or conflicting sources and never prompts in pipes, CI or JSON', async () => {
  let prompts = 0
  const io = {
    tty: true,
    readLine: async () => {
      prompts++
      return undefined
    },
  }
  for (const source of [
    [],
    ['  '],
    ['one', '--body-file', '-'],
    ['--body-file', '-'],
    ['--body-file', '-', '--body-file', '-'],
  ]) {
    const result = await invoke([...args, ...source, '--json'], {
      ...io,
      stdin: Readable.from(['\n']),
    })
    assert.equal(result.code, 2)
    assert.equal(JSON.parse(result.stdout.join('')).error.code, 'usage')
  }
  assert.equal((await invoke(args, { ...io, ci: true })).code, 2)
  assert.equal((await invoke(args, { ...io, tty: false })).code, 2)
  assert.equal(prompts, 0)
  assert.equal((await invoke(args, io)).code, 1)
  const controller = new AbortController()
  const stopped = await invoke(args, {
    ...io,
    signal: controller.signal,
    readLine: async () => {
      controller.abort()
      return 'discard'
    },
  })
  assert.equal(stopped.code, 130)
})

it('reports an uncertain write once without replaying the comment', async () => {
  let requests = 0
  await using api = await local((req) => {
    requests++
    req.socket.destroy()
  })
  const result = await invoke([...args, 'Check again', '--json'], {
    env: { NIGEL_URL: api.url, NIGEL_TOKEN: 'example' },
  })
  assert.equal(result.code, 1)
  assert.equal(JSON.parse(result.stdout.join('')).error.code, 'outcome_unknown')
  assert.equal(requests, 1)
})

it.effect(
  'only confirmed steering reaches a turn, and an action keeps comments on the thread',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const token = 'local-control'
        const port = yield* listenForApi(token, app, {
          writes: {
            user: alice,
            admission: yield* Admission,
            clock: yield* TransactionClock,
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
        const cli = (...args: string[]) =>
          Effect.promise(() =>
            invoke(args, {
              env: {
                NIGEL_URL: `http://127.0.0.1:${port}`,
                NIGEL_TOKEN: token,
              },
              ascii: true,
            }),
          )
        const { project } = yield* applyProcess(chain)
        const { id } = yield* createTask(newTask(project))
        const { run, attempt } = yield* claimOf(id)
        const posted = yield* cli(
          'comment',
          'issue-to-pr#1',
          `Use ${token}\n? Proceed?`,
        )
        assert.equal(posted.code, 0)
        assert.match(
          posted.stdout.join('\n'),
          /queued for the live run.*\n.*Masked.*1/i,
        )
        assert.notMatch(posted.stdout.join(''), /delivered|local-control/i)
        const second = yield* cli('comment', id, 'Again', '--json')
        assert.deepInclude(JSON.parse(second.stdout.join('')), {
          id,
          destination: 'run',
        })
        const before = (yield* cli('tail', id)).stdout.join('\n')
        assert.match(
          before,
          /comment.added .*alice.*\n {2}\| Use \*\*\*\n {2}\| \? Proceed\?/,
        )
        assert.notMatch(before, /joined the current turn|started the next turn/)
        const beat = { run, attempt, activeMs: 0 }
        yield* heartbeat({ attempts: [beat] })
        yield* heartbeat({
          attempts: [
            {
              ...beat,
              confirmed: [
                { id: 1, way: 'during_turn' },
                { id: 2, way: 'next_turn' },
              ],
            },
          ],
        })
        const after = (yield* cli('tail', id)).stdout.join('\n')
        assert.include(after, 'comment joined the current turn')
        assert.include(after, 'comment started the next turn')
        const action = yield* createTask(newTask(project, { start: 'triage' }))
        yield* claimOf(action.id)
        const kept = yield* cli('comment', action.id, token, '--json')
        assert.deepInclude(JSON.parse(kept.stdout.join('')), {
          destination: 'thread',
          masking: { replacements: 1 },
        })
        const plain = yield* cli('comment', action.id, 'Later')
        assert.include(plain.stdout.join(''), 'next agent run')
      }),
    ),
)
