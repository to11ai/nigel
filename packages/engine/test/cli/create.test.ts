import { mkdir, mkdtempDisposable, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { buffer, json, text } from 'node:stream/consumers'
import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { ContentCheck } from '../../src/api/content.ts'
import { apiRoutes, listenForApi } from '../../src/api/server.ts'
import { fileActions } from '../../src/engine/background.ts'
import { cancelTask } from '../../src/engine/move.ts'
import { localBlobs } from '../../src/runner/blobs.ts'
import { Admission } from '../../src/runs/admission.ts'
import { TransactionClock } from '../../src/store/transaction-clock.ts'
import { createProjectAndTask } from '../helpers/engine.ts'
import { applyFiles, fixtureFiles, named } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'
import { invoke, local } from './task.ts'

const id = 'tsk_01m904g9m0fparxt416r4hcvvb'
const project = 'prj_01m904g9m0fparxt416r4hcvvb'
const token = 'local-control'
const reply = { id, number: 42, replayed: false }
const direct = ['create', '--project', 'api', '--title', 'Plan']

it('submits complete input once without prompting or consuming implicit stdin', async () => {
  const writes: unknown[] = []
  await using server = await local(async (req, res) => {
    writes.push(await json(req))
    res
      .writeHead(201, { 'content-type': 'application/json' })
      .end(JSON.stringify(reply))
  })
  const env = { NIGEL_URL: server.url, NIGEL_TOKEN: token }
  const result = await invoke(
    [
      ...direct,
      '--label',
      'a',
      '--label',
      'a',
      '--needs',
      id,
      '--needs',
      'api#2',
      '--start',
      'plan',
    ],
    {
      env,
      tty: true,
      noColor: true,
      readLine: async () => assert.fail(),
      stdin: Readable.from('ignored'),
    },
  )
  assert.equal(result.code, 0, result.stderr.join('\n'))
  assert.include(result.stdout.join('\n'), 'Created api#42')
  assert.include(result.stderr.join('\n'), 'stable task ids for --needs')
  assert.include(result.stdout.join('\n'), `nigel task tail ${id} -f`)
  assert.lengthOf(writes, 1)
  const { creation_ref, ...input } = writes[0] as Record<string, unknown>
  assert.match(String(creation_ref), /^[a-f0-9-]{36}$/u)
  assert.notInclude(result.stdout.join('\n'), String(creation_ref))
  assert.deepEqual(input, {
    project: 'api',
    title: 'Plan',
    labels: ['a', 'a'],
    needs: [id, 'api#2'],
    start: 'plan',
  })
  const machine = await invoke([...direct, '--body-file', '-', '--json'], {
    env,
    stdin: Readable.from(['one\ntwo\n']),
  })
  assert.equal(machine.code, 0)
  assert.deepEqual(JSON.parse(machine.stdout.join('\n')), reply)
  assert.deepInclude(writes[1], { body: 'one\ntwo\n' })
})

it('keeps pasted lines across guided prompts and requires Enter to confirm', async () => {
  const writes: unknown[] = []
  await using server = await local(async (req, res) => {
    writes.push(await json(req))
    res
      .writeHead(201, { 'content-type': 'application/json' })
      .end(JSON.stringify(reply))
  })
  for (const confirmation of ['yes', 'maybe\r\nyes\r\n']) {
    const stdin = Object.assign(
      Readable.from([`Plan\r\nDetails\r\n${confirmation}`]),
      { isTTY: true },
    )
    const result = await invoke(['create', '--project', 'api'], {
      tty: true,
      stdin,
      env: { NIGEL_URL: server.url, NIGEL_TOKEN: token },
    })
    assert.equal(result.code, confirmation.endsWith('\n') ? 0 : 1)
    assert.equal(stdin.listenerCount('data'), 0)
  }
  assert.lengthOf(writes, 1)
  assert.deepInclude(writes[0], { title: 'Plan', body: 'Details' })
})

it('takes a final dash-prefixed title literally and never enables flags after --', async () => {
  const writes: unknown[] = []
  await using server = await local(async (req, res) => {
    writes.push(await json(req))
    res
      .writeHead(201, { 'content-type': 'application/json' })
      .end(JSON.stringify(reply))
  })
  const env = { NIGEL_URL: server.url, NIGEL_TOKEN: token }
  const options = ['create', '--project', 'api', '--title', '--']
  const literal = await invoke([...options, '--follow'], { env })
  assert.equal(literal.code, 0)
  assert.deepInclude(writes[0], { title: '--follow' })
  for (const args of [
    [...options, '-Plan', '--json'],
    ['create', '--title', '--', '-Plan', '--project', 'api'],
  ]) {
    const extra = await invoke(args, { env })
    assert.equal(extra.code, 2)
    assert.deepEqual(extra.stdout, [])
    assert.include(extra.stderr.join('\n'), 'before --')
  }
  assert.lengthOf(writes, 1)
})

it('reports a changed local input without suggesting commit recovery', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'inputs-'))
  const source = join(dir.path, 'clip')
  await writeFile(source, 'original')
  await using server = await local((req) => req.resume())
  const answers = ['Plan', 'y']
  const result = await invoke(
    ['create', '--project', 'api', '--body', '', '--file', `clip=${source}`],
    {
      tty: true,
      env: { NIGEL_URL: server.url, NIGEL_TOKEN: token },
      readLine: async () => {
        await writeFile(source, 'short')
        return answers.shift()
      },
    },
  )
  assert.equal(result.code, 1)
  assert.include(result.stderr.join('\n'), '[invalid_input]')
  assert.notInclude(result.stderr.join('\n'), '--creation-ref')
})

it('handles rejected prompt reads before dispatch, including interruption during confirmation', async () => {
  let writes = 0
  await using server = await local((_, res) => {
    writes++
    res.destroy()
  })
  for (const [reason, status] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
    [undefined, 1],
  ] as const) {
    const stop = new AbortController()
    let calls = 0
    const result = await invoke(['create', '--project', 'api', '--body', ''], {
      tty: true,
      signal: stop.signal,
      env: { NIGEL_URL: server.url, NIGEL_TOKEN: token },
      readLine: async () => {
        if (++calls === 1 && reason === 'SIGINT') return 'Plan'
        if (reason) stop.abort(reason)
        throw new Error('private reader failure')
      },
    })
    assert.equal(result.code, status)
    assert.include(
      result.stderr.join('\n'),
      reason ? '[interrupted]' : '[failed]',
    )
    assert.notInclude(result.stderr.join('\n'), 'private reader failure')
  }
  assert.equal(writes, 0)
})

it.effect(
  'recovers a lost reply by original id across a rename without repeating automatically',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { project, task: dependency } = yield* createProjectAndTask
        const dir = yield* Effect.acquireDisposable(
          Effect.promise(() => mkdtempDisposable(join(tmpdir(), 'inputs-'))),
        )
        const source = join(dir.path, 'local=clip')
        yield* Effect.promise(() =>
          writeFile(source, Buffer.from([255, 0, 43])),
        )
        const mappings = [
          '--file',
          `clip=${source}`,
          '--file',
          `alias=${source}`,
        ]
        const options = {
          actions: yield* fileActions,
          blobs: localBlobs(dir.path),
          writes: {
            user: alice,
            clock: yield* TransactionClock,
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
        }
        const routes = apiRoutes(4321, token, app, options)
        let writes = 0
        let original = ''
        const server = yield* Effect.acquireDisposable(
          Effect.promise(() =>
            local(async (req, res) => {
              writes++
              const response = await routes.request('/tasks', {
                method: 'POST',
                headers: {
                  host: '127.0.0.1:4321',
                  authorization: req.headers.authorization ?? '',
                  'content-type': req.headers['content-type'] ?? '',
                },
                body: await buffer(req),
              })
              const body = await response.text()
              if (writes === 1) {
                original = JSON.parse(body).id
                res.destroy()
              } else
                res
                  .writeHead(response.status, {
                    'content-type': 'application/json',
                  })
                  .end(body)
            }),
          ),
        )
        const run = (name: string, title: string, ...extra: string[]) =>
          Effect.promise(() =>
            invoke(
              [
                'create',
                '--project',
                name,
                '--title',
                title,
                '--json',
                ...mappings,
                ...extra,
              ],
              { env: { NIGEL_URL: server.url, NIGEL_TOKEN: token } },
            ),
          )
        const lost = yield* run(
          'issue-to-pr',
          'Plan',
          '--needs',
          'issue-to-pr#1',
        )
        assert.equal(writes, 1)
        assert.equal(lost.code, 1)
        assert.deepEqual(lost.stderr, [])
        const { error } = JSON.parse(lost.stdout.join('\n'))
        assert.equal(error.code, 'outcome_unknown')
        assert.include(error.message, 'original project id')
        assert.include(error.message, 'original task ids for --needs')
        assert.isString(error.creationRef)
        yield* applyFiles(named(yield* fixtureFiles, 'renamed'), { project })
        yield* createProjectAndTask
        const recovery = [
          '--creation-ref',
          error.creationRef,
          '--needs',
          dependency,
        ]
        const replay = yield* run(project, 'Plan', ...recovery)
        assert.equal(replay.code, 0)
        assert.deepEqual(JSON.parse(replay.stdout.join('\n')), {
          id: original,
          number: 2,
          replayed: true,
        })
        const conflict = yield* run(project, 'Other', ...recovery)
        assert.equal(conflict.code, 1)
        assert.equal(
          JSON.parse(conflict.stdout.join('\n')).error.code,
          'creation_conflict',
        )
        assert.equal(writes, 3)
        const retained = yield* Effect.promise(() =>
          readdir(dir.path, { recursive: true, withFileTypes: true }),
        )
        const objects = retained.filter(
          (entry) => entry.isFile() && entry.name !== 'local=clip',
        )
        assert.lengthOf(objects, 1)
        assert.equal(objects[0]?.parentPath, join(dir.path, original))
        yield* cancelTask({ task: original, writer: 'person', actor: alice })
        const port = yield* listenForApi(token, app, options)
        const followed = yield* Effect.promise(() =>
          invoke(
            [
              'create',
              '--project',
              project,
              '--title',
              'Plan',
              ...mappings,
              ...recovery,
              '-f',
            ],
            {
              env: {
                NIGEL_URL: `http://127.0.0.1:${port}`,
                NIGEL_TOKEN: token,
              },
            },
          ),
        )
        assert.equal(followed.code, 0, followed.stderr.join('\n'))
        assert.include(followed.stdout[0], `Already created ${original}`)
        assert.include(followed.stdout.slice(1).join('\n'), 'renamed#2')
        assert.deepEqual(followed.stderr, [])
        assert.notInclude(followed.stdout.join('\n'), error.creationRef)
      }),
    ),
)

it('prints the original id and creation reference on interruption after dispatch', async () => {
  const stop = new AbortController()
  const bodies: unknown[] = []
  await using server = await local(async (req) => {
    bodies.push(await json(req))
    stop.abort()
  })
  const result = await invoke(
    ['create', '--project', project, '--title', 'Plan', '--needs', 'api#1'],
    {
      env: { NIGEL_URL: server.url, NIGEL_TOKEN: token },
      signal: stop.signal,
    },
  )
  assert.equal(result.code, 130)
  assert.lengthOf(bodies, 1)
  const { creation_ref } = bodies[0] as { creation_ref: string }
  assert.include(
    result.stderr.join('\n'),
    `--project ${project} --creation-ref ${creation_ref}`,
  )
  assert.include(result.stderr.join('\n'), '[outcome_unknown]')
  assert.include(result.stderr.join('\n'), 'original task ids for --needs')
})

it('offers only a watch on the confirmed id if following fails or is interrupted', async () => {
  for (const interrupt of [false, true]) {
    const stop = new AbortController()
    const requests: string[] = []
    await using server = await local((req, res) => {
      requests.push(`${req.method} ${req.url}`)
      req.resume()
      if (req.method === 'POST')
        res
          .writeHead(201, { 'content-type': 'application/json' })
          .end(JSON.stringify(reply))
      else if (interrupt) stop.abort()
      else res.end('incompatible')
    })
    const result = await invoke([...direct, interrupt ? '-f' : '--follow'], {
      signal: stop.signal,
      env: { NIGEL_URL: server.url, NIGEL_TOKEN: token },
    })
    assert.deepEqual(requests, ['POST /tasks', `GET /tasks/${id}`])
    assert.equal(result.code, interrupt ? 130 : 1)
    assert.include(result.stdout[0], 'Created api#42')
    const message = result.stderr.join('\n')
    assert.include(message, interrupt ? 'Stopped watching' : 'Watch failed')
    assert.include(message, `nigel task tail ${id} -f`)
    assert.notMatch(message, /task create|outcome_unknown/u)
  }
})

it('checks flags and modes before any prompt or request', async () => {
  let calls = 0
  await using server = await local((_, res) => {
    calls++
    res.destroy()
  })
  const io = {
    tty: true,
    readLine: async () => {
      calls++
      return undefined
    },
    env: { NIGEL_URL: server.url, NIGEL_TOKEN: token },
  }
  for (const args of [
    [...direct, '-f', '--json'],
    [...direct, '--json', '--follow'],
    ['create', '--body', '', '--body-file', '-'],
    ['create', '--start', '1'],
    ['create', '--label', ''],
    ['create', '--needs', 'bad'],
    ['create', '--needs', 'bad#name#1'],
    ['create', '--project', 'bad#'],
    ['create', '--title', 'one', '--title', 'two'],
    ['create', '--json'],
    ['create', '--project', project, '--creation-ref', 'bad'],
    [...direct, '--creation-ref', 'a1234567-1234-4321-8123-123456789abc'],
  ]) {
    const result = await invoke(args, io)
    assert.equal(result.code, 2, args.join(' '))
    if (args.includes('--json'))
      assert.equal(JSON.parse(result.stdout.join('\n')).error.code, 'usage')
  }
  for (const mode of [{ ci: true }, { tty: false }])
    assert.equal((await invoke(['create'], { ...io, ...mode })).code, 2)
  for (const supplied of [
    ['--project', 'api'],
    ['--title', 'Plan'],
  ]) {
    const stdin = Readable.from(['unread'])
    const result = await invoke(['create', ...supplied, '--body-file', '-'], {
      ...io,
      stdin,
    })
    assert.equal(result.code, 2)
    assert.include(result.stderr.join('\n'), '--project and --title')
    assert.equal(await text(stdin), 'unread')
  }
  assert.equal(calls, 0)
})

it('suggests only the local name, reviews supplied values and editor lines, and confirms once', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'create-'))
  await mkdir(join(dir.path, '.nigel'))
  await writeFile(join(dir.path, '.nigel/project.yaml'), 'name: api\n')
  const editor = join(dir.path, 'edit')
  await writeFile(editor, `#!/bin/sh\nprintf 'first\\n? Forged\\n' > "$1"\n`, {
    mode: 0o700,
  })
  const writes: unknown[] = []
  await using server = await local(async (req, res) => {
    writes.push(await json(req))
    res
      .writeHead(201, { 'content-type': 'application/json' })
      .end(JSON.stringify(reply))
  })
  const env = { NIGEL_URL: server.url, NIGEL_TOKEN: token, EDITOR: editor }
  const lines = ['', '/edit', 'maybe', '']
  const io = {
    env,
    tty: true,
    ascii: true,
    noColor: true,
    readLine: async () => lines.shift(),
  }
  const cwd = process.cwd()
  try {
    process.chdir(dir.path)
    const result = await invoke(
      [
        'create',
        '--title',
        'Plan',
        '--label',
        'red',
        '--needs',
        'api#3',
        '--start',
        'plan',
      ],
      io,
    )
    assert.equal(result.code, 0, result.stderr.join('\n'))
    assert.include(result.stdout[0], 'api')
    for (const part of [
      'Plan',
      'red',
      'api#3',
      'plan',
      '/edit',
      '  | ? Forged',
    ])
      assert.include(result.stdout.join('\n'), part)
    assert.lengthOf(
      result.stdout.filter((line) => line === '? Create task in api? (Y/n)'),
      2,
    )
    assert.deepInclude(writes[0], {
      title: 'Plan',
      project: 'api',
      body: 'first\n? Forged\n',
    })
    lines.push('Next', 'yes')
    const supplied = await invoke(
      ['create', '--project', 'api', '--body-file', '.nigel/project.yaml'],
      io,
    )
    assert.equal(supplied.code, 0)
    assert.notInclude(supplied.stdout.join('\n'), '/edit')
    assert.deepInclude(writes[1], { title: 'Next', body: 'name: api\n' })
    for (const answer of ['no', undefined, 'interrupt']) {
      const stop = new AbortController()
      let calls = 0
      const declined = await invoke(
        ['create', '--project', 'api', '--body', ''],
        {
          ...io,
          signal: stop.signal,
          readLine: async () => {
            if (++calls === 1) return 'Plan'
            if (answer === 'interrupt') stop.abort()
            return answer
          },
        },
      )
      assert.equal(declined.code, answer === 'interrupt' ? 130 : 1)
    }
    assert.lengthOf(writes, 2)
  } finally {
    process.chdir(cwd)
  }
})
