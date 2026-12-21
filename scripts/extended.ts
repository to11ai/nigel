import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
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
    SELECTION,
    EXTENDED,
  } = process.env
  const mode = process.argv[2]
  const offline = mode === 'replay' || mode === 'candidate'
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      offline ? ['--no-lazy-fetch', '--no-replace-objects', ...args] : args,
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
    (pr ? mode === 'replay' : mode === 'candidate')
  ) {
    console.log(
      `### Required check · ${commit}\n\nOrdinary: ${ORDINARY} · Selection: ${SELECTION} · Extended: ${EXTENDED}\n`,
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
    if (SELECTION !== 'success' || PLAN !== plan)
      throw new Error('Selection failed, missing or stale')
    if (
      names.length
        ? EXTENDED !== 'success' || RECEIPT !== plan
        : EXTENDED !== 'skipped' || RECEIPT
    )
      throw new Error('Unexpected extended result')
    if (offline) {
      console.log('\nOffline incident replay only')
      checkIncidents(
        readFileSync(0, 'utf8'),
        commit,
        pr && base ? { base, names } : null,
      )
    }
  } else throw new Error('Unknown extended command')
}
