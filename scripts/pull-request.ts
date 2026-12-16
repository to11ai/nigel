import { AssertionError } from 'node:assert/strict'
import { checkPullRequest } from './handoffs.ts'

type Request = {
  task: string
  repository: string
  head: string
  target: string
  parent: number
  ticket: number
  changesDesign: boolean
  body: string
}

export type Pull = {
  repository: string
  branch: string
  head: string
  target: string
  number: number
  state: 'open' | 'closed' | 'merged'
  body: string
  summary: string | null
}

type Write = number | 'unknown'
type GitHub = {
  read(
    repository: string,
    branch: string,
  ): { head: string; pulls: readonly Pull[] } | 'unknown'
  create(pull: Omit<Pull, 'number' | 'state'>): Write
  update(expected: Pull, body: string, summary: string): Write
}

function decision(reason: string) {
  return { status: 'needs_decision', reason } as const
}

export function intactSummary(
  pull: Pull,
  task: string,
): pull is Pull & { summary: string } {
  const start = `<!-- nigel:${task} -->`
  const end = `<!-- /nigel:${task} -->`
  return (
    !!pull.summary?.startsWith(`${start}\n`) &&
    pull.summary.endsWith(`\n${end}`) &&
    pull.body.includes(pull.summary) &&
    pull.body.indexOf(start) === pull.body.lastIndexOf(start) &&
    pull.body.indexOf(end) === pull.body.lastIndexOf(end)
  )
}

export function pullRequest(input: Request, github: GitHub) {
  const { repository, task, head, target, body } = input
  if (
    !/^tsk_[0-7][0-9a-hjkmnp-tv-z]{25}$/.test(task) ||
    !/^[\w-]+\/(?!\.{1,2}$)[\w.-]+$/.test(repository) ||
    !/^[a-f0-9]{40}$/.test(head) ||
    !target.trim() ||
    target === `task/${task}`
  )
    return decision('Supply the task, repository, reviewed head and target')
  if (input.parent === input.ticket)
    return decision('A ticket cannot be its own parent')
  try {
    const findings = checkPullRequest(input.parent, input)
    if (findings.length) return decision(findings.join('; '))
  } catch (error) {
    if (error instanceof AssertionError) return decision(error.message)
    throw error
  }
  const branch = `task/${task}`
  const start = `<!-- nigel:${task} -->`
  const end = `<!-- /nigel:${task} -->`
  if (body.includes('<!--'))
    return decision('Remove HTML comments from the factory summary')
  const summary = `${start}\n${body}\n${end}`
  let written: Write | undefined
  for (const verify of [false, true]) {
    if (written === 'unknown')
      return decision('Unknown pull request write outcome')
    const snapshot = github.read(repository, branch)
    if (snapshot === 'unknown')
      return decision('Incomplete pull request history')
    if (snapshot.head !== head) return decision('Task branch moved')
    const [pull] = snapshot.pulls
    if (snapshot.pulls.length === 0 && !verify) {
      written = github.create({
        repository,
        branch,
        head,
        target,
        body: summary,
        summary,
      })
      continue
    }
    if (
      !pull ||
      snapshot.pulls.length !== 1 ||
      !Number.isSafeInteger(pull.number) ||
      pull.number < 1 ||
      (verify && pull.number !== written) ||
      pull.repository !== repository ||
      pull.branch !== branch ||
      pull.head !== head ||
      pull.target !== target
    )
      return decision(
        'Expected one matching pull request at the reviewed head and target',
      )
    if (pull.state !== 'open')
      return decision(`Pull request #${pull.number} is ${pull.state}`)
    if (!intactSummary(pull, task))
      return decision('Missing, edited or ambiguous factory summary')
    if (pull.summary === summary) {
      return {
        status: 'open' as const,
        repository,
        number: pull.number,
        url: `https://github.com/${repository}/pull/${pull.number}`,
        head,
        target,
      }
    }
    if (verify) break
    const next = pull.body.replace(pull.summary, () => summary)
    written = github.update(pull, next, summary)
    if (written !== pull.number) return decision('Could not confirm the update')
  }
  return decision('Could not confirm the new summary')
}
