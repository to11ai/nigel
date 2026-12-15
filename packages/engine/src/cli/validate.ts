import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { Effect } from 'effect'
import { processGraph } from '../definition/checks/graph.ts'
import { parseDefinition } from '../definition/parse.ts'
import { readDefinitionDir } from '../definition/read.ts'
import { validateParsedDefinition } from '../definition/validate.ts'
import { jsonLine, type renderer, renderProblem, summary } from './render.ts'
import type { CliIo } from './run.ts'

export class SecretListingError extends Error {}

async function storedNames(dataDir: () => string) {
  try {
    const dir = join(dataDir(), 'secrets')
    if (!(await lstat(dir)).isDirectory()) return []
    const names: string[] = []
    for (const name of await readdir(dir)) {
      try {
        if ((await lstat(join(dir, name))).isFile()) names.push(name)
      } catch (error) {
        // A concurrent removal affects only this name.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    return names
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return []
    throw new SecretListingError(
      'Cannot list stored secret names. Check access to the data folder.',
      { cause: error },
    )
  }
}

export async function checkLocal(
  top: string,
  root: string,
  dataDir?: () => string,
) {
  const deployment = dataDir
    ? { storedSecrets: await storedNames(dataDir) }
    : {}
  return readDefinitionDir(top, { root }).pipe(
    Effect.map((files) => {
      const parsed = parseDefinition(files)
      const { definition, problems } = validateParsedDefinition(
        parsed,
        deployment,
      )
      const stages = definition ? processGraph(parsed.read).stages : []
      return { definition, problems, stages, files }
    }),
    Effect.catchTag('DefinitionReadError', ({ problems }) =>
      Effect.succeed({
        definition: undefined,
        problems,
        stages: [],
        files: undefined,
      }),
    ),
    Effect.runPromise,
  )
}

function count(n: number, noun: string) {
  return `${n} ${noun}${n === 1 ? '' : 's'}`
}

export function reportValidation(
  { definition, problems, stages }: Awaited<ReturnType<typeof checkLocal>>,
  flags: ReadonlySet<string>,
  io: CliIo,
  out: ReturnType<typeof renderer>,
) {
  const names = stages.map(({ name }) => name)
  const agents = Object.values(definition?.agents ?? {})
  const actions = stages.flatMap(({ name, stage }) =>
    stage.kind === 'run'
      ? [{ name, repeatable: stage.repeatable === true }]
      : [],
  )
  const gates = stages.filter(
    ({ stage }) => stage.kind === 'approval' || stage.kind === 'signal',
  )
  const counts = {
    errors: problems.filter((p) => p.level === 'error').length,
    warnings: problems.filter((p) => p.level === 'warning').length,
    unchecked: problems.filter((p) => p.level === 'unchecked').length,
    ...(definition && {
      stages: stages.length,
      agents: agents.length,
      actions: actions.length,
      gates: gates.length,
    }),
  }
  const ok = !!definition && (!flags.has('--strict') || problems.length === 0)
  const project = definition?.project.name
  const harnesses = [...new Set(agents.map((a) => a.harness.type))]
  if (flags.has('--json')) {
    io.stdout(
      jsonLine({
        ok,
        code: ok ? undefined : 'failed',
        counts,
        problems,
        ...(definition && { project, stages: names, harnesses, actions }),
      }),
    )
  } else {
    io.stdout(
      `${ok ? out.success : out.error} ${ok ? 'Valid' : 'Validation failed'}${project ? `: ${summary(project)}` : ''}`,
    )
    if (definition) {
      io.stdout(
        `  ${count(stages.length, 'stage')}, ${count(agents.length, 'agent')}, ${count(actions.length, 'action')}, ${count(gates.length, 'gate')}`,
      )
      if (flags.has('--verbose')) {
        io.stdout(`  Stages: ${names.join(', ')}`)
        io.stdout(`  Harnesses: ${summary(harnesses.join(', ') || 'none')}`)
        for (const action of actions)
          io.stdout(
            `  ${action.name}: ${action.repeatable ? 'repeatable' : 'not repeatable'}`,
          )
      }
    }
    io.stdout(
      `  ${count(counts.errors, 'error')}, ${count(counts.warnings, 'warning')}, ${counts.unchecked} unchecked`,
    )
    if (io.tty && !io.ci) {
      for (const [file, group] of Map.groupBy(problems, (p) => p.file)) {
        io.stdout(out.heading(summary(file ?? 'Definition')))
        for (const problem of group)
          io.stdout(out.quote(renderProblem(problem, true)))
      }
    } else {
      for (const problem of problems) io.stdout(renderProblem(problem))
    }
  }
  return ok ? 0 : 1
}
