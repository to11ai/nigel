import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import fs, {
  mkdtempDisposable,
  readdir,
  readFile,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Schema } from 'effect'
import { expect, test, vi } from 'vitest'
import { TaskDetail } from '../../src/api/contract.ts'
import { type CliIo, runCli } from '../../src/cli/run.ts'

const id = 'tsk_01m904g9m0fparxt416r4hcvvb'
const data = Buffer.from([0, 255, 10, 1])
const digest = createHash('sha256').update(data).digest('hex')
const file = {
  path: 'out/report.bin',
  size: 4,
  stage: 'check',
  digest,
  cursor: 'ea.12345678',
  trust: 'external',
}
const task = {
  id,
  project: 'prj1',
  projectName: 'api',
  number: 42,
  definitionVersion: 1,
  title: 'Example',
  labels: [],
  state: 'finished',
  reason: null,
  stage: null,
  visits: {},
  needs: [],
  run: null,
  queuedRun: null,
  gates: [],
  questions: [],
  results: [],
  removedResults: [],
  files: [file],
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
  steering: { outstanding: 0, unconfirmedAtAttemptEnd: 0 },
  head: { task: id, cursor: 'end', hash: digest },
  streamCursor: 'end',
  createdCursor: 'first',
} satisfies typeof TaskDetail.Type

async function download(
  args: string[],
  io: Partial<CliIo> = {},
  send: (res: ServerResponse) => void = (res) => res.end(data),
  cwd?: string,
) {
  const paths: string[] = []
  let current = file
  const server = createServer((req, res) => {
    paths.push(req.url ?? '')
    if (req.url?.endsWith('/events/foreign')) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          error: {
            code: 'invalid_cursor',
            field: 'cursor',
            message: 'Invalid cursor. example',
          },
        }),
      )
      return
    }
    if (req.url?.includes('/files/')) {
      current = { ...file, cursor: 'eb.12345678', digest: 'b'.repeat(64) }
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': 4,
        'content-disposition': 'attachment',
        'cache-control': 'private, no-store',
        'content-security-policy': 'sandbox',
        'x-content-type-options': 'nosniff',
        'content-digest': `sha-256=:${Buffer.from(digest, 'hex').toString('base64')}:`,
        etag: `"${id}:${req.url.split('/').at(-1)}:${digest}"`,
      })
      send(res)
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    if (req.url?.includes('/events/')) {
      res.end(
        JSON.stringify({
          task: req.url.endsWith('/mismatch')
            ? 'tsk_01m904g9m0fparxt416r4hcvvc'
            : id,
          cursor: req.url.split('/').at(-1),
          class: 'process',
          type: 'artifact.added',
          v: 1,
          actor: { kind: 'agent', id: 'planner' },
          trust: 'agent',
          payload: { path: 'old/previous.bin', size: 4, stage: 'plan', digest },
          hash_v: 1,
          hash: digest,
          prev_hash: digest,
          payload_hash: digest,
          at: '2026-01-01T00:00:00.000Z',
        }),
      )
      return
    }
    res.end(
      JSON.stringify(
        Schema.encodeSync(TaskDetail)({ ...task, files: [current] }),
      ),
    )
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  await using listener = server
  const address = listener.address()
  if (!address || typeof address === 'string') throw Error('No port')
  const stdout: string[] = []
  const stderr: string[] = []
  const argv = ['task', 'download', 'api#42', ...args]
  const env = {
    NIGEL_URL: `http://127.0.0.1:${address.port}`,
    NIGEL_TOKEN: 'example',
  }
  if (cwd) {
    const bin = fileURLToPath(new URL('../../bin/nigel.mjs', import.meta.url))
    const result = await promisify(execFile)(process.execPath, [bin, ...argv], {
      env,
      cwd,
    })
    return {
      code: 0,
      text: result.stdout,
      stderr: result.stderr.split('\n').filter(Boolean),
      paths,
    }
  }
  const code = await runCli(argv, {
    env,
    stdout: (s) => stdout.push(s),
    stderr: (s) => stderr.push(s),
    ...io,
  })
  return { code, text: stdout.join('\n'), stderr, paths }
}

test('a path replacement during transfer cannot change the selected version', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'download-'))
  const destination = join(dir.path, 'saved')
  const result = await download([file.path, '--output', destination, '--json'])
  expect(result.code).toBe(0)
  expect(result.paths).toEqual([
    '/tasks/api%2342',
    `/tasks/${id}/files/${file.cursor}`,
  ])
  expect(JSON.parse(result.text)).toMatchObject({
    ...file,
    id,
    destination,
    verified: true,
  })
  expect(await readFile(destination)).toEqual(data)
  expect(await readdir(dir.path)).toEqual(['saved'])
})

test('the executable saves a retained attachment under its original basename', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'download-'))
  const result = await download(
    ['--cursor', 'e9.12345678'],
    {},
    undefined,
    dir.path,
  )
  expect(result.paths).toEqual([
    '/tasks/api%2342',
    `/tasks/${id}/events/e9.12345678`,
    `/tasks/${id}/files/e9.12345678`,
  ])
  expect(result.text).toMatch(/Verified.*4 B\n {2}│ previous.bin/)
  expect(await readFile(join(dir.path, 'previous.bin'))).toEqual(data)
})

test('a short reference cannot download an event from a different task', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'download-'))
  const result = await download([
    '--cursor',
    'mismatch',
    '-o',
    join(dir.path, 'saved'),
    '--json',
  ])
  expect(result.paths).toEqual([
    '/tasks/api%2342',
    `/tasks/${id}/events/mismatch`,
  ])
  expect(result.code).toBe(1)
  expect(JSON.parse(result.text).error.code).toBe('incompatible_reply')
  expect(await readdir(dir.path)).toEqual([])
})

test('only explicit consent replaces a regular file, never a symlink', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'download-'))
  const dest = join(dir.path, 'old')
  const alias = join(dir.path, 'alias')
  await writeFile(dest, 'old')
  await symlink(dest, alias)
  const args = [file.path, '-o', dest]
  const terminal = { tty: true, readLine: async () => 'yes' }
  for (const io of [{}, { ...terminal, ci: true }, { tty: true }]) {
    const result = await download(args, io)
    expect(result.code).toBe(1)
    expect(result.text).toBe('')
    expect(result.paths).toHaveLength(1)
  }
  expect((await download([...args, '--json'], terminal)).code).toBe(1)
  expect(
    (await download([file.path, '-o', alias, '--force'])).paths,
  ).toHaveLength(1)
  for (const answer of ['', 'n', undefined]) {
    const result = await download(args, {
      ...terminal,
      readLine: async () => answer,
    })
    expect(result.text).toContain('(y/N)')
    expect(result.code).toBe(1)
  }
  const stop = new AbortController()
  const interrupted = await download(args, {
    ...terminal,
    signal: stop.signal,
    readLine: async () => {
      stop.abort('SIGINT')
      return undefined
    },
  })
  expect(interrupted.code).toBe(130)
  expect(interrupted.paths).toHaveLength(1)
  expect(await readFile(dest, 'utf8')).toBe('old')
  expect((await download(args, terminal)).code).toBe(0)
  expect(await readFile(dest)).toEqual(data)
  await writeFile(dest, 'again')
  expect((await download([...args, '--force'])).code).toBe(0)
  expect(await readFile(dest)).toEqual(data)
})

test.each(['before', 'after', 'delayed'])(
  'publication preserves the right bytes across rename: %s',
  async (when) => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'download-'))
    const dest = join(dir.path, 'report')
    const replacement = join(dir.path, 'replacement')
    await writeFile(dest, 'confirmed')
    if (when !== 'delayed') await writeFile(replacement, 'newer')
    const rename = fs.rename
    const race = vi
      .spyOn(fs, 'rename')
      .mockImplementationOnce(async (from, to) => {
        if (when === 'before') await rename(replacement, dest)
        await rename(from, to)
        if (when === 'delayed') await delay(50)
        if (when === 'after') await rename(replacement, dest)
      })
    syncBuiltinESMExports()
    try {
      const result = await download([
        file.path,
        '-o',
        dest,
        '--force',
        '--json',
      ])
      if (when === 'delayed') {
        expect(result.code).toBe(0)
        expect(await readFile(dest)).toEqual(data)
        expect(await readdir(dir.path)).toEqual(['report'])
        return
      }
      expect(await readFile(dest, 'utf8')).toBe('newer')
      expect(result.code).toBe(1)
      if (when === 'after') {
        const backup = JSON.parse(result.text).error.backup
        expect(await readFile(backup, 'utf8')).toBe('confirmed')
      } else expect(await readdir(dir.path)).toEqual(['report'])
    } finally {
      race.mockRestore()
      syncBuiltinESMExports()
    }
  },
)

test.each(['unlink', 'rmdir'] as const)(
  'a failed backup %s reports publication and any surviving original',
  async (operation) => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'download-'))
    const dest = join(dir.path, 'old')
    await writeFile(dest, 'original')
    const cleanup = vi.spyOn(fs, operation).mockRejectedValueOnce(Error('busy'))
    syncBuiltinESMExports()
    try {
      const result = await download([
        file.path,
        '-o',
        dest,
        '--force',
        '--json',
      ])
      expect(result.code).toBe(1)
      expect(await readFile(dest)).toEqual(data)
      const { error } = JSON.parse(result.text)
      expect(error.message).toContain('Verified download saved')
      if (operation === 'unlink')
        expect(await readFile(error.backup, 'utf8')).toBe('original')
      else expect(error.backup).toBeUndefined()
    } finally {
      cleanup.mockRestore()
      syncBuiltinESMExports()
    }
  },
)

test('corruption and interruption discard staging and leave the original intact', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'download-'))
  const dest = join(dir.path, 'old')
  await writeFile(dest, 'old')
  const args = [file.path, '-o', dest, '--force', '--json']
  const corrupt = await download(args, {}, (res) => res.end('oops'))
  expect(corrupt.code).toBe(1)
  expect(JSON.parse(corrupt.text).error.code).toBe('file_integrity_error')
  const stop = new AbortController()
  const interrupted = await download(args, { signal: stop.signal }, (res) => {
    res.write(data.subarray(0, 2))
    setTimeout(() => stop.abort('SIGINT'), 20)
  })
  expect(interrupted.code).toBe(130)
  expect(JSON.parse(interrupted.text).error.code).toBe('interrupted')
  expect(await readFile(dest, 'utf8')).toBe('old')
  expect(await readdir(dir.path)).toEqual(['old'])
})

test('streamed bytes stay separate from diagnostics, including a late digest failure', async () => {
  const chunks: Uint8Array[] = []
  const io = {
    writeBytes: async (chunk: Uint8Array) => {
      chunks.push(chunk)
    },
  }
  const args = [file.path, '-o', '-']
  const corrupt = await download(args, io, (res) => res.end('oops'))
  expect(corrupt.code).toBe(1)
  expect(Buffer.concat(chunks).toString()).toBe('oops')
  expect(corrupt.text).toBe('')
  expect(corrupt.stderr.join('')).toContain('file_integrity_error')
  chunks.length = 0
  const ok = await download(args, io)
  expect(ok.code).toBe(0)
  expect(ok.text).toBe('')
  expect(Buffer.concat(chunks)).toEqual(data)
  expect(ok.stderr.join('')).toContain('Verified')
})

test('the server validates opaque cursors and JSON keeps the field without echoing credentials', async () => {
  const result = await download(['--cursor', 'foreign', '--json'])
  expect(result.code).toBe(1)
  expect(JSON.parse(result.text).error).toMatchObject({
    code: 'invalid_cursor',
    field: 'cursor',
  })
  expect(result.text).not.toContain('example')
})

test.each(['--output', '-o', '--cursor'])(
  'rejects %s before the download command instead of dropping its value',
  async (option) => {
    const code = await runCli(['task', option, 'download', id, file.path], {
      stdout: vi.fn(),
      stderr: vi.fn(),
    })
    expect(code).toBe(2)
  },
)

test('offline help describes the two selectors and the output alias', async () => {
  const result = await download(['--help', '--json'])
  expect(result.paths).toEqual([])
  const help = JSON.parse(result.text)
  expect(help.exactlyOneOf).toEqual(['path', '--cursor'])
  expect(help.options).toContainEqual(
    expect.objectContaining({ name: '--output', aliases: ['-o'] }),
  )
})

test('wrong modes fail before connecting', async () => {
  for (const args of [
    [],
    [file.path, '--cursor', file.cursor],
    ['--cursor'],
    [file.path, '-o', 'a', '--output', 'b'],
    [file.path, '-o', '-', '--json'],
    [file.path, '-o', '-'],
  ]) {
    const result = await download(args, { tty: !args.includes('--json') })
    expect(result.paths).toEqual([])
    expect(result.code).toBe(2)
    if (args.includes('--json'))
      expect(JSON.parse(result.text).error.code).toBe('usage')
  }
})

test('only slow terminal downloads report bytes and percent, then clear progress', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'download-'))
  const lines: string[] = []
  const io = {
    tty: true,
    progress: (s: string) => lines.push(s),
  }
  const args = [file.path, '-o', join(dir.path, 'saved'), '--force']
  expect((await download(args, io)).code).toBe(0)
  expect(lines).toEqual([])
  const slow = (res: ServerResponse) => {
    res.write(data.subarray(0, 2))
    setTimeout(() => res.end(data.subarray(2)), 850)
  }
  expect((await download(args, io, slow)).code).toBe(0)
  expect(lines.join('')).toMatch(/2 B.*50%/)
  expect(lines.at(-1)).toBe('')
  lines.length = 0
  expect((await download([...args, '--json'], io, slow)).code).toBe(0)
  expect(lines).toEqual([])
  expect((await download(args, { ...io, ascii: true }, slow)).code).toBe(0)
  expect(lines).toEqual([])
})
