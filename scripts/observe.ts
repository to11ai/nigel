import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readAttestation } from './attestation.ts'
import { github, observe, type Page } from './eligibility.ts'
import { evaluate } from './evaluations.ts'
import { decide } from './merge-decision.ts'
import { requiredReviews, specialistSources } from './review.ts'

const start = performance.now()
const env = process.env
const repository = env.GITHUB_REPOSITORY ?? ''
const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH ?? '', 'utf8'))
const manual = env.GITHUB_EVENT_NAME === 'workflow_dispatch'
const run = env.GITHUB_EVENT_NAME === 'workflow_run' && event.workflow_run
const associations =
  run?.event === 'pull_request' &&
  run.path === '.github/workflows/signal.yml' &&
  run.repository?.full_name === repository &&
  Array.isArray(run.pull_requests)
    ? run.pull_requests
    : []
const expected = associations.length === 1 ? associations[0] : undefined
const candidate = manual ? Number(event.inputs?.pr) : expected?.number
const number =
  Number.isSafeInteger(candidate) && candidate > 0 ? candidate : null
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
    if (!replay) {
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

function attestationFixtures() {
  const cases: Record<string, string> = {}
  try {
    const raw = readFileSync(
      new URL('../docs/operations/attestation.example.json', import.meta.url),
      'utf8',
    )
    const { record, expected } = JSON.parse(raw)
    function check(name: string, input: string, reason?: string) {
      const result = readAttestation(input)
      cases[name] =
        result.structure === (reason ? 'invalid' : 'valid') &&
        result.reason === reason &&
        result.origin === 'unverified'
          ? result.structure
          : 'mismatch'
    }
    check('untrusted origin', raw)
    // Why: moving the expected head leaves the record's own confirmation intact.
    for (const [name, field, value] of [
      ['wrong repository', 'repository', 'acme/other'],
      ['moved base', 'base', 'e'.repeat(40)],
      ['moved head', 'head', 'e'.repeat(40)],
      ['wrong tree', 'tree', 'e'.repeat(40)],
    ] as const) {
      check(
        name,
        JSON.stringify({ record, expected: { ...expected, [field]: value } }),
        `mismatched ${field}`,
      )
    }
    function claim(fields: object) {
      return JSON.stringify({ record: { ...record, ...fields }, expected })
    }
    check(
      'stale decision',
      claim({ decision: { ...record.decision, round: 2 } }),
      'invalid or stale decision',
    )
    check(
      'missing hash',
      claim({ rules: [{ id: 'policy' }] }),
      'invalid rules digest',
    )
    check(
      'failed required check',
      claim({ checks: [{ id: 'suite', status: 'fail' }, record.checks[1]] }),
      'invalid checks result or skip reason',
    )
    check(
      'unjustified skip',
      claim({
        checks: [
          { id: 'suite', status: 'skip', reason: 'not_selected' },
          record.checks[1],
        ],
      }),
      'mismatched checks',
    )
    return {
      status: Object.values(cases).includes('mismatch')
        ? 'mismatch'
        : 'matched',
      cases,
    }
  } catch {
    return { status: 'incomplete', cases }
  }
}

function unavailable(observation: string, reason: string) {
  return { observation, status: 'unknown', revision: null, reasons: [reason] }
}

function snapshot() {
  if (associations.length > 1)
    return unavailable(
      'ambiguous',
      'Multiple PRs for this signal. Use manual refresh on main.',
    )
  if (
    !number ||
    !repository ||
    !env.TRUSTED_SHA ||
    (!manual &&
      (!expected.base?.ref ||
        !expected.base.sha ||
        !expected.head?.sha ||
        !run.head_sha))
  )
    return unavailable(
      'missing',
      'Missing PR or trusted checkout identity. Use manual refresh on main.',
    )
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
          run.head_sha !== revision.head)) ||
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
    const matchingTips =
      pr.baseRef?.target?.oid === base && pr.headRef?.target?.oid === head
    return {
      observation: incomplete ? 'incomplete' : 'observed',
      status: result.status,
      revision,
      reasons,
      verification: matchingTips ? verification(base, head) : undefined,
      evaluation: matchingTips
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
const { inventory, reviews } =
  ('verification' in current && current.verification) || {}
const evaluation =
  ('evaluation' in current && current.evaluation) ||
  incompleteSelection('No confirmed current PR revision')
const report = {
  repository,
  number,
  attestation: 'unverified',
  fixtures: attestationFixtures(),
  inventory: inventory ?? { status: 'incomplete' },
  reviews: reviews ?? { status: 'incomplete' },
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
const json = JSON.stringify(report)
const shown = report.revision
const summary = [
  '## Advisory eligibility snapshot',
  '',
  'Job completion grants no approval or merge authority.',
  '',
  '```text',
  `${repository} #${number ?? 'unknown'} | ${observation} | ${status} | ${report.elapsedMs} ms`,
  'Draft and labels reflect the current read, not the original event.',
  `Target ${shown?.branch || 'unknown'} | Updated ${shown?.updatedAt || 'unknown'}`,
  `Base  ${shown?.base || 'unknown'}`,
  `Head  ${shown?.head || 'unknown'}`,
  `Merge ${shown?.merge || 'unknown'}`,
  `Tree  ${shown?.tree || 'unknown'}`,
  `Live attestation: ${report.attestation} (no authenticated lookup)`,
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
  '',
  'Skill evaluation preview | No evaluations run or approved',
  evaluation.status === 'selected'
    ? `${evaluation.tier} | ${evaluation.cases.join(', ') || 'no cases'} | Offline API estimate: ${evaluation.estimateMicros} micro-USD`
    : 'incomplete | Estimate unavailable',
  evaluation.reason,
  '',
  `Attestation fixtures only | ${report.fixtures.status} | Structure only, origin unverified`,
  ...Object.entries(report.fixtures.cases).map(
    ([name, verdict]) => `${name}: ${verdict}`,
  ),
  '```',
  '',
  '### Advisory report (JSON)',
  '',
  '```json',
  json,
  '```',
  '',
]
appendFileSync(env.GITHUB_STEP_SUMMARY ?? '', summary.join('\n'))
appendFileSync(env.GITHUB_OUTPUT ?? '', `report=${json}\n`)
