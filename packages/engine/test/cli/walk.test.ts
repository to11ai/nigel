import { existsSync } from 'node:fs'
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import { Schema } from 'effect'
import { expect, test } from 'vitest'
import { TaskDetail } from '../../src/api/contract.ts'
import { directorySignal } from '../helpers/directory.ts'
import { invoke, local } from './task.ts'

const id = 'tsk_01m904g9m0fparxt416r4hcvvb'
const head = { task: id, cursor: '9', hash: 'a'.repeat(64) }
function snapshot(numbers: number[]) {
  return Schema.encodeSync(TaskDetail)({
    id,
    head,
    project: 'prj1',
    projectName: 'api',
    number: 42,
    definitionVersion: 1,
    title: 'A change',
    labels: [],
    state: 'waiting',
    reason: null,
    stage: 'plan',
    visits: { plan: 1 },
    needs: [],
    run: null,
    queuedRun: null,
    gates: [],
    results: [],
    removedResults: [],
    files: [],
    questions: numbers.map((number) => ({
      number,
      run: 'run1',
      text: `Ask ${number}\n? Approve?\u202e`,
      asked: null,
    })),
    used: {
      activeMs: 0,
      tokens: [],
      costUsd: null,
      complete: 0,
      partial: 0,
      unknown: 0,
    },
    provisional: null,
    timeLimitMs: null,
    steering: { messages: [], outstanding: 0, unconfirmedAtAttemptEnd: 0 },
    streamCursor: 'stream',
    createdCursor: 'first',
  })
}

function terminal(url: string, lines: string) {
  return {
    tty: true,
    ascii: true,
    noColor: true,
    stdin: Object.assign(Readable.from([lines]), { isTTY: true }),
    env: { NIGEL_URL: url, NIGEL_TOKEN: 'example' },
  }
}

test('walks the opening set in order, leaving deferred and new questions for next time', async () => {
  const requests: unknown[] = []
  let open = [12, 9, 4, 7]
  await using api = await local(async (req, res) => {
    const body = await text(req)
    requests.push([req.url, body && JSON.parse(body)])
    res.writeHead(200, { 'content-type': 'application/json' })
    if (req.method === 'GET')
      return void res.end(JSON.stringify(snapshot(open)))
    open = req.url?.endsWith('answer') ? [9, 12, 15] : [12, 15]
    res.end(JSON.stringify({ head, cursor: '9' }))
  })
  const result = await invoke(
    ['answer', 'api#42'],
    terminal(api.url, '  \nblue\n/skip\n/later\n'),
  )
  expect(result.code).toBe(0)
  const output = result.stdout.join('\n')
  expect(output).toContain('Agent question 4 (1 of 4)')
  expect(output).toContain('  | Ask 4\n  | ? Approve?�')
  expect(output).not.toContain('Ask 7')
  expect(output).not.toContain('Ask 15')
  expect(output).toContain('Agent question 9 (3 of 4)')
  expect(output).toContain('Answered: 1, skipped: 1')
  expect(output).toContain('Remaining: 1, new: 1')
  expect(output).toContain(`nigel task answer ${id}`)
  expect(requests).toEqual([
    ['/tasks/api%2342', ''],
    [`/tasks/${id}/questions/4/answer`, { text: 'blue' }],
    [`/tasks/${id}`, ''],
    [`/tasks/${id}`, ''],
    [`/tasks/${id}/questions/9/skip`, ''],
    [`/tasks/${id}`, ''],
    [`/tasks/${id}`, ''],
  ])
})

test('only whole prompt lines are controls or escapes, never editor contents', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'walk-'))
  const editor = join(dir.path, 'write answer')
  await writeFile(editor, `#!/bin/sh\nprintf '/skip\\n//later\\n' > "$1"\n`, {
    mode: 0o700,
  })
  const values: string[] = []
  const open = [1, 2, 3, 4, 5, 6, 7, 8]
  await using api = await local(async (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    if (req.method === 'GET')
      return void res.end(JSON.stringify(snapshot(open)))
    values.push(JSON.parse(await text(req)).text)
    open.shift()
    res.end(JSON.stringify({ head, cursor: '9' }))
  })
  const io = terminal(
    api.url,
    '//edit\n//skip\n//later\n/skip this\n/other\n /later\n//other\n/edit\n',
  )
  const result = await invoke(['answer', id], {
    ...io,
    env: { ...io.env, EDITOR: editor },
  })
  expect(values).toEqual([
    '/edit',
    '/skip',
    '/later',
    '/skip this',
    '/other',
    ' /later',
    '//other',
    '/skip\n//later\n',
  ])
  expect(result.code).toBe(0)
  expect(result.stdout.join('')).toContain(`nigel task show ${id}`)
})

test('interrupting /edit lets the editor clean up without sending its draft', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'walk-'))
  const editor = join(dir.path, 'editor')
  await writeFile(
    editor,
    `#!/bin/sh
exec '${process.execPath}' '${join(import.meta.dirname, 'editor.ts')}' "$0" "$1"
`,
    { mode: 0o700 },
  )
  const requests: string[] = []
  await using api = await local((req, res) => {
    requests.push(req.method ?? '')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(snapshot([4])))
  })
  const stop = new AbortController()
  const io = terminal(api.url, '/edit\n')
  const walk = invoke(['answer', id], {
    ...io,
    env: { ...io.env, EDITOR: editor },
    signal: stop.signal,
  })
  const state = `${editor}.state`
  try {
    await directorySignal(dir.path, () => existsSync(state), 4000)
  } finally {
    stop.abort('SIGTERM')
    await walk
  }
  const result = await walk
  expect(result.code).toBe(143)
  expect(requests).toEqual(['GET'])
  expect(await readFile(state, 'utf8')).toBe('restored\n')
})

test.each([
  ['exit 1', 'Editor exited with status 1'],
  ['missing', 'Cannot start the editor'],
  [`printf '\\377' > "$1"`, 'Cannot read the draft as UTF-8'],
  ['rm "$1"', 'Cannot read the draft as UTF-8'],
  ['', 'Set VISUAL or EDITOR'],
])(
  'failed /edit asks again on the same question: %s',
  async (command, message) => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'walk-'))
    const editor = join(dir.path, 'editor')
    await writeFile(editor, `#!/bin/sh\necho draft > "$1"\n${command}\n`, {
      mode: 0o700,
    })
    const writes: unknown[] = []
    await using api = await local(async (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      if (req.method === 'GET')
        return void res.end(JSON.stringify(snapshot(writes.length ? [] : [4])))
      writes.push([req.url, JSON.parse(await text(req))])
      res.end(JSON.stringify({ head, cursor: '9' }))
    })
    const io = terminal(api.url, '/edit\nblue\n')
    const result = await invoke(['answer', id], {
      ...io,
      env: {
        ...io.env,
        EDITOR:
          command === 'missing'
            ? join(dir.path, 'missing')
            : command
              ? editor
              : undefined,
      },
    })
    expect(result.stderr.join('')).toContain(message)
    expect(result.code).toBe(0)
    expect(writes).toEqual([
      [`/tasks/${id}/questions/4/answer`, { text: 'blue' }],
    ])
  },
)

test.each(['kill -INT $$', 'exit 130'])(
  'editor reports interruption first: %s',
  async (interrupt) => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'walk-'))
    const editor = join(dir.path, 'editor')
    await writeFile(editor, `#!/bin/sh\necho draft > "$1"\n${interrupt}\n`, {
      mode: 0o700,
    })
    const requests: string[] = []
    await using api = await local((req, res) => {
      requests.push(req.method ?? '')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(snapshot([4])))
    })
    const io = terminal(api.url, '/edit\n')
    const result = await invoke(['answer', id], {
      ...io,
      env: { ...io.env, EDITOR: editor },
    })
    expect(result.code).toBe(130)
    expect(requests).toEqual(['GET'])
    expect(result.stderr.join('')).toContain(
      'Interrupted. Answered: 0, skipped: 0',
    )
    expect(result.stderr.join('')).not.toContain('Cannot edit')
  },
)

test.each(['typing', 'confirmed', 'pending'])(
  'Ctrl+C while %s counts only confirmed changes and never replays',
  async (phase) => {
    const stop = new AbortController()
    const stdin = Object.assign(new PassThrough(), { isTTY: true })
    stdin.write('blue\n/skip\n' + (phase === 'pending' ? 'yes\n' : ''))
    const output: string[] = []
    let reads = 0
    let writes = 0
    await using api = await local((req, res) => {
      req.resume()
      if (req.method === 'GET') reads++
      else if (++writes === 3) {
        req.on('end', () => stop.abort('SIGINT'))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify(
          req.method === 'GET' ? snapshot([2, 5, 8]) : { head, cursor: '9' },
        ),
      )
    })
    const result = await invoke(['answer', 'api#42'], {
      ...terminal(api.url, ''),
      stdin,
      signal: stop.signal,
      stdout: (line) => {
        output.push(line)
        if (phase === 'confirmed' && line.includes('Skipped question 5'))
          stop.abort('SIGINT')
        if (phase === 'typing' && line.includes('question 8')) {
          stdin.once('data', () => stop.abort('SIGINT'))
          stdin.write('partial')
        }
      },
    })
    expect(result.code).toBe(130)
    expect(reads).toBe(phase === 'confirmed' ? 2 : 3)
    expect(writes).toBe(phase === 'pending' ? 3 : 2)
    const report = [...output, ...result.stderr].join('\n')
    expect(report).toContain('Answered: 1, skipped: 1')
    expect(report).toContain(`nigel task answer ${id}`)
    expect(report).not.toContain('Remaining:')
    if (phase === 'pending') {
      expect(report).toMatch(/question 8.*may have been saved.*Inspect/i)
      expect(report).toContain(`nigel task show ${id}`)
    } else expect(report).not.toContain('outcome_unknown')
  },
)

test('a late answer reports the comment, continues and stops at an ended task', async () => {
  let writes = 0
  let reads = 0
  await using api = await local(async (req, res) => {
    await text(req)
    if (req.method === 'GET') {
      reads++
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify(
          writes === 2
            ? { ...snapshot([]), state: 'finished' }
            : snapshot([1, 2, 3]),
        ),
      )
      return
    }
    res.writeHead(409, { 'content-type': 'application/json' })
    const error =
      ++writes === 1
        ? {
            code: 'not_open',
            details: { state: 'answered', by: { kind: 'user', id: 'alice' } },
            committed: {
              type: 'comment.added',
              cursor: '12',
              destination: 'thread',
              masking: { replacements: 2 },
            },
          }
        : { code: 'task_ended' }
    res.end(JSON.stringify({ error: { ...error, message: 'Closed.' } }))
  })
  const result = await invoke(
    ['answer', id],
    terminal(api.url, 'blue\n/skip\nyes\n'),
  )
  expect(writes).toBe(2)
  expect(reads).toBe(3)
  expect(result.code).toBe(1)
  expect(result.stderr.join('')).toMatch(
    /alice[\s\S]*comment at 12[\s\S]*Masked possible secrets: 2[\s\S]*ended/,
  )
  expect(result.stdout.join('')).toContain('Answered: 0, skipped: 0')
  expect(result.stdout.join('')).not.toContain('Ask 3')
})

test('the walkthrough requires both terminals outside JSON and CI, and a number for files', async () => {
  const io = terminal('invalid', 'reply\n')
  for (const override of [
    { ci: true },
    { tty: false },
    { stdin: Readable.from(['yes\n']) },
  ]) {
    const result = await invoke(['answer', id], { ...io, ...override })
    expect(result.code).toBe(2)
    expect(result.stderr.join('')).toContain('[usage]')
  }
  const json = await invoke(['answer', id, '--json'], io)
  expect(json.code).toBe(2)
  expect(json.stderr).toEqual([])
  expect(JSON.parse(json.stdout.join('')).error.code).toBe('usage')
  expect((await invoke(['answer', id, '--body-file', '-'], io)).code).toBe(2)
  expect(io.stdin.readableDidRead).toBe(false)
})

test.each(['unfinished', '/skip'])(
  'EOF discards %s without Enter',
  async (fragment) => {
    let writes = 0
    await using api = await local(async (req, res) => {
      await text(req)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify(
          req.method === 'GET'
            ? snapshot([2, 8])
            : { head, cursor: String(++writes) },
        ),
      )
    })
    const result = await invoke(['answer', id], {
      ...terminal(api.url, `blue\n${fragment}`),
      noColor: false,
      ascii: false,
      columns: 12,
    })
    expect(writes).toBe(1)
    expect(result.code).toBe(1)
    expect(result.stderr.join('')).toContain('Answered: 1, skipped: 0')
    expect(result.stdout.join('')).toContain('  │ ? Approv\n  │ e?�')
    expect(result.stdout.join('')).toContain('\x1b[36m? Answer:')
  },
)

test('a late answer still exits 1 after a confirmed skip and shows the next decision', async () => {
  let writes = 0
  await using api = await local(async (req, res) => {
    await text(req)
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify(
          writes === 2
            ? {
                ...snapshot([]),
                state: 'needs_decision',
                reason: 'budget_time',
              }
            : snapshot([2, 8]),
        ),
      )
    } else if (++writes === 1) {
      res.writeHead(409, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          error: {
            code: 'not_open',
            message: 'Closed.',
            details: { state: 'skipped' },
            committed: {
              type: 'comment.added',
              destination: 'thread',
              cursor: '8',
            },
          },
        }),
      )
    } else {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ head, cursor: '9' }))
    }
  })
  const result = await invoke(
    ['answer', id],
    terminal(api.url, 'blue\n/skip\n'),
  )
  expect(result.code).toBe(1)
  const output = result.stdout.join('')
  expect(output).toContain('Answered: 0, skipped: 1')
  expect(output).toContain('active time limit')
  expect(output).toContain(`nigel task raise ${id}`)
})
