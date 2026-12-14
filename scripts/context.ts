import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { posix } from 'node:path'
import { affected, engine } from './affected-graph.ts'
import { checkout } from './checkout.ts'

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function list(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(text)
}

function context() {
  const [ref, mode] = process.argv.slice(2)
  if (
    !ref ||
    process.argv.length > 4 ||
    (mode !== undefined && mode !== '--full' && !/^[a-f0-9]{64}$/.test(mode))
  )
    throw Error('Usage: pnpm context BASE [--full | PREVIOUS_ID] < facts.json')
  const { ticket, scope, files, decisions, skills, evidence } = JSON.parse(
    readFileSync(0, 'utf8'),
  )
  if (
    !Number.isSafeInteger(ticket) ||
    ticket < 1 ||
    !text(scope) ||
    !list(files) ||
    !files.length ||
    !list(decisions) ||
    !list(skills) ||
    !skills.length ||
    !list(evidence)
  )
    throw Error('Expected ticket, scope, files, decisions, skills and evidence')
  const { git } = checkout()
  const base = git(
    'rev-parse',
    '--verify',
    '--end-of-options',
    `${ref}^{commit}`,
  ).trim()
  const rules = new Set(['AGENTS.md', 'docs/agents/development.md'])
  for (const file of files) {
    if (/\\|\0|(^|\/)\.\.?($|\/)|^\/|\/$|\/\//.test(file))
      throw Error('Expected repository-relative files')
    for (let dir = posix.dirname(file); dir !== '.'; dir = posix.dirname(dir)) {
      const path = `${dir}/AGENTS.md`
      if (existsSync(path)) rules.add(path)
    }
  }
  const references = skills.map((name) => {
    if (!/^[a-z0-9-]+$/.test(name)) throw Error('Expected skill names')
    return `.agents/skills/${name}/SKILL.md`
  })
  const required = {
    ticket,
    base,
    scope,
    files,
    decisions,
    rules: [...rules].sort(),
    skills: references,
  }
  const graph = affected(files)
  const hash = createHash('sha256').update(
    JSON.stringify({ required, evidence, graph }),
  )
  for (const path of [...required.rules, ...references])
    hash.update(JSON.stringify(readFileSync(path, 'utf8')))
  const id = hash.digest('hex')
  const stale = mode !== undefined && mode !== '--full' && mode !== id
  if (stale) process.exitCode = 1
  const limit = mode === '--full' ? undefined : 8
  const links = (paths: string[]) =>
    paths.slice(0, limit).map((file) => `${engine}/${file}`)
  return {
    id,
    stale,
    required,
    relevant: {
      callers: links(graph.callers),
      tests: links(graph.rankedTests),
      totalCallers: graph.callers.length,
      totalTests: graph.rankedTests.length,
      broaden: graph.broaden,
    },
    onDemand: {
      issue: `https://github.com/to11ai/nigel/issues/${ticket}`,
      evidence,
      full: `pnpm --silent context ${base} --full < facts.json`,
      ...(mode === '--full' && { engine, paths: graph.paths }),
    },
  }
}

try {
  console.log(JSON.stringify(context(), null, 2))
} catch (error) {
  console.error(error instanceof SyntaxError ? 'Invalid JSON' : String(error))
  process.exitCode = 1
}
