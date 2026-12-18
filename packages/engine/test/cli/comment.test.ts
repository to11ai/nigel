import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import { setTimeout as delay } from 'node:timers/promises'
import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { expect, vi } from 'vitest'
import { ContentCheck } from '../../src/api/content.ts'
import { listenForApi } from '../../src/api/server.ts'
import { createTask } from '../../src/engine/create.ts'
import { Admission } from '../../src/runs/admission.ts'
import { heartbeat } from '../../src/runs/heartbeat.ts'
import * as guard from '../../src/sandbox/process-guard.mjs'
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

it('distinguishes editor failures from editor-first interruptions without posting a draft', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'comment-'))
  const editor = join(dir.path, 'editor')
  const edit = (EDITOR?: string) =>
    invoke(args, { tty: true, readLine: async () => '/edit', env: { EDITOR } })
  assert.include((await edit()).stderr.join(''), 'VISUAL or EDITOR')
  assert.include((await edit(editor)).stderr.join(''), 'Cannot start')
  for (const [script, code, message] of [
    ['exit 3', 1, 'Editor exited with status 3'],
    [`printf '\\377' > "$1"`, 1, 'UTF-8'],
    ['exit 130', 130, 'interrupted'],
    ['kill -TERM $$', 143, 'interrupted'],
  ] as const) {
    await writeFile(editor, `#!/bin/sh\necho draft > "$1"\n${script}\n`, {
      mode: 0o700,
    })
    const result = await edit(editor)
    assert.equal(result.code, code)
    assert.include(result.stderr.join(''), message)
  }
})

it('stops the editor behind a wrapper before discarding an interrupted draft', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'comment-'))
  const editor = join(dir.path, 'editor')
  const state = `${editor}.state`
  const snapshots = `${editor}.snapshots`
  const preload = new URL('../sandbox/inspect-group.ts', import.meta.url)
  const { startProcess } = guard
  using launch = vi
    .spyOn(guard, 'startProcess')
    .mockImplementation(([node, ...args], env, options) =>
      startProcess(
        [String(node), '--import', preload.href, ...args, snapshots],
        env,
        options,
      ),
    )
  let posts = 0
  await using api = await local((_req, res) => {
    posts++
    res.end()
  })
  await writeFile(state, '')
  await writeFile(
    editor,
    `#!/bin/sh
if [ "$1" != child ]; then
  "$0" child "$1" &
  wait
  exit
fi
trap 'while [ ! -s "$0.snapshots" ]; do sleep 0.02; done; [ -f "$2" ] && echo stopped > "$0.state"; exit' TERM
echo draft > "$2"
printf '%s\\n%s\\n' "$$" "$2" > "$0.state"
while [ -f "$2" ]; do sleep 0.05; done 2>/dev/null
`,
    { mode: 0o700 },
  )
  const controller = new AbortController()
  const result = invoke(args, {
    tty: true,
    readLine: async () => '/edit',
    env: { EDITOR: editor, NIGEL_URL: api.url, NIGEL_TOKEN: 'example' },
    signal: controller.signal,
  })
  let ready = ''
  try {
    while (!ready) {
      await Promise.race([
        delay(10),
        result.then(() => assert.fail('Editor exited before it was ready')),
      ])
      ready = (await readFile(state, 'utf8')).trim()
    }
  } finally {
    controller.abort('SIGTERM')
  }
  assert.equal((await result).code, 143)
  const child = launch.mock.results[0]?.value
  assert.equal(child.exitCode, 0)
  const [pid, draft] = ready.split('\n')
  assert.isDefined(draft)
  const checks = (await readFile(snapshots, 'utf8')).trim().split('\n')
  expect(checks[0]?.split(' ')).toContain(pid)
  assert.equal(checks.at(-1), String(child.pid))
  assert.equal((await readFile(state, 'utf8')).trim(), 'stopped')
  await expect(readFile(draft)).rejects.toMatchObject({ code: 'ENOENT' })
  assert.equal(posts, 0)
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
    const reply = JSON.parse(result.stdout.join(''))
    assert.equal(reply.error.code, 'usage')
    assert.equal(reply.id, 'api#42')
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
