#!/usr/bin/env node
// The database library installs signal handlers that call process.exit.
// Only the CLI owns termination here: let the suite close and report first.
const stop = new AbortController()
const signals = ['SIGINT', 'SIGTERM']
for (const signal of signals) process.on(signal, () => stop.abort())
const keep = new Set(signals.flatMap((signal) => process.listeners(signal)))
await import('embedded-postgres')
for (const signal of signals) {
  for (const listener of process.listeners(signal)) {
    if (!keep.has(listener)) process.off(signal, listener)
  }
}
const { runCli } = await import('../src/cli/run.ts')
process.exitCode = await runCli(process.argv.slice(2), {
  stdout: console.log,
  stderr: console.error,
  signal: stop.signal,
})
