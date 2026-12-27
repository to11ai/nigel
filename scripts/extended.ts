import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, readFileSync, realpathSync } from 'node:fs'
import { relative, sep } from 'node:path'
import { scenarios } from '../packages/engine/test/e2e/scenarios.ts'
import { affected } from './affected-graph.ts'
import { checkIncidents } from './incidents.ts'

const scenarioNames = [...scenarios.keys()]

// The installed product and CLI subprocesses are not visible in the import graph.
const executable = ['issue', 'restart', 'questions']

export function impact(paths: string[], forced: boolean) {
  const edits = paths.filter((path) => !/^(?:docs\/.*|[^/]+)\.md$/s.test(path))
  if (forced) return { names: scenarioNames, reason: 'test:extended' }
  if (!edits.length && paths.length)
    return { names: [], reason: 'documentation only' }
  if (
    !edits.length ||
    edits.some((path) => !path.startsWith('packages/engine/src/'))
  )
    return { names: scenarioNames, reason: 'shared or unknown input' }
  const { paths: imports, broaden } = affected(edits)
  if (broaden.length)
    return { names: scenarioNames, reason: 'shared or unknown dependency' }
  const names = [...scenarios]
    .filter(([name, [file]]) => executable.includes(name) || imports[file])
    .map(([name]) => name)
  return { names, reason: 'engine source' }
}

function approvedRecord(toplevel: string) {
  const [file, flag, digest, extra] = process.argv.slice(3)
  if (!file || flag !== '--trusted-sha256' || !digest || extra !== undefined)
    throw new Error('Expected assess <record> --trusted-sha256 <digest>')
  const root = process.cwd()
  if (toplevel !== `${root}\n`)
    throw new Error('Expected the event checkout root')
  for (const path of [file, import.meta.filename]) {
    if (!relative(root, realpathSync(path)).startsWith(`..${sep}`))
      throw new Error('Keep the reader and approval outside the event checkout')
  }
  const bytes = readFileSync(file)
  if (createHash('sha256').update(bytes).digest('hex') !== digest)
    throw new Error('Missing maintainer approval for this incident record')
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
}

if (import.meta.main) {
  const {
    GITHUB_SHA,
    GITHUB_EVENT_NAME,
    GITHUB_RUN_ATTEMPT,
    BASE,
    HEAD_SHA,
    FORCED,
    PLAN,
    RECEIPT,
    CURRENT,
    ORDINARY,
    ROOT,
    SELECTION,
    EXTENDED,
  } = process.env
  const mode = process.argv[2]
  const incidents =
    mode === 'replay' || mode === 'candidate' || mode === 'assess'
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      incidents ? ['--no-lazy-fetch', '--no-replace-objects', ...args] : args,
      { encoding: 'utf8' },
    )
  const [commit, tree, base, head, extra] = git(
    'show',
    '-s',
    '--format=%H %T %P',
    'HEAD',
  )
    .trim()
    .split(' ')
  if (!commit || !tree || commit !== GITHUB_SHA || GITHUB_RUN_ATTEMPT !== '1')
    throw new Error('Expected the event checkout on attempt 1')
  const pr = GITHUB_EVENT_NAME === 'pull_request'
  if (
    pr &&
    (!base ||
      !head ||
      extra ||
      !/^[0-9a-f]{40}$/.test(BASE ?? '') ||
      head !== HEAD_SHA ||
      !['true', 'false'].includes(FORCED ?? ''))
  )
    throw new Error('Expected current PR merge parents and label state')
  if (!pr && GITHUB_EVENT_NAME !== 'push') throw new Error('Unexpected event')
  const mismatch =
    pr && base !== BASE
      ? `Event base ${BASE} differs from merge base ${base}`
      : ''
  if (mismatch) console.error(mismatch)
  const forced = FORCED === 'true'
  const { names, reason } = pr
    ? impact(
        git('diff', '--name-only', '--no-renames', '-z', 'HEAD^1', commit, '--')
          .split('\0')
          .slice(0, -1),
        forced,
      )
    : { names: [], reason: 'main push, PR selection only' }
  const plan = JSON.stringify({
    commit,
    tree,
    base,
    head,
    forced,
    names,
    reason,
  })
  if (mode === 'select') {
    console.log(`plan=${plan}`)
    console.log(`run=${names.length > 0}`)
  } else if (mode === 'run') {
    if (plan !== PLAN || !names.length)
      throw new Error('Missing or stale selection')
    execFileSync('pnpm', ['test:e2e', ...names], { stdio: 'inherit' })
    appendFileSync(process.env.GITHUB_OUTPUT ?? '', `receipt=${plan}\n`)
  } else if (
    mode === 'check' ||
    mode === 'assess' ||
    (pr ? mode === 'replay' : mode === 'candidate')
  ) {
    console.log(
      `### Required check · ${commit}\n\nOrdinary: ${ORDINARY}${mode === 'check' ? ` · Root: ${ROOT}` : ''} · Selection: ${SELECTION} · Extended: ${EXTENDED}\n`,
    )
    for (const name of scenarioNames) {
      const required = names.includes(name)
      let why = reason
      if (reason === 'engine source') {
        why = executable.includes(name)
          ? 'runs the product executable'
          : required
            ? 'imports changed source'
            : 'no import path to changed source'
      }
      console.log(`- ${name}: ${required ? 'required' : 'excluded'} (${why})`)
    }
    if (pr) {
      if (mismatch)
        console.log(`\n${mismatch}. The live PR must match both merge parents.`)
      const current = JSON.parse(CURRENT ?? '')
      if (
        current.base !== base ||
        current.head !== head ||
        current.forced !== forced
      )
        throw new Error('PR tips or test:extended changed')
    }
    if (ORDINARY !== 'success' || process.env.ORDINARY_SHA !== commit)
      throw new Error('Ordinary checks failed, missing or stale')
    if (
      mode === 'check' &&
      (ROOT !== 'success' || process.env.ROOT_SHA !== commit)
    )
      throw new Error('Root checks failed, missing or stale')
    if (SELECTION !== 'success' || PLAN !== plan)
      throw new Error('Selection failed, missing or stale')
    if (
      names.length
        ? EXTENDED !== 'success' || RECEIPT !== plan
        : EXTENDED !== 'skipped' || RECEIPT
    )
      throw new Error('Unexpected extended result')
    if (incidents) {
      const assess = mode === 'assess'
      console.log(
        assess
          ? '\nAdvisory assessment only'
          : '\nOffline incident replay only',
      )
      checkIncidents(
        assess
          ? approvedRecord(git('rev-parse', '--show-toplevel'))
          : readFileSync(0, 'utf8'),
        commit,
        pr && base ? { base, names } : null,
        assess,
      )
    }
  } else throw new Error('Unknown extended command')
}
