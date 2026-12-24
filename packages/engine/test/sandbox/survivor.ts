import { spawn } from 'node:child_process'
import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { directorySignal } from '../helpers/directory.ts'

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
  writeFileSync('pending', String(process.pid))
  renameSync('pending', 'survivor')
  await directorySignal('.', () => existsSync('release'), 10_000)
  writeFileSync('released', '')
}
