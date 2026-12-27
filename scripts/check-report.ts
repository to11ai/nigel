import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { posix } from 'node:path'
import { createInterface } from 'node:readline'
import { stripVTControlCharacters } from 'node:util'
import { checkpoint, postgresFailure, waitClaims } from './checkpoint.ts'

const start = performance.now()
const args = process.argv.slice(2)
const ordinary = args.length === 1 && args[0] === '--actions=ordinary'
const actions = ordinary || (args.length === 1 && args[0] === '--actions')
let checkExit: number | null = null
let phase = 'check'
const logs = new Map([
  ['//#lint', '.turbo/turbo-lint.log'],
  ['//#test', '.turbo/turbo-test.log'],
  ['@nigel/engine#typecheck', 'packages/engine/.turbo/turbo-typecheck.log'],
  ['@nigel/engine#test', 'packages/engine/.turbo/turbo-test.log'],
])
let interrupted = false
let root: number | undefined
let rootTotal: number | undefined
let engine: number | undefined
const started = new Set<string>()
const finished = new Set<string>()
const boundaries = new Set<string>()
let nextCase = 0
let samples = 0

function progress(event: string) {
  if (!actions || interrupted || process.stderr.destroyed) return
  const ms = Math.min(999999999, Math.round(performance.now() - start))
  console.error(
    `check ${event} ms=${ms} root=${rootTotal ?? root ?? 'unknown'} engine=${engine ?? 'unknown'}`,
  )
}

function finish(task: string) {
  if (!started.has(task) || finished.has(task)) return
  finished.add(task)
  progress(`finish ${task}`)
}

// Why: Turbo streams task output without a completion footer. Its cache write
// follows task exit, even for a task with no declared outputs.
function observe(text: string) {
  // Why: Node repeats failures with their durations after the total.
  if (rootTotal === undefined && text.startsWith('//:test: ')) {
    const total = /^\/\/:test: ℹ tests (\d{1,6})$/.exec(text)
    if (total) rootTotal = Number(total[1])
    else if (/^\/\/:test: +[✔✖] .+ \(\d+(?:\.\d+)?ms\)$/.test(text))
      root = Math.min(999999, (root ?? 0) + 1)
  } else if (text.startsWith('@nigel/engine:test: ')) {
    const marker =
      /^@nigel\/engine:test: nigel-progress (database-start|database-ready|tests-start|cleanup-start|cleanup-end|case)$/.exec(
        text,
      )?.[1]
    if (
      marker &&
      started.has('@nigel/engine#test') &&
      !finished.has('@nigel/engine#test')
    ) {
      if (marker === 'case') {
        const now = performance.now()
        if (samples >= 60 || now < nextCase) return
        nextCase = now + 5000
        samples++
      } else if (boundaries.has(marker)) return
      else boundaries.add(marker)
      progress(marker)
      return
    }
    const file =
      /^@nigel\/engine:test: +✓ [| ](?:pure|database)[| ] .+\.test\.ts \((\d{1,6}) tests?(?: \| (\d{1,6}) skipped)?(?: \| (\d{1,6}) todo)?\) \d+ms$/.exec(
        text,
      )
    if (file) {
      const completed =
        Number(file[1]) - Number(file[2] ?? 0) - Number(file[3] ?? 0)
      if (completed >= 0) engine = Math.min(999999, (engine ?? 0) + completed)
    }
  }
  if (!text.includes('cache') && !text.includes(' ERROR ')) return
  for (const [task, log] of logs) {
    if (finished.has(task)) continue
    if (!started.has(task)) {
      const prefix = `${task.replace('#', ':')}: `
      if (!text.startsWith(prefix)) continue
      const message = text.slice(prefix.length)
      if (
        !/^cache (?:miss, executing|hit, replaying logs) [a-f0-9]{16}$/.test(
          message,
        )
      )
        continue
      started.add(task)
      progress(`start ${task}`)
      if (message.startsWith('cache hit')) finish(task)
      return
    }
    if (
      (/^\d{4}-\d\d-\d\dT[\d:.+-]+ /.test(text) &&
        text.endsWith(
          ` [DEBUG] turborepo_run_cache: caching outputs: outputs: TaskOutputs { inclusions: ["${log}"], exclusions: [] }`,
        )) ||
      (text.startsWith(`${task}:`) &&
        /^ +ERROR +command .+ exited \(\d+\)$/.test(
          text.slice(task.length + 1),
        ))
    )
      finish(task)
  }
}

const timings: object[] = []
let workers: number | null = null
let seed: number | null = null
let omittedCases: number | null = null

function integer(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null
}

const waitEvents = new Set([
  'task.created',
  'stage.entered',
  'run.queued',
  'run.spec',
  'run.started',
  'run.tools',
  'question.asked',
  'question.answered',
  'steering.delivered',
  'run.paused',
  'run.released',
  'run.lease_expired',
  'run.retried',
  'result.submitted',
  'result.rejected',
  'run.ended',
  'task.finished',
])

// Why: any test can print a reporter prefix. Rebuild each record from safe fields.
function collectTiming(text: string) {
  const match = /^@nigel\/engine:test: nigel-(settings|timing) (.+)$/.exec(text)
  if (!match?.[2]) return
  let data: Record<string, unknown>
  try {
    data = JSON.parse(match[2])
  } catch {
    return
  }
  if (!data || typeof data !== 'object') return
  if (match[1] === 'settings') {
    workers = integer(data.workers)
    seed = integer(data.seed)
    return
  }
  if ('omittedCases' in data) {
    omittedCases = integer(data.omittedCases)
    return
  }
  const { id, state, spans, wait } = data
  if (
    timings.length >= 16 ||
    typeof id !== 'string' ||
    !/^-?[0-9_]{1,64}$/.test(id) ||
    (state !== 'passed' && state !== 'failed' && state !== 'pending')
  )
    return
  timings.push({
    id,
    state,
    worker: integer(data.worker),
    start: integer(data.start),
    ms: integer(data.ms),
    omitted: integer(data.omitted),
    checkpoint: state === 'failed' ? checkpoint(data.checkpoint) : undefined,
    postgres: state === 'failed' ? postgresFailure(data.postgres) : undefined,
    wait:
      state === 'failed' &&
      wait &&
      typeof wait === 'object' &&
      'phase' in wait &&
      (wait.phase === 'initial' || wait.phase === 'completion') &&
      'events' in wait &&
      Array.isArray(wait.events)
        ? {
            phase: wait.phase,
            sessions: integer('sessions' in wait && wait.sessions),
            entered: integer('entered' in wait && wait.entered),
            returned: integer('returned' in wait && wait.returned),
            claims: waitClaims(data.file, wait),
            events: wait.events
              .slice(-16)
              .filter((type) => waitEvents.has(type)),
          }
        : undefined,
    spans: Array.isArray(spans)
      ? spans.slice(0, 16).flatMap((span) => {
          if (
            ![
              'setup',
              'drop',
              'fold',
              'scan',
              'remove',
              'e2e.review',
              'e2e.restart',
              'e2e.plan',
              'e2e.correction',
              'e2e.deviations',
              'e2e.merge',
              'e2e.outcome',
            ].includes(span?.phase)
          )
            return []
          return [
            {
              phase: span.phase,
              start: integer(span.start),
              ms: integer(span.ms),
              outcome: ['completed', 'interrupted', 'failed'].includes(
                span.outcome,
              )
                ? span.outcome
                : null,
            },
          ]
        })
      : null,
  })
}

const filter = args.find((arg) => /^--filter=[@a-zA-Z0-9_./*-]+$/.test(arg))
const optional = args.includes('--optional')
const reproducer = filter
  ? `node scripts/check-report.ts "${filter}"${optional ? ' --optional' : ''}`
  : 'pnpm check'
let revision = 'unknown'
let evidence: string | null = null
let selected: string[] = []
const failedTasks: string[] = []
const { locale, timeZone } = Intl.DateTimeFormat().resolvedOptions()
const conditions = {
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  locale,
  timeZone,
}

type Task = {
  taskId: string
  directory: string
  command?: string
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
  // Shell exits for HUP, INT, QUIT, KILL and TERM, plus Windows Ctrl+C.
  return [129, 130, 131, 137, 143, 0xc000013a].includes(code)
}

function location(directory: string, file: string) {
  return posix.join(directory.replaceAll('\\', '/'), file.replaceAll('\\', '/'))
}

// Walk from the checkout without following links, including dangling ones.
function fileState(cwd: string, directory: string, file: string) {
  if (
    process.platform !== 'win32' &&
    (directory.includes('\\') || file.includes('\\'))
  )
    return 'unknown'
  const parts = [
    ...(directory && directory !== '.' ? directory.split(/[\\/]/) : []),
    ...file.split(/[\\/]/),
  ]
  if (
    parts.some(
      (part) =>
        !part || part === '.' || part === '..' || /[:\0]|[. ]$/.test(part),
    )
  )
    return 'unknown'
  let path = cwd
  for (const [index, part] of parts.entries()) {
    path += `/${part}`
    try {
      const stat = lstatSync(path)
      if (index === parts.length - 1 && stat.isFile()) return 'file'
      if (!stat.isDirectory()) return 'unknown'
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT'
        ? 'absent'
        : 'unknown'
    }
  }
  return 'unknown'
}

function diagnosis(task: Task, log: string, cwd: string) {
  const prefix = `${task.taskId.replace('#', ':')}: `
  const lines = log
    .split('\n')
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length).trim())
    .filter(Boolean)
  const detail = lines.join('\n')
  const command = task.command?.trim().split(/\s+/, 1)[0]
  const missing = lines.find((line) => {
    const name =
      line.match(/^command not found: (\S+)$/)?.[1] ??
      line.match(
        /^(?:(?:\/bin\/)?(?:ba)?sh: (?:\d+: )?)?(\S+): (?:command )?not found$/,
      )?.[1]
    return name && name === command
  })
  if (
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
  if (biome)
    return {
      specific: true,
      location: biome[1],
      rule: biome[2],
      observed: biome[3],
    }
  const ts = detail.match(/^(.+)\((\d+),(\d+)\): error (TS\d+): (.+)/m)
  if (ts)
    return {
      specific: true,
      location: `${location(task.directory, ts[1] ?? '')}:${ts[2]}:${ts[3]}`,
      rule: ts[4],
      observed: ts[5],
    }
  // Why: a progress line can arrive between the FAIL heading and its assertion.
  const title = /^FAIL /m.test(detail) ? /^FAIL / : /^[✖×] /
  const error = /^\w*Error(?: \[\w+\])?:/
  const titles = lines.filter((line) => title.test(line))
  const errors = lines.filter((line) => error.test(line))
  const pair = lines.findIndex(
    (line, i) => title.test(line) && error.test(lines[i + 1] ?? ''),
  )
  let failure = titles[0] ?? errors[0]
  if (pair >= 0) failure = `${lines[pair]}: ${lines[pair + 1]}`
  else if (titles.length === 1 && errors.length === 1)
    failure = `${titles[0]}: ${errors[0]}`
  if (!failure && missing)
    return {
      status: 'infrastructure_error',
      rule: task.taskId,
      observed: missing,
    }
  const named = failure?.match(/^FAIL .*?([\w.\\/-]+\.test\.ts)/)?.[1]
  const files = [
    ...detail.matchAll(
      /^(?:test at |❯ ).*?([\w.\\/-]+\.test\.ts(?::\d+:\d+)?)/gm,
    ),
  ]
  const file = named ?? files[0]?.[1]
  const paired = lines[pair]
  const nodeSummary =
    paired?.startsWith('✖ ') &&
    titles.length === 3 &&
    titles[1] === '✖ failing tests:' &&
    titles[2] === paired &&
    files[0]?.[0].startsWith('test at ')
  const liveName = nodeSummary
    ? titles[0]?.replace(/ \(\d+(?:\.\d+)?ms\)$/, '')
    : undefined
  const uniqueTitle =
    pair < 0
      ? titles.length === 1 && titles[0] !== '✖ failing tests:'
      : paired !== '✖ failing tests:' &&
        (liveName === paired ||
          titles.every(
            (line) => line === paired || line === '✖ failing tests:',
          ))
  // Why: a test name can itself end in milliseconds. Require the reporter's summary.
  const progress = paired ?? titles[0]
  const heading = progress?.startsWith('FAIL ')
  const vitest = heading || progress?.startsWith('× ')
  // Why: the display location may contain only the suffix after a space.
  const summary = vitest
    ? detail.match(
        /^❯ (?:\|[^|]+\| )?(.+\.test\.ts) \(\d+ tests? \| 1 failed(?: \| [^)]+)?\) \d+ms$/m,
      )
    : null
  const source = heading
    ? progress?.match(/^FAIL +(?:\|[^|]+\| )?(.+?\.test\.ts)(?: > |$)/)?.[1]
    : summary?.[1]
  const testPath = (path: string) => {
    if (/^(?:[\\/]|[a-z]:)/i.test(path) || path.split(/[\\/]/).includes('..'))
      return undefined
    return process.platform === 'win32'
      ? location(task.directory, path)
      : posix.join(task.directory, path)
  }
  const vitestFile = source ? testPath(source) : undefined
  const samePath = (path: string) => testPath(path) === vitestFile
  const references = new Set<string>()
  const oneVitestFile =
    vitestFile !== undefined &&
    (!summary?.[1] || samePath(summary[1])) &&
    lines.every((line) => {
      if (line === summary?.[0] || !/^(?:❯ |test at ).*\.test\./.test(line))
        return true
      const frame = line.match(/^❯ (?:\|[^|]+\| )?(.+\.test\.ts)(:\d+:\d+)?$/)
      const path = frame?.[1]
      if (!path || path.split(/[\\/]/).includes('..')) return false
      if (frame?.[2]) references.add(vitestFile + frame[2])
      if (samePath(path)) return true
      // Why: Vitest separates a method and path with a space, also legal in paths.
      const suffix = path.match(
        /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)* (.+)$/,
      )?.[1]
      if (!frame?.[2] || !suffix || !samePath(suffix)) return false
      return (
        fileState(cwd, task.directory, suffix) === 'file' &&
        fileState(cwd, task.directory, path) === 'absent'
      )
    })
  // Keep every possible display location alongside the complete frame coordinates.
  if (oneVitestFile) {
    if (named) references.add(location(task.directory, named))
    for (const match of files)
      references.add(location(task.directory, match[1] ?? ''))
  }
  return {
    vitestFile,
    vitestLocations: oneVitestFile ? [...references].sort() : undefined,
    timedTitleLength:
      (oneVitestFile && !heading) || (nodeSummary && liveName !== paired)
        ? progress?.length
        : undefined,
    untimedNodeTitle: nodeSummary && liveName === paired,
    specific:
      (vitest ? oneVitestFile : files.length === 1) &&
      uniqueTitle &&
      errors.length === 1 &&
      /:\s*\S/.test(errors[0] ?? ''),
    location: file ? location(task.directory, file) : task.directory || null,
    rule: task.taskId,
    observed: failure ?? `${task.taskId} exited ${task.execution?.exitCode}`,
  }
}

export function taskFailure(task: Task, log: string, cwd: string) {
  const result = diagnosis(task, log, cwd)
  const observed = compact(result.observed ?? 'No diagnostic')
  return {
    status: 'failed',
    ...result,
    observed,
    comparable: result.specific === true && observed === result.observed,
  }
}

async function check() {
  const env = { ...process.env }
  if (ordinary) env.TURBO_TELEMETRY_DISABLED = '1'
  // Why: the check does not choose what Actions uploads or write runner commands.
  if (actions) {
    delete env.GITHUB_OUTPUT
    delete env.GITHUB_ENV
    delete env.GITHUB_PATH
    delete env.GITHUB_STEP_SUMMARY
  }
  const git = (...args: string[]) =>
    execFileSync('git', args, { env, encoding: 'utf8' }).trim()
  // Why: hooks can export another checkout's index and worktree.
  const local = new Set(git('rev-parse', '--local-env-vars').split(/\r?\n/))
  for (const key of Object.keys(env))
    if (local.has(key.toUpperCase())) delete env[key]
  revision = git('rev-parse', 'HEAD')
  if (!actions && git('status', '--porcelain')) revision += '-dirty'
  if (
    !actions &&
    ((optional && !filter) ||
      args.some(
        (arg) => arg !== filter && arg !== '--optional' && arg !== '--json',
      ))
  )
    throw Error(
      'Usage: node scripts/check-report.ts [--json] [--filter=package [--optional]]',
    )
  if (!actions) mkdirSync('.turbo', { recursive: true })
  const path = `.turbo/check-${randomUUID()}.log`
  const fd = actions ? null : openSync(path, 'wx', 0o600)
  if (!actions) evidence = path
  // Why: Windows needs cmd.exe to launch pnpm.cmd. Only the validated filter varies.
  const windows = process.platform === 'win32'
  const child = spawn(
    windows ? 'cmd.exe' : 'pnpm',
    [
      ...(windows ? ['/d', '/s', '/c', 'pnpm'] : []),
      ...(ordinary
        ? [
            'exec',
            'turbo',
            'run',
            '//#lint',
            '@nigel/engine#typecheck',
            '@nigel/engine#test',
          ]
        : ['check']),
      '--summarize',
      '--log-order=stream',
      ...(actions ? ['--verbosity=2'] : ['--continue=dependencies-successful']),
      ...(filter ? [filter] : []),
    ],
    {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: !windows,
    },
  )
  let reported = false
  let summaryLine = ''
  for (const input of [child.stdout, child.stderr]) {
    createInterface({ input }).on('line', (line) => {
      if (fd === null) {
        if (line.length > 4096) return
        const text = stripVTControlCharacters(line).trim()
        observe(text)
        if (text.startsWith('Summary:')) summaryLine = text
        else collectTiming(text)
        return
      }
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
  function interrupt(signal: NodeJS.Signals) {
    interrupted = true
    if (!windows && child.pid) {
      // Why: a descendant can hold the pipes open after pnpm exits.
      try {
        process.kill(-child.pid, signal)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      }
      return
    }
    if (
      windows &&
      child.pid &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      // Why: ending cmd.exe alone leaves pnpm and Turbo holding the output pipes.
      const stopped = spawnSync(
        `${env.SystemRoot}\\System32\\taskkill.exe`,
        ['/pid', String(child.pid), '/t', '/f'],
        { stdio: 'ignore', windowsHide: true },
      )
      if (stopped.status === 0) return
    }
    child.kill(signal)
  }
  process.on('SIGHUP', interrupt)
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  function cancel(message: unknown) {
    if (message === 'SIGHUP' || message === 'SIGINT' || message === 'SIGTERM')
      interrupt(message)
  }
  if (process.channel) process.on('message', cancel)
  let heartbeat: NodeJS.Timeout | undefined
  if (actions) {
    // Why: the Actions log reader can disappear before pnpm exits.
    process.stderr.on('error', () => process.stderr.destroy())
    progress('start')
    child.once('exit', () => progress('child-exit'))
    let ticks = 0
    heartbeat = setInterval(() => {
      progress('elapsed')
      if (++ticks === 40) clearInterval(heartbeat)
    }, 15000).unref()
  }
  const [code, signal] = await once(child, 'close').finally(() => {
    clearInterval(heartbeat)
    process.off('message', cancel)
    if (fd !== null) closeSync(fd)
  })
  progress('pipes-closed')
  checkExit = signal || interrupted ? code || 1 : code
  if (interrupted || signal || interruptedExit(code))
    return {
      status: 'incomplete',
      observed: `Check interrupted (${signal ?? code})`,
    }
  if (code === windowsCommandNotFound) throw Error('pnpm command unavailable')
  const log = actions
    ? summaryLine
    : stripVTControlCharacters(readFileSync(path, 'utf8'))
  const summary = log
    .replaceAll('\\', '/')
    .match(/^Summary:\s+.*(\.turbo\/runs\/[\w-]+\.json)\s*$/m)?.[1]
  if (!summary)
    throw Error(
      log.match(/^.*(?:turbo\.json|ERROR|× | x |not found:).*$/m)?.[0] ??
        'Missing Turbo run summary',
    )
  const { tasks }: { tasks: Task[] } = JSON.parse(readFileSync(summary, 'utf8'))
  if (actions) {
    for (const task of tasks)
      if (typeof task.execution?.exitCode === 'number') finish(task.taskId)
    const failed = tasks.find((task) => task.execution?.exitCode)
    if (failed && logs.has(failed.taskId)) phase = failed.taskId
  }
  selected = tasks.map((task) => task.taskId).sort()
  let failed: ReturnType<typeof taskFailure> | undefined
  for (const task of tasks) {
    const exit = task.execution?.exitCode
    if (typeof exit !== 'number' || interruptedExit(exit))
      return {
        status: 'incomplete',
        observed: `${task.taskId} did not complete`,
      }
    if (exit !== 0) {
      failedTasks.push(task.taskId)
      const problem = taskFailure(task, log, '.')
      if (!failed || problem.status === 'infrastructure_error') failed = problem
    }
  }
  if (failed) return failed
  if (code !== 0)
    return { status: 'incomplete', observed: 'Check did not complete' }
  if (!tasks.length)
    return {
      status: optional ? 'not_applicable' : 'incomplete',
      observed: 'No tasks selected',
    }
  return { status: 'passed', observed: `${tasks.length} tasks passed` }
}

async function report() {
  const result = await check().catch((error: Error) => ({
    status: 'infrastructure_error',
    observed: error.message,
  }))
  return {
    check: 'check',
    rule: 'pnpm check',
    revision,
    location: null,
    durationMs: Math.round(performance.now() - start),
    reproducer,
    evidence,
    conditions,
    tasks: selected,
    failedTasks,
    ...result,
    observed:
      'comparable' in result ? result.observed : compact(result.observed),
    comparable: 'comparable' in result && result.comparable,
  }
}
export type CheckReport = Awaited<ReturnType<typeof report>>
if (import.meta.main) {
  const row = await report()
  if (actions) {
    const sha = (value?: string) =>
      value && /^[a-f0-9]{40}$/.test(value) ? value : null
    const { CHECK_HEAD, CHECK_BASE, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT } =
      process.env
    console.log(
      JSON.stringify({
        run:
          GITHUB_RUN_ID && /^\d{1,20}$/.test(GITHUB_RUN_ID)
            ? GITHUB_RUN_ID
            : null,
        attempt:
          GITHUB_RUN_ATTEMPT && /^[1-9]\d{0,8}$/.test(GITHUB_RUN_ATTEMPT)
            ? Number(GITHUB_RUN_ATTEMPT)
            : null,
        head: sha(CHECK_HEAD),
        base: sha(CHECK_BASE),
        integration: sha(revision),
        exit: checkExit,
        phase,
        durationMs: row.durationMs,
        status: row.status,
        workers,
        seed,
        omittedCases,
        timings,
      }),
    )
    progress('report-complete')
  } else if (args.includes('--json')) console.log(JSON.stringify(row))
  else
    console.log(
      `${row.check} ${row.status}: ${row.rule} at ${row.revision} (${row.durationMs} ms)\n${row.location ? `${row.location}: ` : ''}${row.observed}\nReproduce: ${row.reproducer}\nEvidence: ${row.evidence ?? 'unavailable'}`,
    )
  process.exitCode = actions
    ? (checkExit ?? 1)
    : row.status === 'passed'
      ? 0
      : 1
}
