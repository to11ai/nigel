import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { scenarios } from '../packages/engine/test/e2e/scenarios.ts'

export type Run = {
  repository: { full_name: string }
  path: string
  event: string
  head_branch: string
  head_sha: string
  id: number
  run_attempt: number
  status: string
  conclusion: string
}

export function occurrence(run: Run) {
  return `Run ${run.id} attempt ${run.run_attempt} at ${run.head_sha}`
}

export function parseOccurrence(entry: string) {
  if (typeof entry !== 'string') return
  const match = /^Run ([1-9]\d*) attempt [1-9]\d* at ([a-f0-9]{40})$/.exec(
    entry,
  )
  if (match?.[2]) return { id: match[1], revision: match[2] }
}

export type Journal = {
  number: number | null
  evidence: string[]
  pending: string | null
  notification: 'missing owner' | 'sent' | 'failed'
}

function receipt(reply: unknown, field: 'number' | 'id') {
  const value = reply && typeof reply === 'object' && Reflect.get(reply, field)
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    throw new Error('Missing GitHub receipt')
  return value
}

async function claim(lock: string) {
  for (let retry = 0; ; retry++) {
    try {
      mkdirSync(lock)
      return
    } catch (error) {
      if (
        !(
          error instanceof Error &&
          'code' in error &&
          error.code === 'EEXIST'
        ) ||
        retry === 100
      )
        throw new Error('Investigation unavailable')
      await delay(50)
    }
  }
}

export function investigations({
  directory,
  owners,
  get,
  download,
  post,
  notify,
}: {
  directory: string
  owners: ReadonlyMap<string, string>
  get: (path: string) => Promise<Run>
  download: (
    path: string,
    name: string,
  ) => Promise<{
    repository: string
    runId: number
    name: string
    report: unknown
  }>
  post: (
    path: string,
    payload: { title?: string; body: string },
  ) => Promise<unknown>
  notify: (thread: string, message: string, key: string) => Promise<void>
}) {
  async function record(scenario: string, position: number, body: string) {
    const title = `Scheduled acceptance: ${scenario}${position ? ` case ${position}` : ''}`
    const file = join(directory, `${scenario}-${position}.json`)
    const lock = `${file}.lock`
    await claim(lock)
    try {
      const issue: Journal = existsSync(file)
        ? JSON.parse(readFileSync(file, 'utf8'))
        : {
            number: null,
            evidence: [],
            pending: null,
            notification: 'missing owner',
          }
      function save() {
        writeFileSync(`${file}.next`, JSON.stringify(issue), {
          mode: 0o600,
          flush: true,
        })
        renameSync(`${file}.next`, file)
      }
      // Why: GitHub may have accepted a POST even if its reply was lost.
      if (issue.pending) throw new Error('GitHub write unconfirmed')
      if (!issue.evidence.includes(body)) {
        issue.pending = body
        save()
        const path = '/repos/to11ai/nigel/issues'
        try {
          if (issue.number === null) {
            issue.number = receipt(await post(path, { title, body }), 'number')
          } else {
            receipt(
              await post(`${path}/${issue.number}/comments`, { body }),
              'id',
            )
          }
        } catch {
          throw new Error('GitHub write unconfirmed')
        }
        issue.pending = null
        issue.evidence.push(body)
        save()
      }
      if (issue.notification !== 'sent') {
        const owner = owners.get(scenario)
        if (!owner) issue.notification = 'missing owner'
        else {
          try {
            await notify(
              owner,
              `Investigate #${issue.number}: ${title}`,
              `to11ai/nigel:investigate:${issue.number}`,
            )
            issue.notification = 'sent'
          } catch {
            issue.notification = 'failed'
          }
        }
        save()
      }
      return { title, number: issue.number, notification: issue.notification }
    } finally {
      rmdirSync(lock)
    }
  }

  async function route(id: number, attempt: number) {
    if (
      !Number.isSafeInteger(id) ||
      id < 1 ||
      !Number.isSafeInteger(attempt) ||
      attempt < 1
    )
      return []
    const path = `/repos/to11ai/nigel/actions/runs/${id}`
    const run = await get(`${path}/attempts/${attempt}`)
    if (
      run.repository?.full_name !== 'to11ai/nigel' ||
      run.path !== '.github/workflows/deterministic.yml' ||
      run.event !== 'schedule' ||
      run.head_branch !== 'main' ||
      run.status !== 'completed' ||
      run.conclusion !== 'failure' ||
      typeof run.head_sha !== 'string' ||
      !/^[0-9a-f]{40}$/.test(run.head_sha) ||
      run.id !== id ||
      run.run_attempt !== attempt
    )
      return []
    const name = `deterministic-${id}-${attempt}`
    const artifact = await download(`${path}/artifacts`, name)
    const { report } = artifact
    if (
      artifact.repository !== run.repository.full_name ||
      artifact.runId !== run.id ||
      artifact.name !== name ||
      !report ||
      typeof report !== 'object' ||
      !('event' in report) ||
      report.event !== run.event ||
      !('revision' in report) ||
      report.revision !== run.head_sha ||
      !('attempt' in report) ||
      report.attempt !== run.run_attempt ||
      !('passed' in report) ||
      report.passed !== false ||
      !('scenarios' in report) ||
      !report.scenarios ||
      typeof report.scenarios !== 'object' ||
      Object.keys(report.scenarios).length !== scenarios.size
    )
      return []
    const states = new Map(Object.entries(report.scenarios))
    const failures: [string, number][] = []
    for (const [name, [, ...cases]] of scenarios) {
      const value = states.get(name)
      if (
        typeof value !== 'string' ||
        value.length !== cases.length ||
        /[^PF?]/.test(value)
      )
        return []
      for (const index of cases.keys()) {
        if (value[index] === 'F') failures.push([name, index + 1])
      }
    }
    if (!failures.length) failures.push(['suite', 0])
    const summary = occurrence(run)
    return Promise.all(
      failures.map(([name, position]) => record(name, position, summary)),
    )
  }
  return { route }
}
