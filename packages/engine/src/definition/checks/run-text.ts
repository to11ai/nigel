import { type Problem, pointer } from '../problem.ts'
import type { CrossCheck } from './check.ts'
import { everyStage } from './stages.ts'

// Each text that a stage and its environment give a run can be recorded:
// `run.spec` holds the commands, the image and the provider, the names of
// the secrets and each variable of `env` with its name and its value. The
// thread cannot hold a zero character or half of a character pair, and a
// claim cannot take a run that it cannot record. A process could be given
// neither as a command or as a variable in any case. Each text is reported
// at its own key.
export const runText: CrossCheck = ({ read }) => {
  const problems: Array<Problem> = []

  const text = (
    file: string,
    path: string,
    value: string | undefined,
    what: 'text' | 'name' = 'text',
    // The path as the file holds it, when `path` is not that.
    written = path,
  ) => {
    const fault = value === undefined ? undefined : faultOf(value)
    if (fault === undefined) return
    problems.push({
      level: 'error',
      code: 'unrecordable_text',
      file,
      path,
      message: `the ${what} holds ${fault}, which the thread cannot record`,
      ...(written === path ? {} : read.positionOf(file, written)),
    })
  }
  const list = (
    file: string,
    path: string,
    items: ReadonlyArray<string | undefined> | undefined,
  ) => {
    for (const [index, item] of (items ?? []).entries()) {
      text(file, `${path}/${index}`, item)
    }
  }
  // The variables of `env` below `above`, the keys down to the map.
  const variables = (
    file: string,
    above: string,
    env: Readonly<Record<string, string | undefined>> | undefined,
  ) => {
    for (const [name, value] of Object.entries(env ?? {})) {
      // Why U+FFFD in the path: a problem is written as JSON, and half of a
      // character pair has no form there that every reader takes. Why the
      // position is then looked up here: the file holds the name as it was
      // written, and the changed path can name another key or none.
      const written = `${above}${pointer(['env', name])}`
      const path = `${above}${pointer(['env', name.toWellFormed()])}`
      text(file, path, name, 'name', written)
      text(file, path, value, 'text', written)
    }
  }

  for (const [name, environment] of Object.entries(read.environments)) {
    const file = `environments/${name}.yaml`
    text(file, '/sandbox', environment.sandbox)
    text(file, '/image', environment.image)
    list(file, '/secrets', environment.secrets)
    list(file, '/setup', environment.setup)
    list(file, '/start', environment.start)
    variables(file, '', environment.env)
  }

  for (const { stage, path } of everyStage(read.project)) {
    if (stage.kind === 'run') {
      text('project.yaml', `${path}/run`, stage.run)
      list('project.yaml', `${path}/secrets`, stage.secrets)
      variables('project.yaml', path, stage.env)
    } else if (stage.kind === 'agent') {
      variables('project.yaml', path, stage.env)
    }
  }
  return problems
}

// What a text holds that the thread cannot record, or nothing.
const faultOf = (value: string) =>
  value.includes('\u0000')
    ? 'a zero character'
    : value.isWellFormed()
      ? undefined
      : 'half of a character pair'
