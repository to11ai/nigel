import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { measure, requireBaseScript } from './measure.ts'

function select(paths: string[]) {
  const cases = new Set<string>()
  let shared = false
  let behavioral = false
  for (const path of paths) {
    const skill = /^(?:\.agents|\.nigel)\/skills\/([^/]+)/.exec(path)?.[1]
    if (
      /(?:^|\/)(?:AGENTS|CLAUDE)\.md$/.test(path) ||
      (!skill && /(?:^|\/)SKILL\.md$/.test(path))
    )
      shared = true
    const script = /^scripts\/([\w-]+)(\.test)?\.ts$/.exec(path)
    if (script?.[2] || path.startsWith('.nigel/tests/')) {
      cases.add(script ? `test:${script[1]}` : 'process')
      continue
    }
    if (
      skill === 'code-review' ||
      path.startsWith('evaluations/redirect/') ||
      path === '.nigel/agents/reviewer.md'
    ) {
      cases.add('redirect-v1')
    } else if (
      skill &&
      ['grill-with-docs', 'to-spec', 'to-tickets', 'pr'].includes(skill)
    ) {
      cases.add('handoffs')
    } else if (
      (skill &&
        ['implement', 'implement-spec', 'tdd', 'diagnosing-bugs'].includes(
          skill,
        )) ||
      path === '.nigel/agents/builder.md'
    ) {
      cases.add('build')
    } else if (
      script?.[1] &&
      [
        'ready',
        'affected',
        'flake',
        'redirect',
        'test-review',
        'measure',
        'eligibility',
      ].includes(script[1])
    ) {
      cases.add(script[1] === 'redirect' ? 'redirect-v1' : script[1])
    } else if (
      /^(?:\.agents|\.claude|\.nigel|\.github\/workflows|docs\/agents|scripts|evaluations)\//.test(
        path,
      ) ||
      [
        '.gitignore',
        '.npmrc',
        '.pnpmfile.cjs',
        '.pnpmfile.mjs',
        'biome.json',
        'docs/skill-handoffs.md',
        'package.json',
        'packages/engine/package.json',
        'packages/engine/tsconfig.json',
        'packages/engine/vitest.config.ts',
        'pnpm-lock.yaml',
        'pnpm-workspace.yaml',
        'turbo.json',
      ].includes(path)
    ) {
      shared = true
    } else continue
    behavioral = true
  }
  if (shared) {
    cases.add('handoffs')
    cases.add('redirect-v1')
  }
  return {
    tier: shared
      ? 'shared'
      : behavioral
        ? 'focused'
        : cases.size
          ? 'structural'
          : 'unrelated',
    cases: [...cases].sort(),
  }
}

function amount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

type Run = {
  id: string
  complete: boolean
  rows: { case: string; trial: number; exit: number; apiMicros: number }[]
}

function summarize(
  run: Run | undefined,
  plan: {
    id: string
    cases: string[]
    model: string | null
    trials: number
    budgetMicros: number
  },
) {
  const incomplete = { status: 'incomplete', actualMicros: null }
  if (run?.id !== plan.id || !Array.isArray(run.rows) || !plan.cases.length)
    return { ...incomplete, reason: 'Missing run, stale plan or no cases' }
  const counts = new Map(
    plan.cases.map((name) => [name, structural(name) ? 1 : plan.trials]),
  )
  const seen = new Set<string>()
  let actualMicros = 0
  let failed = false
  for (const row of run.rows) {
    const key = `${row?.trial}:${row?.case}`
    if (
      !amount(row?.trial) ||
      !row.trial ||
      row.trial > (counts.get(row.case) ?? 0) ||
      seen.has(key)
    )
      return { ...incomplete, reason: 'Unexpected or duplicate trial' }
    seen.add(key)
    if (
      !amount(row.exit) ||
      !amount(row.apiMicros) ||
      !amount(actualMicros + row.apiMicros)
    )
      return { ...incomplete, reason: 'Missing or invalid exit or usage' }
    actualMicros += row.apiMicros
    if (row.exit !== 0) failed = true
    if ((!plan.model || structural(row.case)) && row.apiMicros !== 0)
      failed = true
  }
  if (
    run.complete !== true ||
    seen.size !== [...counts.values()].reduce((sum, n) => sum + n, 0)
  )
    return {
      ...incomplete,
      reason: 'Interrupted or missing trials',
      observedMicros: actualMicros,
    }
  return {
    actualMicros,
    status:
      actualMicros > plan.budgetMicros
        ? 'over-budget'
        : failed
          ? 'failed'
          : 'complete',
  }
}

function structural(name: string) {
  return name.startsWith('test:') || name === 'process'
}

type Input = {
  revision: string
  paths: string[]
  campaign?: {
    model: string
    trials: number
    perCaseMicros: number
    budgetMicros: number
  }
  approval?: { id: string; reference: string }
  run?: Run
}

export function evaluate(input: Input, reporting: boolean) {
  const { revision, paths, campaign, approval, run } = input
  if (
    Object.keys(input).some(
      (key) =>
        !['revision', 'paths', 'campaign', 'approval', 'run'].includes(key),
    ) ||
    (campaign !== undefined &&
      Object.keys(campaign).some(
        (key) =>
          !['model', 'trials', 'perCaseMicros', 'budgetMicros'].includes(key),
      ))
  )
    throw new Error('Unknown plan field')
  if (!reporting && run !== undefined)
    throw new Error('Use --report for run evidence')
  if (
    typeof revision !== 'string' ||
    !/^[a-f0-9]{40}$/.test(revision) ||
    !Array.isArray(paths) ||
    !paths.every(
      (path) =>
        typeof path === 'string' &&
        !/[\0\\]/.test(path) &&
        path.split('/').every((part) => part && part !== '.' && part !== '..'),
    )
  )
    throw new Error('Invalid revision or paths')
  const selection = select(paths)
  const paid = selection.cases.filter((name) => !structural(name))
  const { model, trials, perCaseMicros, budgetMicros } =
    campaign === undefined
      ? { model: null, trials: 1, perCaseMicros: 0, budgetMicros: 0 }
      : campaign
  if (
    campaign !== undefined &&
    (!paid.length ||
      typeof model !== 'string' ||
      !model.trim() ||
      !amount(trials) ||
      !trials ||
      !amount(perCaseMicros) ||
      !perCaseMicros ||
      !amount(budgetMicros))
  )
    throw new Error(
      'Expected behavioral cases, model, trials, price and budget',
    )
  const estimateMicros = paid.length * trials * perCaseMicros
  if (!amount(estimateMicros)) throw new Error('Estimate overflow')
  const plan = {
    revision,
    paths: [...new Set<string>(paths)].sort(),
    ...selection,
    model,
    trials,
    perCaseMicros,
    budgetMicros,
    estimateMicros,
    advisory: true,
  }
  const id = createHash('sha256').update(JSON.stringify(plan)).digest('hex')
  const report = { ...plan, id }
  if (estimateMicros > budgetMicros) return { ...report, status: 'over-budget' }
  if (
    campaign !== undefined &&
    (approval?.id !== id ||
      typeof approval.reference !== 'string' ||
      !approval.reference.trim())
  )
    return { ...report, status: 'approval-required' }
  if (reporting) return { ...report, ...summarize(run, report) }
  return { ...report, status: 'planned' }
}

const controls = new Map([
  ['redirect-v1', ['stale_result', 'no_result']],
  ['handoffs', ['missing_blocker', 'intact']],
  ['build', ['passed', 'pre_existing']],
  ['ready', ['ready', 'blocked']],
  ['affected', ['selected', 'empty']],
  ['flake', ['failed', 'passed']],
  ['test-review', ['warning', 'clean']],
  ['measure', ['small', 'large']],
  ['eligibility', ['eligible', 'unknown']],
])

function operatorEvidence(directory: string, name: string) {
  if (!process.geteuid?.()) throw new Error('Untrusted evaluation account')
  // Why: macOS links /etc to /private/etc. Check the physical path without following links.
  if (process.platform === 'darwin' && directory === '/etc/nigel/evaluations')
    directory = '/private/etc/nigel/evaluations'
  const file = resolve(directory, name)
  const paths = [file]
  for (let path = dirname(file); ; path = dirname(path)) {
    paths.push(path)
    if (dirname(path) === path) break
  }
  // Why: checking from the root prevents a writable parent from replacing a checked child.
  for (const path of paths.reverse()) {
    const entry = lstatSync(path, { throwIfNoEntry: false })
    if (!entry) return ''
    if (
      entry.uid !== 0 ||
      (entry.mode & 0o022) !== 0 ||
      !(path === file ? entry.isFile() : entry.isDirectory())
    )
      throw new Error('Untrusted evaluation evidence or directory')
  }
  return readFileSync(file, 'utf8')
}

async function check(base: string, head: string, directory?: string) {
  const { files, evaluateSkills } = (await measure(base, head)).report
  requireBaseScript(base, import.meta.filename, 'scripts/evaluations.ts')
  if (!files.length) throw new Error('Expected a nonempty change')
  if (!evaluateSkills)
    return {
      base,
      head,
      status: 'skipped',
      reason: 'No guidance or skill evaluation inputs changed',
    }
  if (files.some((file) => file.pathHex))
    throw new Error('Evaluation requires UTF-8 paths')

  const evidence =
    directory === undefined
      ? readFileSync(0, 'utf8')
      : operatorEvidence(directory, `${base}-${head}.json`)
  const { base: recorded, run, ...options } = JSON.parse(evidence || '{}')
  const report = evaluate(
    {
      ...options,
      revision: head,
      paths: files.map((file) => file.path),
      run: recorded === base ? run : undefined,
    },
    true,
  )
  const { id, cases, status, model, trials } = report
  const result = {
    base,
    head,
    id,
    cases,
    status,
    model,
    trials,
    ...('actualMicros' in report ? { actualMicros: report.actualMicros } : {}),
  }
  if (status !== 'complete')
    return { ...result, reason: 'reason' in report ? report.reason : status }
  for (const row of run.rows) {
    if (structural(row.case)) continue
    const expected = controls.get(row.case)
    if (!expected)
      return {
        ...result,
        status: 'incomplete',
        reason: `No controls for ${row.case}`,
      }
    const { positive, negative, observations } = row
    if (
      typeof positive !== 'boolean' ||
      typeof negative !== 'boolean' ||
      !Array.isArray(observations) ||
      observations.length !== expected.length ||
      !observations.every((value: unknown) => typeof value === 'string')
    )
      return {
        ...result,
        status: 'incomplete',
        reason: `Missing observations for ${row.case}`,
      }
    if (
      !positive ||
      negative ||
      expected.some((value, i) => value !== observations[i])
    )
      return {
        ...result,
        status: 'failed',
        reason: `Routing or behaviour differed for ${row.case}`,
      }
  }
  return result
}

async function main() {
  const [mode, base, head, directory] = process.argv.slice(2)
  if (mode === '--check' && base && head && process.argv.length <= 6)
    return check(base, head, directory)
  const reporting = mode === '--report'
  if (process.argv.length !== (reporting ? 3 : 2))
    throw new Error('Expected --report or --check BASE HEAD [DIRECTORY]')
  return evaluate(JSON.parse(readFileSync(0, 'utf8')), reporting)
}

if (import.meta.main) {
  try {
    const result = await main()
    if (
      result.status === 'failed' ||
      ('actualMicros' in result && result.status === 'over-budget')
    )
      process.exitCode = 1
    else if (!['planned', 'complete', 'skipped'].includes(result.status))
      process.exitCode = 2
    console.log(JSON.stringify(result))
  } catch (error) {
    process.exitCode = 2
    console.log(
      JSON.stringify({
        ...(process.argv[2] === '--check'
          ? { base: process.argv[3], head: process.argv[4] }
          : {}),
        status: 'incomplete',
        reason: error instanceof SyntaxError ? 'Invalid JSON' : String(error),
      }),
    )
  }
}
