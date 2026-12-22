#!/usr/bin/env node
import { once } from 'node:events'
import { openSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { text } from 'node:stream/consumers'
import { ReadStream } from 'node:tty'
import { postgresInstalled } from '../src/local/postgres-installation.ts'
import { startProcess } from '../src/sandbox/process-guard.mjs'

// The database library installs signal handlers that call process.exit.
// Only the CLI owns termination: close the deployment or suite first.
const stop = new AbortController()
const signals = ['SIGINT', 'SIGTERM']
const args = process.argv.slice(2)
const command = args.find((arg) => !arg.startsWith('-'))
const up = command === 'up'
function interrupt(signal) {
  if (up && stop.signal.aborted) process.exit(signal === 'SIGINT' ? 130 : 143)
  stop.abort(signal)
}
for (const signal of signals) process.on(signal, () => interrupt(signal))
const hooks = up ? [...signals, 'exit'] : signals
const keep = new Set(hooks.flatMap((signal) => process.listeners(signal)))
const shutdown = new Map()
// Leave a missing package for up to report after parsing the command.
if (command !== 'init' && command !== 'doctor' && (!up || postgresInstalled()))
  await import('embedded-postgres')
for (const signal of hooks) {
  for (const listener of process.listeners(signal)) {
    if (keep.has(listener)) continue
    process.off(signal, listener)
    shutdown.set(signal, listener)
  }
}
const { runCli } = await import('../src/cli/run.ts')
const { CI, NO_COLOR, TERM, LC_ALL, LC_CTYPE, LANG } = process.env
let writingBytes = false
let terminal
function keys(chunk) {
  for (const byte of chunk) if (byte === 3) interrupt('SIGINT')
}
function restore() {
  if (!terminal) return
  terminal.off('data', keys).pause().setRawMode(false)
  if (terminal !== process.stdin) terminal.destroy()
  terminal = undefined
}
process.exitCode = await runCli(args, {
  env: process.env,
  stdin: process.stdin,
  dataDir: () => process.env.NIGEL_DATA || join(homedir(), '.nigel'),
  stdout: console.log,
  stderr: console.error,
  writeBytes: (chunk) =>
    new Promise((resolve, reject) => {
      writingBytes = true
      process.stdout.once('error', reject)
      process.stdout.write(chunk, (error) => {
        writingBytes = false
        if (error) reject(error)
        else {
          process.stdout.off('error', reject)
          resolve()
        }
      })
    }),
  progress: (line) => process.stdout.write(`\r\x1b[2K${line}`),
  // Why after consent: readline owns the terminal during confirmation. Once
  // PostgreSQL starts, a terminal SIGINT would shut it down before the runner.
  foreground: async () => {
    // Redirection does not change the foreground group. A background job
    // must leave the shell's terminal alone even if it inherited a TTY.
    // Keep Ctrl+C from killing the probe before the CLI handles the signal.
    const ps = startProcess(
      ['/bin/ps', '-p', String(process.pid), '-o', 'pgid=', '-o', 'tpgid='],
      {},
      { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
    )
    const [[code], output] = await Promise.all([
      once(ps, 'close'),
      text(ps.stdout),
    ])
    stop.signal.throwIfAborted()
    const [group, foreground] = output.trim().split(/\s+/)
    if (code !== 0 || !foreground) throw new Error('Cannot inspect terminal')
    if (group !== foreground) return
    terminal = process.stdin.isTTY
      ? process.stdin
      : new ReadStream(openSync('/dev/tty', 'r'))
    process.once('exit', restore)
    terminal.setRawMode(true).on('data', keys).resume()
  },
  readLine: process.stdin.isTTY
    ? async (signal) => {
        const input = createInterface({
          input: process.stdin,
          output: process.stdout,
          signal,
        })
        input.on('SIGINT', () => interrupt('SIGINT'))
        try {
          for await (const line of input) return line
        } finally {
          input.close()
        }
      }
    : undefined,
  tty: Boolean(process.stdout.isTTY),
  columns: process.stdout.columns,
  errorTty: Boolean(process.stderr.isTTY),
  errorColumns: process.stderr.columns,
  ci: Boolean(CI),
  noColor: Boolean(NO_COLOR) || TERM === 'dumb',
  ascii:
    TERM === 'dumb' || /^(C|POSIX)$/i.test(LC_ALL || LC_CTYPE || LANG || ''),
  signal: stop.signal,
})
restore()
// Why hand the signal back after CLI cleanup: a blocked stdout write keeps
// Node alive. The database exit hook bounds the wait for stdio to drain.
if (stop.signal.aborted && writingBytes) {
  const exit = shutdown.get(stop.signal.reason)
  if (exit) await exit()
  else process.exit(process.exitCode)
}
