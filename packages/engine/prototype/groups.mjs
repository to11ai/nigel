// Throwaway Linux prototype. Run from the repository root with Node 26.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { startProcess } from '../src/sandbox/process-guard.mjs'

const [, , role, dir, scenario] = process.argv
const guardPath = resolve(
  import.meta.dirname,
  '../src/sandbox/process-guard.mjs',
)
const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
function sync(path) {
  const fd = openSync(path, 'r')
  fsyncSync(fd)
  closeSync(fd)
}
function inspect(folder) {
  let record
  try {
    record = JSON.parse(readFileSync(`${folder}/group`, 'utf8'))
  } catch {
    return 'hold: evidence unavailable'
  }
  if (
    record.attempt !== 'demo-1' ||
    record.boot !== boot ||
    !Number.isSafeInteger(record.group) ||
    record.group <= 1
  )
    return 'hold: identity mismatch'
  if (record.uncovered) return 'hold: outside coverage'
  try {
    process.kill(-record.group, 0)
    return 'hold: group present'
  } catch (e) {
    return e.code === 'ESRCH'
      ? 'clear: group absent'
      : 'hold: inspection failed'
  }
}
async function controller() {
  const g = startProcess(
    [process.execPath, guardPath],
    {},
    {
      detached: true,
      stdio: ['ignore', 'ignore', 'inherit', 'pipe', 'pipe', 'pipe', 'pipe'],
    },
  )
  const control = g.stdio[3]
  control.on('error', () => {})
  const crash = () => process.kill(process.pid, 'SIGKILL')
  if (scenario === 'before record') crash()
  const record = {
    attempt: 'demo-1',
    group: g.pid,
    boot,
    uncovered: scenario === 'known escape',
  }
  writeFileSync(`${dir}/temp`, JSON.stringify(record), {
    flag: 'wx',
    mode: 0o600,
  })
  sync(`${dir}/temp`)
  renameSync(`${dir}/temp`, `${dir}/group`)
  sync(dir)
  if (scenario === 'before dispatch') crash()
  const script = `import {writeFileSync} from 'node:fs';writeFileSync('started','yes');setTimeout(()=>writeFileSync('continued','yes'),450)`
  const detached = `import {spawn} from 'node:child_process';spawn(process.execPath,['--input-type=module','-e',${JSON.stringify(script)}],{env:{},detached:true,stdio:'ignore'}).unref();setTimeout(()=>{},1000)`
  const command = [
    process.execPath,
    '--input-type=module',
    '-e',
    scenario.includes('escape') ? detached : script,
  ]
  control.write(
    `${JSON.stringify({ command, env: {}, cwd: dir, killDelayMs: 100 })}\n`,
  )
  if (scenario === 'after dispatch') crash()
  for (let i = 0; !existsSync(`${dir}/started`); i++) {
    assert.ok(i < 500)
    await wait(5)
  }
  if (scenario === 'guard dies first') {
    g.kill('SIGKILL')
    await once(g, 'exit')
  }
  crash()
}
async function run() {
  const base = resolve('.amp/in/orb-backup')
  mkdirSync(base, { recursive: true })
  const dir = mkdtempSync(`${base}/PROTOTYPE-groups-`)
  for (const name of [
    'before record',
    'before dispatch',
    'after dispatch',
    'runner lost',
    'guard dies first',
    'known escape',
    'unknown escape',
  ]) {
    const folder = `${dir}/${name}`
    mkdirSync(folder)
    const runner = startProcess(
      [process.execPath, import.meta.filename, 'runner', folder, name],
      {},
      { stdio: 'inherit' },
    )
    const [, signal] = await once(runner, 'exit')
    assert.equal(signal, 'SIGKILL')
    const initial = inspect(folder)
    await wait(150)
    const first = inspect(folder)
    await wait(450)
    const last = inspect(folder)
    const started = existsSync(`${folder}/started`),
      continued = existsSync(`${folder}/continued`)
    console.log({ name, initial, first, last, started, continued })
    if (name.startsWith('before')) assert.equal(started, false)
    if (name === 'guard dies first') assert.equal(first, 'hold: group present')
    if (name === 'known escape') assert.equal(first, 'hold: outside coverage')
    assert.equal(
      continued,
      name === 'guard dies first' || name.includes('escape'),
    )
  }
  const folder = `${dir}/runner lost`
  for (const rec of [
    '{',
    JSON.stringify({ attempt: 'other', boot, group: process.pid }),
  ]) {
    writeFileSync(`${folder}/group`, rec)
    console.log('damaged or mismatched record:', inspect(folder))
    assert.ok(inspect(folder).startsWith('hold'))
  }
  rmSync(dir, { recursive: true })
}
if (role === 'runner') await controller()
else await run()
