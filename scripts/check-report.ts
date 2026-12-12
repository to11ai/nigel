import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { closeSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { stripVTControlCharacters } from 'node:util'

const start = performance.now()
const args = process.argv.slice(2)
const filter = args.find((arg) => /^--filter=[@a-zA-Z0-9_./*-]+$/.test(arg))
const optional = args.includes('--optional')
const reproducer = filter
  ? `node scripts/check-report.ts '${filter}'${optional ? ' --optional' : ''}`
  : 'pnpm check'
let revision = 'unknown'
let evidence: string | null = null

type Task = {
  taskId: string
  directory: string
  execution?: { exitCode?: number }
}

function diagnosis(task: Task, log: string) {
  const prefix = `${task.taskId.replace('#', ':')}: `
  const lines = log
    .split('\n')
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length).trim())
  const detail = lines.join('\n')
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
  const failure =
    lines.find((line) => line.startsWith('FAIL ')) ??
    lines.find((line) => /^(✖ |× |AssertionError|Error:)/.test(line))
  const file = detail.match(
    /^(?:FAIL\s+(?:\|[^|]+\|\s+)?|test at )([\w./-]+\.test\.ts(?::\d+:\d+)?)/m,
  )?.[1]
  return {
    location: file
      ? [task.directory, file].filter(Boolean).join('/')
      : task.directory || null,
    rule: task.taskId,
    observed: failure ?? `${task.taskId} exited ${task.execution?.exitCode}`,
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
  const child = spawn(
    'pnpm',
    [
      'check',
      '--summarize',
      '--continue=dependencies-successful',
      ...(filter ? [filter] : []),
    ],
    { stdio: ['ignore', fd, fd] },
  )
  closeSync(fd)
  let interrupted = false
  function interrupt(signal: NodeJS.Signals) {
    interrupted = true
    child.kill(signal)
  }
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  const [code, signal] = await once(child, 'close')
  if (interrupted || signal || code >= 128)
    return {
      status: 'incomplete',
      observed: `Check interrupted (${signal ?? code})`,
    }
  const log = stripVTControlCharacters(readFileSync(path, 'utf8'))
  const summary = log.match(
    /^Summary:\s+.*(\.turbo\/runs\/[\w-]+\.json)\s*$/m,
  )?.[1]
  if (!summary)
    throw Error(
      log.match(/^.*(?:turbo\.json|ERROR|× | x |not found:).*$/m)?.[0] ??
        'Missing Turbo run summary',
    )
  const { tasks }: { tasks: Task[] } = JSON.parse(readFileSync(summary, 'utf8'))
  const failed = tasks.find((task) => task.execution?.exitCode)
  if ((failed?.execution?.exitCode ?? 0) >= 128)
    return { status: 'incomplete', observed: `${failed?.taskId} interrupted` }
  if ([126, 127].includes(failed?.execution?.exitCode ?? 0))
    throw Error(`${failed?.taskId} command unavailable`)
  if (failed) return { status: 'failed', ...diagnosis(failed, log) }
  if (code !== 0 || !tasks.every((task) => task.execution?.exitCode === 0))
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
result.observed =
  result.observed
    ?.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, ' ')
    .slice(0, 400) ?? 'No diagnostic'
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
