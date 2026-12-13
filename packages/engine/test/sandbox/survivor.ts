import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'

if (process.argv[2] !== 'outside') {
  const registration = readdirSync('..').find((name) =>
    name.startsWith('.nigel-work-'),
  )
  if (
    !registration ||
    JSON.parse(readFileSync(`../${registration}`, 'utf8')).guard !==
      process.ppid
  )
    throw new Error('Expected the process guard as parent.')
  process.kill(process.ppid, 'SIGKILL')
}

if (process.argv[2] === 'detached') {
  spawn(process.execPath, [import.meta.filename, 'outside'], {
    env: {},
    detached: true,
    stdio: 'ignore',
  }).unref()
} else {
  writeFileSync('survivor', String(process.pid))
  setInterval(() => {
    if (existsSync('release')) process.exit()
  }, 20)
  setTimeout(() => process.exit(), 10_000)
}
