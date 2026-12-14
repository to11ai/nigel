import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

function select(paths: string[]) {
  const cases = new Set<string>()
  let shared = false
  let behavioral = false
  for (const path of paths) {
    if (/(?:^|\/)(?:AGENTS|CLAUDE)\.md$/.test(path)) shared = true
    const skill = /^(?:\.agents|\.nigel)\/skills\/([^/]+)/.exec(path)?.[1]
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
  run: Run,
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

function main() {
  const input = JSON.parse(readFileSync(0, 'utf8'))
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
  const reporting = process.argv[2] === '--report'
  if (
    process.argv.length !== (reporting ? 3 : 2) ||
    (!reporting && run !== undefined)
  )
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

try {
  const result = main()
  if (
    result.status === 'failed' ||
    ('actualMicros' in result && result.status === 'over-budget')
  )
    process.exitCode = 1
  else if (result.status !== 'planned' && result.status !== 'complete')
    process.exitCode = 2
  console.log(JSON.stringify(result))
} catch (error) {
  process.exitCode = 2
  console.log(
    JSON.stringify({
      status: 'incomplete',
      reason: error instanceof SyntaxError ? 'Invalid JSON' : String(error),
    }),
  )
}
