import { JsonPointer } from 'effect'
import { looksLikeCredential } from '../../credentials.ts'
import type { Problem } from '../problem.ts'
import { listed, quoted } from '../words.ts'
import type { CrossCheck } from './check.ts'
import { everyStage } from './stages.ts'

// An image that is named by a digest ends in `@<algorithm>:<hex>`, such as
// `node:24@sha256:…`. Every other name, also one without a tag, names a tag.
const digest = /@[a-z0-9]+(?:[+._-][a-z0-9]+)*:[0-9a-f]{32,}$/u

// Warnings for what 0.1 accepts and does not act on, for secrets and for
// images, and the commands whose text was read and whose effect was not
// checked. A value that was not read gets nothing: its fault was reported.
export const notActedOn: CrossCheck = ({ read, storedSecrets }) => {
  const problems: Array<Problem> = []
  const add = (
    level: 'warning' | 'unchecked',
    code: string,
    file: string,
    path: string,
    message: string,
    hint?: string,
  ) => {
    const problem: Problem = { level, code, file, path, message }
    problems.push(hint === undefined ? problem : { ...problem, hint })
  }

  const tokens = (file: string, budget: { readonly tokens?: number } = {}) => {
    if (typeof budget.tokens !== 'number') return
    add(
      'warning',
      'tokens_not_enforced',
      file,
      '/budget/tokens',
      'token budgets are not enforced in 0.1',
      'budget.duration is enforced.',
    )
  }

  // Each name of a secret that the deployment has not stored, when the
  // caller passed the names that it has stored.
  const stored =
    storedSecrets === undefined ? undefined : new Set(storedSecrets)
  const secret = (file: string, path: string, name: unknown) => {
    if (stored === undefined || typeof name !== 'string' || stored.has(name)) {
      return
    }
    add(
      'warning',
      'secret_not_stored',
      file,
      path,
      `the deployment has not stored the secret ${quoted(name)}`,
    )
  }
  const secrets = (
    file: string,
    path: string,
    names: ReadonlyArray<unknown> | undefined,
  ) => {
    for (const [index, name] of (names ?? []).entries()) {
      secret(file, `${path}/${index}`, name)
    }
  }

  // Each declared variable whose name starts with `NIGEL_`. Why a warning:
  // nigel sets six such variables, and each takes the place of a declared
  // one with its name.
  const nigelNames = (
    file: string,
    path: string,
    variables: Readonly<Record<string, unknown>> | undefined,
  ) => {
    for (const name of Object.keys(variables ?? {})) {
      if (!name.startsWith('NIGEL_')) continue
      add(
        'warning',
        'nigel_variable',
        file,
        `${path}/${JsonPointer.escapeToken(name)}`,
        `${quoted(name)} starts with NIGEL_, as the variables that nigel sets, and a variable that nigel sets takes the place of this value`,
        'Give the variable a name that does not start with NIGEL_.',
      )
    }
  }

  const env = (
    file: string,
    path: string,
    variables: Readonly<Record<string, string | undefined>> | undefined,
  ) => {
    nigelNames(file, path, variables)
    for (const [name, value] of Object.entries(variables ?? {})) {
      if (value === undefined || !looksLikeCredential(name, value)) continue
      add(
        'warning',
        'secret_in_env',
        file,
        `${path}/${JsonPointer.escapeToken(name)}`,
        `${quoted(name)} may hold a secret. Name it under secrets: instead of putting its value in env.`,
      )
    }
  }

  const project = read.project
  if (project !== undefined) {
    tokens('project.yaml', project.budget)
    if (readItems(project.boards) > 0) {
      add(
        'warning',
        'boards_ignored',
        'project.yaml',
        '/boards',
        'boards are ignored in 0.1',
      )
    }
  }

  for (const { stage, path } of everyStage(project)) {
    if (stage.kind === 'signal' && stage.signal?.on !== undefined) {
      add(
        'warning',
        'gate_on_by_hand',
        'project.yaml',
        `${path}/signal/on`,
        'the gate is answered by hand in 0.1',
      )
    }
    if (stage.kind === 'run' || stage.kind === 'agent') {
      env('project.yaml', `${path}/env`, stage.env)
      nigelNames('project.yaml', `${path}/with`, stage.with)
    }
    if (stage.kind !== 'run') continue
    if (typeof stage.run === 'string') {
      add(
        'unchecked',
        'command_unchecked',
        'project.yaml',
        `${path}/run`,
        'the text of the command was read, and what the command does was not checked',
      )
    }
    if (
      stage.repeatable !== true &&
      !read.notRead('project.yaml', `${path}/repeatable`)
    ) {
      add(
        'warning',
        'not_run_again',
        'project.yaml',
        `${path}/repeatable`,
        'without repeatable: true the command is not run again after a lost runner, and its task then needs a decision',
        'Write repeatable: true when running the command twice does no harm.',
      )
    }
    secrets('project.yaml', `${path}/secrets`, stage.secrets)
  }

  for (const [name, agent] of Object.entries(read.agents)) {
    const file = `agents/${name}.md`
    tokens(file, agent.budget)
    for (const [index, rule] of (agent.permissions ?? []).entries()) {
      if (rule?.decision !== 'ask') continue
      add(
        'warning',
        'ask_is_deny',
        file,
        `/permissions/${index}/decision`,
        '"ask" is treated as "deny" in 0.1',
      )
    }
    const harness = agent.harness
    if (typeof harness?.auth === 'string') {
      secret(file, '/harness/auth', harness.auth)
    } else if (
      typeof harness?.type === 'string' &&
      harness.type !== 'fake' &&
      !read.notRead(file, '/harness/auth')
    ) {
      add(
        'warning',
        'no_model_credential',
        file,
        '/harness/auth',
        'the harness gets no model credential',
        'Name the secret that holds the credential in harness.auth.',
      )
    }
    secrets(file, '/secrets', agent.secrets)
  }

  for (const [name, environment] of Object.entries(read.environments)) {
    const file = `environments/${name}.yaml`
    const named = (environment.secrets ?? []).filter(
      (secret): secret is string => typeof secret === 'string',
    )
    if (named.length > 0 && readItems(environment.setup) > 0) {
      const which = named.length === 1 ? 'secret' : 'secrets'
      add(
        'warning',
        'setup_secret',
        file,
        '/secrets',
        `the setup commands get the ${which} ${listed(named.map(quoted), 'and')}, and every run of this environment can read the values`,
      )
    }
    const image = environment.image
    if (typeof image === 'string' && !digest.test(image)) {
      add(
        'warning',
        'image_tag',
        file,
        '/image',
        `the image ${quoted(image)} is named by a tag and not by a digest`,
        'Name the image by its digest, such as node:24@sha256:<digest>, so that what runs changes only with the definition.',
      )
    }
    for (const key of ['setup', 'start'] as const) {
      if (readItems(environment[key]) === 0) continue
      add(
        'unchecked',
        'command_unchecked',
        file,
        `/${key}`,
        `the ${key} commands were read, and what they do was not checked`,
      )
    }
    secrets(file, '/secrets', environment.secrets)
    env(file, '/env', environment.env)
  }

  for (const name of Object.keys(read.signals)) {
    add(
      'warning',
      'signals_ignored',
      `signals/${name}.yaml`,
      '/',
      'signal files are ignored in 0.1',
    )
  }
  return problems
}

// The number of items of a list that were read. An item that was not read
// stands as `undefined` in its place, and its fault was reported.
function readItems(list: ReadonlyArray<unknown> | undefined): number {
  return (list ?? []).filter((item) => item !== undefined).length
}
