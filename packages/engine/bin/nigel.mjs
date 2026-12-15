#!/usr/bin/env node
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

// The database library installs signal handlers that call process.exit.
// Only the CLI owns termination here: let the suite close and report first.
const stop = new AbortController()
const signals = ['SIGINT', 'SIGTERM']
for (const signal of signals) process.on(signal, () => stop.abort(signal))
const keep = new Set(signals.flatMap((signal) => process.listeners(signal)))
const shutdown = new Map()
await import('embedded-postgres')
for (const signal of signals) {
  for (const listener of process.listeners(signal)) {
    if (keep.has(listener)) continue
    process.off(signal, listener)
    shutdown.set(signal, listener)
  }
}
const { runCli } = await import('../src/cli/run.ts')
const { CI, NO_COLOR, TERM, LC_ALL, LC_CTYPE, LANG } = process.env
let writingBytes = false
process.exitCode = await runCli(process.argv.slice(2), {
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
  readLine: process.stdin.isTTY
    ? async (signal) => {
        const input = createInterface({
          input: process.stdin,
          output: process.stdout,
          signal,
        })
        input.on('SIGINT', () => stop.abort('SIGINT'))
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
// Why hand the signal back after CLI cleanup: a blocked stdout write keeps
// Node alive. The database exit hook bounds the wait for stdio to drain.
if (stop.signal.aborted && writingBytes) {
  const exit = shutdown.get(stop.signal.reason)
  if (exit) await exit()
  else process.exit(process.exitCode)
}
