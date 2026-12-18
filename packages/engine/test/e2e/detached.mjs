import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'

const home = process.argv[2]
if (!home) throw new Error('Expected a disposable home')
process.chdir(home)
if (!process.argv[3]) {
  spawn(process.execPath, [import.meta.filename, process.cwd(), 'child'], {
    detached: true,
    stdio: 'ignore',
    env: {},
  })
} else {
  // Bound the survivor even when the test process itself disappears.
  setTimeout(() => process.exit(1), 90000).unref()
  writeFileSync('ready', '')
  const timer = setInterval(() => {
    if (!existsSync('ready')) return clearInterval(timer)
    if (!existsSync('challenge')) return
    writeFileSync('answer', readFileSync('challenge'))
    clearInterval(timer)
  }, 50)
}
