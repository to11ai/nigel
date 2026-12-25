import { spawn } from 'node:child_process'
import {
  existsSync,
  readFileSync,
  renameSync,
  watch,
  writeFileSync,
} from 'node:fs'

const home = process.argv[2]
if (!home) throw new Error('Expected a disposable home')
process.chdir(home)
if (process.argv[3] === 'detach') {
  spawn(process.execPath, [import.meta.filename, process.cwd(), 'child'], {
    detached: true,
    stdio: 'ignore',
    env: {},
  })
} else {
  /* external deadline: stop the survivor if the test disappears */ setTimeout(
    () => process.exit(1),
    90000,
  ).unref()
  const watcher = watch('.', () => {
    if (!existsSync('ready')) return watcher.close()
    if (!existsSync('challenge')) return
    watcher.close()
    writeFileSync('answer.tmp', readFileSync('challenge'))
    renameSync('answer.tmp', 'answer')
  })
  writeFileSync('ready', '')
}
