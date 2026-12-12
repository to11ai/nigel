import { defaults } from '../../store/defaults.ts'
import type { Agent } from '../agent.ts'
import type { Environment } from '../environment.ts'
import { definitionLimits, eventLimits, limitMessages } from '../limits.ts'
import type { Partly } from '../parse.ts'
import type { Problem } from '../problem.ts'
import {
  type AgentGiven,
  agentGiven,
  type EnvironmentKeys,
  type PromptRecord,
  type RunSpec,
  type RunStageKeys,
  recordOf,
  skillNames,
  skillRecordOf,
  specOf,
  type TimeLimit,
} from '../run-spec.ts'
import type { AgentStage, RunStage } from '../stage.ts'
import { counted, quoted } from '../words.ts'
import type { CrossCheck } from './check.ts'
import { everyStage } from './stages.ts'

// What a stage and its environment give a run fits in one event: `run.spec`
// records the commands and the variables of a run, and a claim cannot take a
// run that the thread cannot record. The part of an environment and the part
// of a stage are measured apart, each once, in the bytes that the event
// holds them in, and a stage is refused when the two together pass the
// payload of one event. A value of `with` is worked out at the claim, so it
// counts as the most that the event holds in place. Why apart: 1,000 stages
// can share one environment of 1 MB, and measuring each pair whole would
// write 2 GB. The cost: a variable that the stage replaces counts twice. An
// environment whose part alone passes the limit is reported once, at its
// file, and not at each stage. An agent stage also counts the part of its
// agent and of each of its skills, each measured once. The part of an
// environment and of an agent leaves out what every `run.spec` holds, such
// as its keys, which the part of the stage counts once.
export const runSize: CrossCheck = ({ read }) => {
  const problems: Array<Problem> = []
  const limit = eventLimits.payloadBytes
  const stages = everyStage(read.project)
  // The events that the prompt of an agent run can list besides
  // task.created, which `measuredPrompt` holds: for each stage of the
  // process its run.ended or its gate.answered and the most valid results
  // of one run, the tool.call of each open call that the part for earlier
  // attempts lists, the follow_up.added of each follow-up of the task,
  // the memory.recorded of each key of the task, and
  // for each action stage the action.output of each block that the end of
  // the output of a failed result holds. Each is a cursor at its longest,
  // with its quotes and the comma before it. Why no note, comment or
  // update: no number of a definition bounds how many of them a task has.
  const actions = stages.filter(({ stage }) => stage.kind === 'run').length
  const promptEvents =
    (stages.length * (1 + defaults.run.validResults) +
      actions * defaults.prompt.outputBlocks +
      defaults.prompt.openCalls +
      defaults.tools.followUps +
      defaults.tools.memoryKeys) *
    (eventLimits.cursorChars + 3)
  // The payload of an agent run that is given nothing.
  const empty = bytesOf(specOf(noStage, '', noEnvironment))
  // Why share the prompt allowance without a policy: existing v1 files
  // must keep their size limit. The claim checks the actual event list.
  const decisionBytes = Buffer.byteLength(',"delegation":false')

  const ofEnvironment = new Map<string, number>()
  const reported = new Set<string>()
  for (const [name, environment] of Object.entries(read.environments)) {
    const size = bytesOf(specOf(noStage, name, environmentKeys(environment)))
    // Why two more: the commas that part the variables of the environment
    // from those of the stage in `variables` and in `values`.
    ofEnvironment.set(name, size - empty + 2)
    if (size - decisionBytes <= limit) continue
    reported.add(name)
    problems.push({
      level: 'error',
      code: 'limit',
      file: `environments/${name}.yaml`,
      path: '/',
      message: `the environment gives every run ${kilobytes(size)} of commands and variables; ${limitMessages.runGiven}`,
    })
  }

  const ofAgent = new Map<string, number>()
  const agentSize = (name: string, agent: Partly<Agent>) => {
    let size = ofAgent.get(name)
    if (size === undefined) {
      size = bytesOf(specOf(agentKeys(name, agent), '', noEnvironment)) - empty
      if (agent.capabilities === undefined) size -= decisionBytes
      ofAgent.set(name, size)
    }
    return size
  }
  const ofSkill = new Map<string, number>()
  const skillSize = (name: string) => {
    let size = ofSkill.get(name)
    if (size === undefined) {
      const files = Object.hasOwn(read.skills, name) ? read.skills[name] : {}
      // Why one more: the comma that parts it from the skill before it.
      size =
        Buffer.byteLength(
          JSON.stringify(skillRecordOf({ name, files: files ?? {} })),
          'utf8',
        ) + 1
      ofSkill.set(name, size)
    }
    return size
  }

  for (const { name, stage, path } of stages) {
    let environment: string | undefined
    let given = 0
    // The own time limit of the run: the timeout of an action, and the
    // budget of an agent or its default. Before an agent was read, the
    // default.
    let ownMs: number = defaults.run.agentTimeMs
    if (stage.kind === 'run') {
      environment = stage.environment
      ownMs = stage.timeout ?? definitionLimits.actionTimeout
    } else if (stage.kind === 'agent') {
      const agentName = stage.agent
      const agent =
        agentName !== undefined && Object.hasOwn(read.agents, agentName)
          ? read.agents[agentName]
          : undefined
      environment = agent?.environment
      ownMs = agent?.budget?.duration ?? ownMs
      if (agentName !== undefined && agent !== undefined) {
        given = agentSize(agentName, agent) + promptEvents
        const skills = skillNames(itemsOf(agent.skills), itemsOf(stage.skills))
        for (const skill of skills) given += skillSize(skill)
      }
    } else {
      continue
    }
    const fromEnvironment =
      environment === undefined ? undefined : ofEnvironment.get(environment)
    // An environment that is not there has a problem of its own, and one
    // that is too large alone was reported at its file.
    if (
      environment === undefined ||
      fromEnvironment === undefined ||
      reported.has(environment)
    ) {
      continue
    }
    // Each value of `with` counts as the most that the event holds in place:
    // an empty value, and as many bytes more.
    const worked = Object.keys(stage.with ?? {}).map((variable) => ({
      name: variable,
      value: '',
      trust: 'external' as const,
    }))
    // The measured stage holds the reference of the list and one cursor:
    // task.created for an agent, the first file for an action.
    const fileEvents = defaults.tools.paths - (stage.kind === 'run' ? 1 : 0)
    const size =
      fromEnvironment +
      given +
      fileEvents * (eventLimits.cursorChars + 3) +
      bytesOf(
        specOf(
          stageKeys(stage, ownMs),
          '',
          noEnvironment,
          identityOf(name),
          worked,
        ),
        measuredStage,
      ) +
      worked.length * eventLimits.valueBytes
    if (size <= limit) continue
    problems.push({
      level: 'error',
      code: 'limit',
      file: 'project.yaml',
      path,
      message: `the stage ${quoted(name)} and its environment ${quoted(environment)} give a run ${kilobytes(size)} of commands and variables, ${kilobytes(fromEnvironment)} of them from the environment; ${limitMessages.runGiven}`,
    })
  }
  return problems
}

// The bytes of the payload of `run.spec` for a spec. Why `JSON.stringify`:
// the canonical form writes each string and each number as it does, and the
// order of the members changes no length.
const bytesOf = (spec: RunSpec, record: PromptRecord = measuredPrompt) =>
  Buffer.byteLength(JSON.stringify(recordOf(spec, record)), 'utf8')

// The prompt of an agent run as the check counts it: its size with as many
// digits as one stored content has, and the cursor of `task.created` at its
// longest. A stage adds the events of the earlier results.
const measuredPrompt: PromptRecord = {
  reference: { digest: '0'.repeat(64), size: defaults.content.bytes },
  events: [`e${'0'.repeat(eventLimits.cursorChars - 10)}.00000000`],
}

const measuredStage = { ...measuredPrompt, files: measuredPrompt.reference }

// Bytes in whole KB, rounded up, so a size above a limit never reads as the
// limit.
const kilobytes = (bytes: number) => `${counted(Math.ceil(bytes / 1024))} KB`

// What an agent run is given when its agent and its stage give it nothing.
const noGiven: AgentGiven = {
  agent: '',
  delegation: false,
  prompt: '',
  instructions: '',
  harness: { type: '' },
  result: {},
  permissions: [],
  skills: [],
  secrets: [],
}

// The time limit of a run whose own limit is `ownMs`, as the most bytes that
// `run.spec` holds it in. The claim works the limit out, and it is never
// above the own limit of the run. Why `task`: it is one byte longer than
// `run`.
const widestLimit = (ownMs: number): TimeLimit => ({
  timeLimitMs: ownMs,
  timeLimitOf: 'task',
})

// A stage that gives its run nothing, to measure an environment alone. Its
// time limit is left out of the part of an environment and of an agent.
const noStage: RunStageKeys = {
  kind: 'agent',
  env: {},
  given: noGiven,
  ...widestLimit(0),
}

// The most that the versions of a harness take in `run.spec`: as many as a
// claim can name, each as long as a claim allows, of control characters,
// which take 6 bytes each in the event and 1 in UTF-8.
const largestVersions = Array.from({ length: defaults.harness.versions }, () =>
  '\u0001'.repeat(defaults.harness.versionBytes),
)

// What an agent gives its run without its skills, as far as it was read,
// to measure the part of an agent alone. The runner names the versions of
// the harness at the claim, so they count as the most that it can name.
const agentKeys = (name: string, agent: Partly<Agent>): RunStageKeys => {
  const { type = '', model, auth } = agent.harness ?? {}
  return {
    kind: 'agent',
    env: {},
    given: agentGiven(
      name,
      {
        harness: {
          type,
          ...(model === undefined ? {} : { model }),
          ...(auth === undefined ? {} : { auth }),
        },
        instructions: agent.instructions ?? '',
        permissions: [],
        skills: [],
        secrets: itemsOf(agent.secrets),
      },
      { prompt: '', result: {} },
      [],
      largestVersions,
      false,
    ),
    ...widestLimit(0),
  }
}

// An environment that gives a run nothing, to measure a stage alone.
const noEnvironment: EnvironmentKeys = {
  sandbox: '',
  secrets: [],
  setup: [],
  start: [],
  env: {},
}

// What the variables of nigel are made of, with texts as long as the real
// ones: an id has 30 characters, the number of an attempt at most 10, and a
// key 64.
const identityOf = (stage: string) => ({
  project: 'x'.repeat(30),
  task: 'x'.repeat(30),
  stage,
  run: 'x'.repeat(30),
  attempt: '0'.repeat(10),
  key: '0'.repeat(64),
})

// The items of a list that were read.
const itemsOf = (list: ReadonlyArray<string | undefined> | undefined) =>
  (list ?? []).filter((item): item is string => item !== undefined)

// The members of a map that were read.
const membersOf = (
  map: Readonly<Record<string, string | undefined>> | undefined,
) =>
  Object.fromEntries(
    Object.entries(map ?? {}).filter(
      (member): member is [string, string] => member[1] !== undefined,
    ),
  )

// What an environment declares for a run, as far as it was read.
const environmentKeys = (
  environment: Partly<Environment>,
): EnvironmentKeys => ({
  sandbox: environment.sandbox ?? '',
  ...(environment.image === undefined ? {} : { image: environment.image }),
  secrets: itemsOf(environment.secrets),
  setup: itemsOf(environment.setup),
  start: itemsOf(environment.start),
  env: membersOf(environment.env),
  ...(environment.warm === undefined ? {} : { warm: environment.warm }),
})

// What a stage declares for its run, as far as it was read, with the time
// limit that its own limit `ownMs` allows. The result schema is left out:
// the runner gets it, and `run.spec` does not hold it.
const stageKeys = (
  stage: Partly<AgentStage | RunStage>,
  ownMs: number,
): RunStageKeys =>
  stage.kind === 'run'
    ? {
        kind: 'run',
        run: stage.run ?? '',
        repeatable: stage.repeatable ?? false,
        ...(stage.could_not_run === undefined
          ? {}
          : { could_not_run: stage.could_not_run }),
        secrets: itemsOf(stage.secrets),
        env: membersOf(stage.env),
        ...widestLimit(ownMs),
      }
    : {
        kind: 'agent',
        env: membersOf(stage.env),
        given: noGiven,
        ...widestLimit(ownMs),
      }
