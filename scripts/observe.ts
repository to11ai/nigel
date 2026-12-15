import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { github, observe, type Page } from './eligibility.ts'
import { decide } from './merge-decision.ts'
import { requiredReviews, specialistSources } from './review.ts'

const start = performance.now()
const env = process.env
const repository = env.GITHUB_REPOSITORY ?? ''
const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH ?? '', 'utf8'))
const manual = env.GITHUB_EVENT_NAME === 'workflow_dispatch'
const expected = event.pull_request
const number = Number(manual ? event.inputs?.pr : expected?.number)

function verification(base: string, head: string) {
  const options = {
    env: { PATH: env.PATH, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 20_000,
    maxBuffer: 4 * 1024 * 1024,
  } as const
  function git(...args: string[]) {
    return execFileSync('git', args, options).trim()
  }
  function read(script: string) {
    const result = JSON.parse(
      execFileSync(
        process.execPath,
        [join(import.meta.dirname, script), base, head],
        options,
      ),
    )
    if (result.base !== base || result.head !== head)
      throw new Error('Wrong revision')
    return result
  }
  try {
    if (
      ![base, head].every((id) => /^[a-f0-9]{40}$/.test(id)) ||
      git('rev-parse', 'HEAD') !== base
    )
      return
    // Why: a shallow boundary can hide another merge base. Fetch objects only,
    // using the public repository's PR ref, never a contributor's remote.
    if (!process.argv.includes('--replay')) {
      const depth =
        git('rev-parse', '--is-shallow-repository') === 'true'
          ? ['--unshallow']
          : []
      git(
        'fetch',
        '--no-tags',
        '--no-recurse-submodules',
        ...depth,
        'origin',
        `refs/pull/${number}/head`,
        base,
      )
      if (git('rev-parse', 'FETCH_HEAD') !== head) return
    }
    if (git('rev-parse', '--is-shallow-repository') !== 'false') return
  } catch {
    return
  }
  function inventory() {
    try {
      const changes: { path: string; old: unknown; new: unknown }[] = read(
        'verification-inputs.ts',
      ).changes
      return {
        status: 'complete',
        total: changes.length,
        changes: changes.slice(0, 20).map((change) => ({
          kind: !change.old ? 'added' : !change.new ? 'deleted' : 'modified',
          path: safe(change.path),
        })),
      }
    } catch {
      // An unsupported inventory entry need not prevent measurement.
    }
  }
  function reviews() {
    try {
      const {
        mergeBase,
        additions,
        deletions,
        small,
        security,
        specialists,
        files,
      } = read('measure.ts')
      const required = requiredReviews(specialists, security)
      return {
        status: 'selected',
        mergeBase,
        additions,
        deletions,
        small,
        security,
        files: files.length,
        required,
        skipped: [...specialistSources, 'security'].filter(
          (name) => !required.includes(name),
        ),
      }
    } catch {
      // The direct tree comparison can still show changes without a merge base.
    }
  }
  return { inventory: inventory(), reviews: reviews() }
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
  const response = process.argv.includes('--replay')
    ? undefined
    : github(number, 30_000)
  const failed = unavailable('failed', 'GitHub read failed or timed out')
  if (response?.error || response?.signal) return failed
  const nonzero = response && response.status !== 0
  try {
    const page: Page = JSON.parse(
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
      verification:
        pr.baseRef?.target?.oid === base && pr.headRef?.target?.oid === head
          ? verification(base, head)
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
const preview = 'verification' in current ? current.verification : undefined
const { inventory, reviews } = preview ?? {}
const report = {
  repository,
  number,
  inventory: inventory ?? { status: 'incomplete' },
  reviews: reviews ?? { status: 'incomplete' },
  observation,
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
  'Verification inputs | Changes for inspection, no judgment',
  ...(inventory
    ? [
        `${inventory.total} changed (${inventory.changes.length} shown)`,
        ...inventory.changes.map(({ kind, path }) => `${kind} ${path}`),
      ]
    : ['Incomplete: current trees or inventory unavailable']),
  '',
  'Review selection | No reviewers run',
  ...(reviews
    ? [
        `From ${reviews.mergeBase} | ${reviews.files} paths | +${reviews.additions} -${reviews.deletions} | small: ${reviews.small}`,
        `Required (mandatory and matching paths): ${reviews.required.join(', ')}`,
        `Skipped (no matching paths): ${reviews.skipped.join(', ') || 'none'}`,
      ]
    : ['Incomplete: current revision or full measurement unavailable']),
  '```',
  '',
]
appendFileSync(env.GITHUB_STEP_SUMMARY ?? '', summary.join('\n'))
appendFileSync(env.GITHUB_OUTPUT ?? '', `report=${JSON.stringify(report)}\n`)
