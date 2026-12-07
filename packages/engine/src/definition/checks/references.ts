import { laterMilestone } from '../later.ts'
import { type Problem, withHint } from '../problem.ts'
import { nearWords, quoted } from '../words.ts'
import type { CrossCheck } from './check.ts'
import { everyStage } from './stages.ts'

// The references of a definition exist: the agent of an agent stage, the
// environment of an action stage and of an agent file, and each skill of an
// agent file and of a stage. A file that could not be read still counts as
// there, so its name is never reported as missing.
export const references: CrossCheck = ({ read }) => {
  const problems: Array<Problem> = []
  // The hints for each kind of name, each made once.
  const nearAgent = nearWords(Object.keys(read.agents))
  const nearEnvironment = nearWords(Object.keys(read.environments))
  const nearSkill = nearWords(Object.keys(read.skills))

  const environment = (file: string, path: string, name: unknown) => {
    if (typeof name !== 'string' || Object.hasOwn(read.environments, name)) {
      return
    }
    problems.push(
      unknown(
        'unknown_environment',
        file,
        path,
        `the environment ${quoted(name)} has no file environments/${name}.yaml`,
        nearEnvironment(name),
      ),
    )
  }

  const skills = (
    file: string,
    path: string,
    names: ReadonlyArray<unknown> | undefined,
  ) => {
    for (const [index, name] of (names ?? []).entries()) {
      if (typeof name !== 'string') continue
      const problem = skill(
        read.skills,
        nearSkill,
        file,
        `${path}/${index}`,
        name,
      )
      if (problem !== undefined) problems.push(problem)
    }
  }

  for (const { stage, path } of everyStage(read.project)) {
    if (stage.kind === 'agent') {
      const name = stage.agent
      if (typeof name === 'string' && !Object.hasOwn(read.agents, name)) {
        problems.push(
          unknown(
            'unknown_agent',
            'project.yaml',
            `${path}/agent`,
            `the agent ${quoted(name)} has no file agents/${name}.md`,
            nearAgent(name),
          ),
        )
      }
      skills('project.yaml', `${path}/skills`, stage.skills)
    }
    if (stage.kind === 'run') {
      environment('project.yaml', `${path}/environment`, stage.environment)
    }
  }

  for (const [name, agent] of Object.entries(read.agents)) {
    const file = `agents/${name}.md`
    environment(file, '/environment', agent.environment)
    skills(file, '/skills', agent.skills)
  }
  return problems
}

// A skill is a folder under skills/ that holds a SKILL.md. A skill with a
// label, such as `tdd@stable`, names the skill registry of 0.3.
function skill(
  skills: Readonly<Record<string, Readonly<Record<string, string>>>>,
  near: (given: string) => string | undefined,
  file: string,
  path: string,
  name: string,
): Problem | undefined {
  if (name.includes('@')) {
    return {
      level: 'error',
      file,
      path,
      ...laterMilestone(name, ['0.3', 'the skill registry']),
    }
  }
  const folder = Object.hasOwn(skills, name) ? skills[name] : undefined
  if (folder === undefined) {
    return unknown(
      'unknown_skill',
      file,
      path,
      `the skill ${quoted(name)} has no folder skills/${name}`,
      near(name),
    )
  }
  if (Object.hasOwn(folder, 'SKILL.md')) return undefined
  return unknown(
    'unknown_skill',
    file,
    path,
    `the skill ${quoted(name)} has no file skills/${name}/SKILL.md`,
    'A skill is a folder that holds a file SKILL.md.',
  )
}

function unknown(
  code: string,
  file: string,
  path: string,
  message: string,
  hint: string | undefined,
): Problem {
  return withHint({ level: 'error', code, file, path, message }, hint)
}
