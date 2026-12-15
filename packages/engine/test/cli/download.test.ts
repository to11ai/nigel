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
import { Effect, Schema } from 'effect'
import { expect, test, vi } from 'vitest'
import { TaskDetail } from '../../src/api/contract.ts'
import { type CliIo, runCli } from '../../src/cli/run.ts'
import { gateDigest } from '../../src/engine/digest.ts'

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
  steering: { messages: [], outstanding: 0, unconfirmedAtAttemptEnd: 0 },
  head: { task: id, cursor: 'end', hash: digest },
  streamCursor: 'end',
  createdCursor: 'first',
} satisfies typeof TaskDetail.Type

const bound = { ...file, cursor: 'e9.12345678' }
const other = { ...file, path: 'out/second.bin', cursor: 'e8.12345678' }
const opening = {
  task: id,
  gate: 'review',
  kind: 'approval',
  role: 'owner',
  entry: 1,
  deadline: '2026-01-01T00:00:00.000Z',
  salt: 'a'.repeat(32),
  subject: { files: [bound, other] },
}
const pin = Effect.runSync(gateDigest(opening))
const gate = {
  ...opening,
  subject: null,
  fileCount: 2,
  digest: pin,
  removed: false,
}

async function download(
  args: string[],
  io: Partial<CliIo> = {},
  send: (res: ServerResponse) => void = (res) => res.end(data),
  cwd?: string,
  inspect?: () => Partial<typeof TaskDetail.Type>,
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
    if (req.url?.endsWith('/gates/review')) {
      res.end(JSON.stringify({ ...opening, digest: pin }))
      return
    }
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
        Schema.encodeSync(TaskDetail)({
          ...task,
          files: [current],
          ...inspect?.(),
        }),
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

test('all publishes the catalogue snapshot at its relative paths', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'download-'))
  const destination = join(dir.path, 'saved')
  const result = await download(['--all', '-o', destination, '--json'])
  expect(result.code).toBe(0)
  expect(result.paths).toEqual([
    '/tasks/api%2342',
    `/tasks/${id}/files/${file.cursor}`,
  ])
  expect(JSON.parse(result.text)).toEqual({
    id,
    destination,
    files: [file],
    verified: true,
  })
  expect(await readFile(join(destination, file.path))).toEqual(data)
  expect(await readdir(dir.path)).toEqual(['saved'])
  expect(result.stderr).toEqual([])
  const plain = await download(['--all', '-o', join(dir.path, 'copy')])
  expect(plain.code).toBe(0)
  expect(plain.text).toContain('Verified 1 file · 4 B')
  expect(plain.text).toContain(join(dir.path, 'copy'))
  expect(plain.stderr).toEqual([])
})

test('an approval downloads only bound versions and rechecks the stable task', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'download-'))
  const destination = join(dir.path, 'saved')
  const result = await download(
    ['--approval', 'review', '--digest', pin, '-o', destination],
    {},
    undefined,
    undefined,
    () => ({ gates: [gate] }),
  )
  expect(result.paths).toEqual([
    '/tasks/api%2342',
    `/tasks/${id}/gates/review`,
    `/tasks/${id}/files/${bound.cursor}`,
    `/tasks/${id}/files/${other.cursor}`,
    `/tasks/${id}`,
  ])
  expect(result.code).toBe(0)
  expect(result.text).toContain('Verified 2 files · 8 B')
  expect(result.text).toContain(destination)
  expect(result.text).toContain(pin)
  expect(result.stderr).toEqual([])
  for (const f of [bound, other])
    expect(await readFile(join(destination, f.path))).toEqual(data)
  const copy = join(dir.path, 'copy')
  const json = await download(
    ['--approval', 'review', '-o', copy, '--json'],
    {},
    undefined,
    undefined,
    () => ({ gates: [gate] }),
  )
  expect(json.code).toBe(0)
  expect(json.stderr).toEqual([])
  expect(JSON.parse(json.text)).toMatchObject({
    id,
    destination: copy,
    verified: true,
    files: [bound, other],
    approval: { digest: pin, gate: 'review', fileCount: 2 },
  })
})

test.each([0, 1])(
  'a gate binding %i files cannot authorize a two-file manifest',
  async (fileCount) => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'download-'))
    const result = await download(
      ['--approval', 'review', '-o', join(dir.path, 'saved')],
      {},
      undefined,
      undefined,
      () => ({ gates: [{ ...gate, fileCount }] }),
    )
    expect(result.code).toBe(1)
    expect(result.paths.some((path) => path.includes('/files/'))).toBe(false)
    expect(await readdir(dir.path)).toEqual([])
  },
)

test('another writer cannot claim an empty destination at publication', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'download-'))
  const destination = join(dir.path, 'saved')
  const rename = fs.rename
  let claimed = false
  const race = vi
    .spyOn(fs, 'rename')
    .mockImplementationOnce(async (from, to) => {
      try {
        await fs.mkdir(destination)
        claimed = true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      await rename(from, to)
    })
  syncBuiltinESMExports()
  try {
    const result = await download(['--all', '-o', destination, '--force'])
    expect(claimed).toBe(false)
    expect(result.code).toBe(0)
    expect(await readFile(join(destination, file.path))).toEqual(data)
  } finally {
    race.mockRestore()
    syncBuiltinESMExports()
  }
})

test.each(['stale', 'reopened', 'removed', 'corrupt', 'interrupt'])(
  'an approval publishes nothing: %s',
  async (reason) => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'download-'))
    const controller = new AbortController()
    let transfers = 0
    const result = await download(
      [
        '--approval',
        'review',
        '-o',
        join(dir.path, 'saved'),
        '--json',
        ...(reason === 'stale' ? ['--digest', digest] : []),
      ],
      { signal: controller.signal },
      (res) => {
        transfers++
        if (transfers === 2 && reason === 'interrupt') controller.abort()
        res.end(
          transfers === 2 && reason === 'corrupt' ? Buffer.alloc(4) : data,
        )
      },
      undefined,
      () => ({
        gates: [
          transfers && reason === 'reopened'
            ? { ...gate, entry: 2, digest }
            : { ...gate, removed: transfers > 0 && reason === 'removed' },
        ],
      }),
    )
    expect(transfers).toBe(reason === 'stale' ? 0 : 2)
    expect(result.code).toBe(reason === 'interrupt' ? 130 : 1)
    expect(JSON.parse(result.text).error.code).toBe(
      {
        stale: 'digest_mismatch',
        reopened: 'digest_mismatch',
        removed: 'subject_removed',
        corrupt: 'file_integrity_error',
        interrupt: 'interrupted',
      }[reason],
    )
    expect(await readdir(dir.path)).toEqual([])
  },
)

test('a symlink substituted for a staged file cannot enter the published set', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'download-'))
  let transfers = 0
  const result = await download(
    ['--all', '-o', join(dir.path, 'saved')],
    {},
    async (res) => {
      if (++transfers === 2) {
        const [staging] = await readdir(dir.path)
        const path = join(dir.path, String(staging), file.path)
        await fs.unlink(path)
        await symlink(dir.path, path)
      }
      res.end(data)
    },
    undefined,
    () => ({ files: [file, other] }),
  )
  expect(transfers).toBe(2)
  expect(result.code).toBe(1)
  expect(await readdir(dir.path)).toEqual([])
})

test.each([false, true])(
  'conflicting file and directory paths fail before transfer, JSON: %s',
  async (json) => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'download-'))
    const files = [
      { ...file, path: 'report' },
      { ...other, path: 'report/part.bin' },
    ]
    const result = await download(
      ['--all', '-o', join(dir.path, 'saved'), ...(json ? ['--json'] : [])],
      {},
      undefined,
      undefined,
      () => ({ files: json ? files.toReversed() : files }),
    )
    expect(result.code).toBe(1)
    expect(result.paths).toEqual(['/tasks/api%2342'])
    expect(await readdir(dir.path)).toEqual([])
    if (json)
      expect(JSON.parse(result.text).error.paths).toEqual([
        'report',
        'report/part.bin',
      ])
    else
      expect(result.stderr.join('\n')).toContain(
        '  │ report\n  │ report/part.bin',
      )
  },
)

test('set downloads refuse unsafe paths and existing or linked destinations even with force', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'download-'))
  const link = join(dir.path, 'link')
  await symlink(dir.path, link)
  for (const [destination, path] of [
    [dir.path, file.path],
    [link, file.path],
    [join(link, 'new'), file.path],
    [join(dir.path, 'new'), '../escaped'],
    [join(dir.path, 'new'), 'out/../report'],
  ] as const) {
    const result = await download(
      ['--all', '-o', destination, '--force'],
      {},
      undefined,
      undefined,
      () => ({ files: [{ ...file, path }] }),
    )
    expect(result.code).toBe(1)
    expect(result.paths).toEqual(['/tasks/api%2342'])
    expect(await readdir(dir.path)).toEqual(['link'])
  }
})

test('offline help describes the selectors and the output alias', async () => {
  const result = await download(['--help', '--json'])
  expect(result.paths).toEqual([])
  const help = JSON.parse(result.text)
  expect(help.exactlyOneOf).toEqual(['path', '--cursor', '--all', '--approval'])
  expect(help.options).toContainEqual(
    expect.objectContaining({ name: '--output', aliases: ['-o'] }),
  )
})

test('wrong modes fail before connecting', async () => {
  for (const args of [
    [],
    ['--all'],
    ['--all', '-o', '-'],
    ['--all', '-o', 'out', file.path],
    ['--all', '--digest', digest, '-o', 'out'],
    ['--approval', 'review', '--all', '-o', 'out'],
    ['--approval', 'review', '--digest', 'invalid', '-o', 'out'],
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
