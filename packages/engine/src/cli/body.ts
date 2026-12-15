import { once } from 'node:events'
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addAbortSignal } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { startProcess } from '../sandbox/process-guard.mjs'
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
  if (!editor) return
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
  const child = startProcess([editor, path], variables, { stdio: 'inherit' })
  let timer: NodeJS.Timeout | undefined
  const stop = () => {
    if (child.kill('SIGTERM'))
      timer = setTimeout(
        () => child.kill('SIGKILL'),
        defaults.local.killDelayMs,
      )
  }
  signal?.addEventListener('abort', stop)
  try {
    const [code, killedBy] = await once(child, 'close')
    // The editor can receive the terminal interrupt before the CLI does.
    if (killedBy === 'SIGINT' || code === 130) return 130
    if (killedBy === 'SIGTERM' || code === 143) return 143
    if (code === 0 && !signal?.aborted) return await readBody(path, io)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
  }
}
