import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { createInterface } from 'node:readline'
import { stripVTControlCharacters } from 'node:util'

const start = performance.now()
const args = process.argv.slice(2)
const filter = args.find((arg) => /^--filter=[@a-zA-Z0-9_./*-]+$/.test(arg))
const optional = args.includes('--optional')
const reproducer = filter
  ? `node scripts/check-report.ts "${filter}"${optional ? ' --optional' : ''}`
  : 'pnpm check'
let revision = 'unknown'
let evidence: string | null = null

type Task = {
  taskId: string
  directory: string
  execution?: { exitCode?: number | null }
}

function compact(text: string) {
  return stripVTControlCharacters(text)
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, ' ')
    .slice(0, 400)
}

// cmd.exe reports a missing command as 9009, even when no task started.
const windowsCommandNotFound = 9009

function interruptedExit(code: number) {
  return code >= 128 && code !== windowsCommandNotFound
}

function diagnosis(task: Task, log: string) {
  const prefix = `${task.taskId.replace('#', ':')}: `
  const lines = log
    .split('\n')
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length).trim())
    .filter(Boolean)
  const detail = lines.join('\n')
  const missing = lines.find(
    (line) =>
      line.startsWith('command not found: ') ||
      /^\S+: command not found$/.test(line) ||
      /^(?:\/bin\/)?(?:ba)?sh: .*: (?:command )?not found$/.test(line),
  )
  if (
    missing ||
    task.execution?.exitCode === 126 ||
    task.execution?.exitCode === 127 ||
    task.execution?.exitCode === windowsCommandNotFound
  )
    return {
      status: 'infrastructure_error',
      rule: task.taskId,
      observed: missing ?? `${task.taskId} command unavailable`,
    }
  const biome = detail.match(
    /^(.+?) (lint\/\S+|assist\/\S+|format|parse) .*━.*\n\s*× (.+)/m,
  )
  if (biome) return { location: biome[1], rule: biome[2], observed: biome[3] }
  const ts = detail.match(/^(.+)\((\d+),(\d+)\): error (TS\d+): (.+)/m)
  if (ts)
    return {
      location: `${task.directory}/${ts[1]}:${ts[2]}:${ts[3]}`,
      rule: ts[4],
      observed: ts[5],
    }
  let failure =
    detail.match(/^(?:FAIL|[✖×]) .+\n\w*Error(?: \[\w+\])?: .+/m)?.[0] ??
    lines.find((line) => line.startsWith('FAIL '))
  if (!failure) {
    // Why: stderr can deliver the assertion before stdout delivers the test title.
    const titles = lines.filter((line) => /^[✖×] /.test(line))
    const errors = lines.filter((line) => /^\w*Error(?: \[\w+\])?:/.test(line))
    failure =
      titles.length === 1 && errors.length === 1
        ? `${titles[0]}: ${errors[0]}`
        : (titles[0] ?? errors[0])
  }
  const file =
    failure?.match(/^FAIL .*?([\w./-]+\.test\.ts)/)?.[1] ??
    detail.match(/^(?:test at |❯ ).*?([\w./-]+\.test\.ts(?::\d+:\d+)?)/m)?.[1]
  return {
    location: file
      ? [task.directory, file].filter(Boolean).join('/')
      : task.directory || null,
    rule: task.taskId,
    observed:
      failure?.replace('\n', ': ') ??
      `${task.taskId} exited ${task.execution?.exitCode}`,
  }
}

async function check() {
  const git = (...args: string[]) =>
    execFileSync('git', args, { encoding: 'utf8' }).trim()
  revision = git('rev-parse', 'HEAD')
  if (git('status', '--porcelain')) revision += '-dirty'
  if (
    (optional && !filter) ||
    args.some(
      (arg) => arg !== filter && arg !== '--optional' && arg !== '--json',
    )
  )
    throw Error(
      'Usage: node scripts/check-report.ts [--json] [--filter=package [--optional]]',
    )
  mkdirSync('.turbo', { recursive: true })
  const path = `.turbo/check-${randomUUID()}.log`
  const fd = openSync(path, 'wx', 0o600)
  evidence = path
  // Why: Windows needs cmd.exe to launch pnpm.cmd. Only the validated filter varies.
  const windows = process.platform === 'win32'
  const child = spawn(
    windows ? 'cmd.exe' : 'pnpm',
    [
      ...(windows ? ['/d', '/s', '/c', 'pnpm'] : []),
      'check',
      '--summarize',
      '--log-order=stream',
      '--continue=dependencies-successful',
      ...(filter ? [filter] : []),
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  )
  let reported = false
  for (const input of [child.stdout, child.stderr]) {
    createInterface({ input }).on('line', (line) => {
      writeFileSync(fd, `${line}\n`)
      if (reported) return
      const message = compact(line)
      if (
        /:\s+(?:× |✖ |FAIL |ERROR |\[ELIFECYCLE\]|.*: error TS\d+:)/.test(
          message,
        )
      ) {
        console.error(message)
        reported = true
      }
    })
  }
  let interrupted = false
  function interrupt(signal: NodeJS.Signals) {
    interrupted = true
    if (
      windows &&
      child.pid &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      // Why: ending cmd.exe alone leaves pnpm and Turbo holding the output pipes.
      const stopped = spawnSync(
        `${process.env.SystemRoot}\\System32\\taskkill.exe`,
        ['/pid', String(child.pid), '/t', '/f'],
        { stdio: 'ignore', windowsHide: true },
      )
      if (stopped.status === 0) return
    }
    child.kill(signal)
  }
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  const [code, signal] = await once(child, 'close').finally(() => closeSync(fd))
  if (interrupted || signal || interruptedExit(code))
    return {
      status: 'incomplete',
      observed: `Check interrupted (${signal ?? code})`,
    }
  if (code === windowsCommandNotFound) throw Error('pnpm command unavailable')
  const log = stripVTControlCharacters(readFileSync(path, 'utf8'))
  const summary = log
    .replaceAll('\\', '/')
    .match(/^Summary:\s+.*(\.turbo\/runs\/[\w-]+\.json)\s*$/m)?.[1]
  if (!summary)
    throw Error(
      log.match(/^.*(?:turbo\.json|ERROR|× | x |not found:).*$/m)?.[0] ??
        'Missing Turbo run summary',
    )
  const { tasks }: { tasks: Task[] } = JSON.parse(readFileSync(summary, 'utf8'))
  let failed: ReturnType<typeof diagnosis> | undefined
  for (const task of tasks) {
    const exit = task.execution?.exitCode
    if (typeof exit !== 'number' || interruptedExit(exit))
      return {
        status: 'incomplete',
        observed: `${task.taskId} did not complete`,
      }
    if (exit !== 0) {
      const problem = diagnosis(task, log)
      if (!failed || problem.status === 'infrastructure_error') failed = problem
    }
  }
  if (failed) return { status: 'failed', ...failed }
  if (code !== 0)
    return { status: 'incomplete', observed: 'Check did not complete' }
  if (!tasks.length)
    return {
      status: optional ? 'not_applicable' : 'incomplete',
      observed: 'No tasks selected',
    }
  return { status: 'passed', observed: `${tasks.length} tasks passed` }
}

const result = await check().catch((error: Error) => ({
  status: 'infrastructure_error',
  observed: error.message,
}))
result.observed = compact(result.observed ?? 'No diagnostic')
const row = {
  check: 'check',
  rule: 'pnpm check',
  revision,
  location: null,
  durationMs: Math.round(performance.now() - start),
  reproducer,
  evidence,
  ...result,
}
if (args.includes('--json')) console.log(JSON.stringify(row))
else
  console.log(
    `${row.check} ${row.status}: ${row.rule} at ${row.revision} (${row.durationMs} ms)\n${row.location ? `${row.location}: ` : ''}${row.observed}\nReproduce: ${row.reproducer}\nEvidence: ${row.evidence ?? 'unavailable'}`,
  )
process.exitCode = row.status === 'passed' ? 0 : 1
