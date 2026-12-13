import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

type Ticket = { number: number; blockedBy: number[] }
type Handoff = {
  reserved: string[]
  decisions: Record<string, string>
  parent: { number: number; body: string }
  approved: Ticket[]
  subIssues: Ticket[]
  pr: { ticket: number; changesDesign: boolean; body: string }
}

function issue(n: number) {
  assert(Number.isSafeInteger(n) && n > 0, 'use positive issue numbers')
}

// Only declarations outside examples and comments belong to the templates.
function sections(body: string) {
  const result = new Map<string, string>()
  let section = ''
  let fence = ''
  for (const line of body
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = ''
      else if (line.trim() && !result.get(section)?.trim())
        result.set(section, '[code]\n')
    } else if (marker) fence = marker
    else if (/^#{1,2}\s/.test(line))
      section = line.startsWith('## ') ? line.slice(3).trim() : ''
    else if (!/^ {4}|^\t|^ *>|^#{3,6}\s/.test(line))
      result.set(section, `${result.get(section) ?? ''}${line.trim()}\n`)
  }
  return result
}

function graph(source: string, tickets: Ticket[], parent: number) {
  assert(Array.isArray(tickets), `/to-tickets: supply ${source}`)
  const result = new Map<number, Set<number>>()
  for (const { number, blockedBy } of tickets) {
    issue(number)
    assert(
      number !== parent && !result.has(number),
      `/to-tickets: invalid or repeated ${source} #${number}`,
    )
    assert(
      Array.isArray(blockedBy),
      `/to-tickets: supply blockedBy for ${source} #${number}`,
    )
    for (const blocker of blockedBy) {
      issue(blocker)
      assert(blocker !== number, `/to-tickets: #${number} blocks itself`)
    }
    const blockers = new Set(blockedBy)
    assert(
      blockers.size === blockedBy.length,
      `/to-tickets: repeated blocker for #${number}`,
    )
    result.set(number, blockers)
  }
  return result
}

function field(section: string | undefined, name: string) {
  const value = new RegExp(
    `^(?:[-*+] +)?(?:\\*\\*)?${name}:(?:\\*\\*)?[ \\t]*(.*)$`,
    'im',
  )
    .exec(section ?? '')?.[1]
    ?.trim()
  return value && !/^<.*>$/.test(value) ? value : ''
}

function check({
  reserved,
  decisions,
  parent,
  approved,
  subIssues,
  pr,
}: Handoff) {
  const findings: string[] = []
  assert(
    Array.isArray(reserved) &&
      decisions &&
      typeof decisions === 'object' &&
      !Array.isArray(decisions),
    'supply reserved and decisions',
  )
  for (const name of reserved) {
    assert(
      typeof name === 'string' && name.trim(),
      'name each reserved decision',
    )
    const answer = decisions[name]
    if (
      !Object.hasOwn(decisions, name) ||
      typeof answer !== 'string' ||
      !answer.trim()
    )
      findings.push(`/grill-with-docs: record the decision for ${name}`)
  }
  issue(parent.number)
  const spec = sections(parent.body)
  for (const heading of [
    'Problem Statement',
    'Solution',
    'User Stories',
    'Implementation Decisions',
    'Testing Decisions',
    'Out of Scope',
    'Further Notes',
  ]) {
    if (!spec.get(heading)?.trim())
      findings.push(`/to-spec #${parent.number}: fill in ${heading}`)
  }
  const expected = graph('approved', approved, parent.number)
  const observed = graph('subIssues', subIssues, parent.number)
  for (const [from, to, difference] of [
    [expected, observed, 'missing'],
    [observed, expected, 'unexpected'],
  ] as const) {
    for (const [ticket, blockers] of from) {
      const other = to.get(ticket)
      if (!other)
        findings.push(
          `/to-tickets: ${difference} sub-issue #${ticket} of #${parent.number}`,
        )
      else
        for (const blocker of blockers) {
          if (!other.has(blocker))
            findings.push(
              `/to-tickets: #${ticket} ${difference} native blocker #${blocker}`,
            )
        }
    }
  }
  issue(pr.ticket)
  assert(typeof pr.changesDesign === 'boolean', '/pr: supply changesDesign')
  if (!expected.has(pr.ticket))
    findings.push(`/pr: #${pr.ticket} is not in the approved split`)
  const pull = sections(pr.body)
  if (!pull.get('Summary')?.trim()) findings.push('/pr: fill in Summary')
  const declarations = [...pull.values()]
    .join('\n')
    .split(/\n|[.!?] +/)
    .map((line) => line.replace(/^[-*+] +/, ''))
  if (
    !declarations.some((line) =>
      new RegExp(
        `^(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?):? +#${pr.ticket}(?:[.,;]|$)`,
        'i',
      ).test(line),
    )
  )
    findings.push(`/pr: declare Closes #${pr.ticket}`)
  if (
    !declarations.some((line) =>
      new RegExp(`^Part of +#${parent.number}(?:[.,;]|$)`, 'i').test(line),
    )
  )
    findings.push(`/pr: declare Part of #${parent.number}`)
  for (const name of ['Before', 'After']) {
    if (!field(pull.get('Evidence'), name))
      findings.push(`/pr: fill in ${name}`)
  }
  if (pr.changesDesign && !pull.get('Design')?.trim())
    findings.push('/pr: fill in Design')
  const danger = pull.get('Merge Danger')
  if (!/^(one|two)-way\b/i.test(field(danger, 'Door')))
    findings.push('/pr: specify a one-way or two-way Door')
  if (!field(danger, 'Blast Radius')) findings.push('/pr: fill in Blast Radius')
  return findings
}

let findings: string[]
try {
  findings = check(JSON.parse(readFileSync(0, 'utf8')))
} catch (error) {
  findings = [
    error instanceof assert.AssertionError
      ? error.message
      : 'supply a complete JSON handoff',
  ]
}
console.log(
  JSON.stringify({
    structural: findings.length ? 'fail' : 'pass',
    semanticReview: 'required',
    findings,
  }),
)
if (findings.length) process.exitCode = 1
