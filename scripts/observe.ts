import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { github, observe, type Page } from './eligibility.ts'
import { evaluate } from './evaluations.ts'
import { decide } from './merge-decision.ts'

const start = performance.now()
const env = process.env
const repository = env.GITHUB_REPOSITORY ?? ''
const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH ?? '', 'utf8'))
const manual = env.GITHUB_EVENT_NAME === 'workflow_dispatch'
const expected = event.pull_request
const number = Number(manual ? event.inputs?.pr : expected?.number)
const replay = process.argv.includes('--replay')

function incompleteSelection(reason: string) {
  return { status: 'incomplete', reason, estimateMicros: null } as const
}

function preview(base: string, head: string, count: number, recorded: unknown) {
  const missing = incompleteSelection('Missing or incomplete changed files')
  if (
    !Number.isInteger(count) ||
    count < 1 ||
    count > 300 ||
    ![base, head].every((id) => /^[a-f0-9]{40}$/.test(id))
  )
    return missing
  try {
    const comparison = replay
      ? recorded
      : JSON.parse(
          execFileSync(
            'gh',
            ['api', `repos/${repository}/compare/${base}...${head}`],
            {
              timeout: 30_000,
              maxBuffer: 16 * 1024 * 1024,
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'ignore'],
            },
          ),
        )
    if (
      comparison?.base_commit?.sha !== base ||
      comparison.commits?.at(-1)?.sha !== head ||
      !Array.isArray(comparison.files) ||
      comparison.files.length !== count
    )
      return missing
    // Why: a move can reuse a name from the other revision.
    const before: string[] = []
    const after: string[] = []
    for (const file of comparison.files) {
      if (file.status === 'renamed') {
        if (file.previous_filename === file.filename) return missing
        before.push(file.previous_filename)
      } else if (
        file.previous_filename !== undefined ||
        !['added', 'modified', 'removed', 'changed', 'copied'].includes(
          file.status,
        )
      )
        return missing
      else if (file.status !== 'added' && file.status !== 'copied')
        before.push(file.filename)
      if (file.status !== 'removed') after.push(file.filename)
    }
    const paths = [...before, ...after]
    if (
      new Set(before).size !== before.length ||
      new Set(after).size !== after.length ||
      paths.some((path) => !path || path.includes('\ufffd'))
    )
      return missing
    const { tier, cases, estimateMicros } = evaluate(
      { revision: head, paths },
      false,
    )
    if (cases.length > 20 || cases.some((name) => name.length > 180))
      return incompleteSelection('Selected cases exceed display limits')
    const reason = {
      shared: 'Shared guidance or verification inputs changed',
      focused: 'Changed inputs select behavioral cases',
      structural: 'Only tests or process fixtures matched',
      unrelated: 'No evaluation inputs matched',
    }[tier]
    return { status: 'selected', tier, cases, estimateMicros, reason } as const
  } catch {
    return incompleteSelection('Comparison or selection failed or timed out')
  }
}

function unavailable(observation: string, reason: string) {
  return { observation, status: 'unknown', revision: null, reasons: [reason] }
}

function names(labels: { name: string }[]) {
  if (
    !Array.isArray(labels) ||
    !labels.every((label) => typeof label?.name === 'string' && label.name)
  )
    return undefined
  return JSON.stringify(labels.map((label) => label.name).sort())
}

function snapshot() {
  if (
    !Number.isSafeInteger(number) ||
    number < 1 ||
    !repository ||
    !env.TRUSTED_SHA
  )
    return unavailable('missing', 'Missing PR or trusted checkout identity')
  const response = replay ? undefined : github(number, 30_000)
  const failed = unavailable('failed', 'GitHub read failed or timed out')
  if (response?.error || response?.signal) return failed
  const nonzero = response && response.status !== 0
  try {
    const page: Page & { comparison?: unknown } = JSON.parse(
      response ? response.stdout : readFileSync(0, 'utf8'),
    )
    const repo = page.data?.repository
    const pr = repo?.pullRequest
    // Why: gh exits nonzero for GraphQL errors even with usable partial data.
    if (nonzero && (!pr || !Array.isArray(page.errors) || !page.errors.length))
      return failed
    if (!pr || repo.nameWithOwner !== repository || pr.number !== number)
      return unavailable('missing', 'No matching PR in the GitHub response')
    const current = observe(page, number)
    const { base, head } = current.revision
    const moved =
      (pr.baseRef?.target?.oid && pr.baseRef.target.oid !== base) ||
      (pr.headRef?.target?.oid && pr.headRef.target.oid !== head)
    const revision =
      current.matchingParents && !moved
        ? current.revision
        : { ...current.revision, merge: '', tree: '' }
    if (!revision.base || !revision.head || !revision.branch)
      return unavailable('missing', 'Missing revision identity')
    if (revision.branch !== 'main')
      return {
        ...unavailable(
          'unsupported',
          'Only PRs into main have a trusted baseline',
        ),
        revision,
      }
    const eventLabels = names(expected?.labels)
    const currentLabels = names(pr.labels?.nodes)
    if (
      !manual &&
      (!expected.base?.sha ||
        !expected.head?.sha ||
        !expected.base.ref ||
        typeof expected.draft !== 'boolean' ||
        eventLabels === undefined)
    )
      return unavailable('missing', 'Missing PR event fields')
    const result = decide(current)
    const reasons = result.reasons.map(({ reason }) => reason)
    if (pr.baseRef?.target?.oid === env.TRUSTED_SHA && base !== env.TRUSTED_SHA)
      return {
        observation: 'stale',
        status: result.status,
        revision,
        reasons: [
          'The recorded PR base differs from the main tip. Update the PR branch against main.',
          ...reasons,
        ],
      }
    if (
      (!manual &&
        (expected.base.sha !== revision.base ||
          expected.head.sha !== revision.head ||
          expected.base.ref !== revision.branch ||
          (typeof pr.isDraft === 'boolean' && expected.draft !== pr.isDraft) ||
          (currentLabels !== undefined &&
            pr.labels.nodes.length === pr.labels.totalCount &&
            eventLabels !== currentLabels))) ||
      revision.base !== env.TRUSTED_SHA ||
      moved ||
      current.matchingParents === false
    )
      return {
        ...unavailable(
          'stale',
          'Event, checkout, branch tips or merge parents differ from the PR. Refresh on main.',
        ),
        revision,
      }
    const incomplete =
      current.reasons.some((reason) => reason.status === 'unknown') ||
      !revision.updatedAt ||
      !revision.tree ||
      !revision.merge
    return {
      observation: incomplete ? 'incomplete' : 'observed',
      status: result.status,
      revision,
      reasons,
      evaluation:
        pr.baseRef?.target?.oid === base && pr.headRef?.target?.oid === head
          ? preview(base, head, pr.changedFiles, page.comparison)
          : undefined,
    }
  } catch {
    if (nonzero) return failed
    return unavailable('incomplete', 'Cannot read the GitHub response')
  }
}

function safe(text: string) {
  if (typeof text !== 'string') return ''
  if (text.length > 180 && text.startsWith('Required check ')) {
    const outcome = text.match(/(: | also recorded )[A-Z_]+$/)?.[0]
    if (outcome) text = `${text.slice(0, 179 - outcome.length)}…${outcome}`
  }
  return text.slice(0, 180).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}`<>]/gu, ' ')
}

const current = snapshot()
const { revision, observation, status, reasons } = current
const evaluation =
  ('evaluation' in current && current.evaluation) ||
  incompleteSelection('No confirmed current PR revision')
const report = {
  repository,
  number,
  observation,
  evaluation,
  status,
  revision:
    revision &&
    Object.fromEntries(
      Object.entries(revision).map(([key, value]) => [key, safe(value)]),
    ),
  elapsedMs: Math.round(performance.now() - start),
  reasons: reasons.slice(0, 20).map(safe),
  omitted: Math.max(0, reasons.length - 20),
}
const shown = report.revision
const summary = [
  '## Advisory eligibility snapshot',
  '',
  'Job completion grants no approval or merge authority.',
  '',
  '```text',
  `${repository} #${number} | ${observation} | ${status} | ${report.elapsedMs} ms`,
  `Target ${shown?.branch || 'unknown'} | Updated ${shown?.updatedAt || 'unknown'}`,
  `Base  ${shown?.base || 'unknown'}`,
  `Head  ${shown?.head || 'unknown'}`,
  `Merge ${shown?.merge || 'unknown'}`,
  `Tree  ${shown?.tree || 'unknown'}`,
  '',
  ...report.reasons,
  ...(report.omitted ? [`${report.omitted} more reasons omitted`] : []),
  '',
  'Skill evaluation preview | No evaluations run or approved',
  evaluation.status === 'selected'
    ? `${evaluation.tier} | ${evaluation.cases.join(', ') || 'no cases'} | Offline API estimate: ${evaluation.estimateMicros} micro-USD`
    : 'incomplete | Estimate unavailable',
  evaluation.reason,
  '```',
  '',
]
appendFileSync(env.GITHUB_STEP_SUMMARY ?? '', summary.join('\n'))
appendFileSync(env.GITHUB_OUTPUT ?? '', `report=${JSON.stringify(report)}\n`)
