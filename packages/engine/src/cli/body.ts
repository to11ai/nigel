import { once } from 'node:events'
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addAbortSignal } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'
import {
  type GuardRequest,
  type GuardResult,
  startProcess,
} from '../sandbox/process-guard.mjs'
import { defaults } from '../store/defaults.ts'
import type { CliIo } from './run.ts'

export async function readBody(
  path: string,
  { signal, stdin = process.stdin }: CliIo,
) {
  const bytes =
    path === '-'
      ? await buffer(signal ? addAbortSignal(signal, stdin) : stdin)
      : await readFile(path, { signal })
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
    bytes,
  )
}

export async function editBody(io: CliIo) {
  const { env = {}, signal } = io
  const editor = env.VISUAL || env.EDITOR
  if (!editor) return { message: 'Set VISUAL or EDITOR to an executable.' }
  await using dir = await mkdtempDisposable(join(tmpdir(), 'nigel-'))
  const path = join(dir.path, 'comment.txt')
  await writeFile(path, '', { mode: 0o600, signal })
  signal?.throwIfAborted()
  const variables: Record<string, string> = {}
  for (const key of [
    'PATH',
    'HOME',
    'TERM',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'USER',
    'DISPLAY',
    'WAYLAND_DISPLAY',
    'XDG_RUNTIME_DIR',
    'XDG_CONFIG_HOME',
  ]) {
    if (env[key] !== undefined) variables[key] = env[key]
  }
  // Why a guard: the configured executable may be a wrapper. Keep its
  // entire group separate from the CLI while passing the terminal through.
  const guard = fileURLToPath(
    new URL('../sandbox/process-guard.mjs', import.meta.url),
  )
  const request: GuardRequest = {
    command: [editor, path],
    env: variables,
    cwd: process.cwd(),
    killDelayMs: defaults.local.killDelayMs,
  }
  const child = startProcess(
    [process.execPath, guard],
    {},
    {
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore', 'pipe', 0, 1, 2],
    },
  )
  const closed = once(child, 'close')
  const control = child.stdio?.[3]
  const unavailable = {
    message: 'Cannot start the editor. Check VISUAL or EDITOR.',
  }
  if (!(control instanceof Socket)) {
    if (child.pid) child.kill('SIGKILL')
    await closed
    return unavailable
  }
  let reply = ''
  let stopping = false
  const stop = () => {
    if (!stopping && !control.destroyed) control.write('stop\n')
    stopping = true
  }
  control.on('error', () => control.destroy())
  control.setEncoding('utf8').on('data', (chunk) => {
    reply += chunk
    if (reply.endsWith('\n')) stop()
  })
  control.write(`${JSON.stringify(request)}\n`)
  signal?.addEventListener('abort', stop)
  try {
    await closed
  } finally {
    signal?.removeEventListener('abort', stop)
  }
  if (signal?.aborted || !reply) return unavailable
  const result: GuardResult = JSON.parse(reply)
  if (result.kind === 'not_started') return unavailable
  if (result.kind === 'signaled') {
    if (result.signal === 'SIGINT') return 130
    if (result.signal === 'SIGTERM') return 143
    return {
      message: `The editor stopped (${result.signal}). No comment sent.`,
    }
  }
  if (result.code === 130 || result.code === 143) return result.code
  if (result.code !== 0)
    return {
      message: `The editor failed (exit ${result.code}). No comment sent.`,
    }
  try {
    return await readBody(path, io)
  } catch {
    return { message: 'Cannot read the edited draft. Save it as UTF-8.' }
  }
}
