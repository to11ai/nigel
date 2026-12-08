import type { SchemaAST } from 'effect'
import type { Problem } from './problem.ts'
import { quoted } from './words.ts'

// The keys that the design promises for a later milestone, by the place
// that will take them: the milestone and what it brings. Such a key is
// refused with that milestone, so that an author knows that it is no
// mistake. Why not in the schemas: the published schemas must not offer a
// key that 0.1 refuses.
export const laterKeys = {
  project: {
    packs: ['0.4', 'packs'],
    limits: ['0.3', 'limits of a project'],
  },
  budget: {
    usd: ['0.2', 'budgets in money'],
  },
  // Every kind of stage.
  stage: {
    fresh: ['0.4', 'stages that start fresh'],
    for_each: ['0.4', 'one run for each item'],
    max_parallel: ['0.4', 'one run for each item'],
    process: ['0.4', 'a process inside a process'],
    publish: ['0.2', 'publishing by the engine'],
    engine_tools: ['0.2', 'the engine tools that create and read other tasks'],
    status: ['0.3', 'a status that the engine reports to an outside system'],
    reads: ['0.3', 'stages that declare what they read'],
    retries: ['0.3', 'runs that are tried again for a named reason'],
    tool: ['0.3', 'connector stages'],
    resource: ['0.3', 'limits of a project'],
  },
  agentStage: {
    check: ['0.2', 'a check inside a stage'],
    session: ['0.4', 'stages that share a session'],
    permissions: ['0.4', 'permission rules of a stage'],
  },
  // The map under `approval`.
  approval: {
    count: ['0.2', 'more than one person at a gate'],
    not_creator: ['0.2', 'more than one person at a gate'],
  },
  // The map under `signal`.
  signalGate: {
    object: ['0.3', 'gates that wait for one object'],
  },
  agentFile: {
    placement: ['0.2', 'the split placement'],
  },
  environmentFile: {
    network: ['0.2', 'the network list, sources'],
    sources: ['0.2', 'the network list, sources'],
    refresh: ['0.4', 'snapshots of prepared environments'],
  },
  signalFile: {
    cron: ['0.3', 'schedules'],
    timezone: ['0.3', 'schedules'],
    overlap: ['0.3', 'schedules'],
    stop_on: ['0.3', 'events that stop a task'],
    allow_external: ['0.3', 'tasks that anyone can start'],
  },
} as const satisfies Record<
  string,
  Record<string, readonly [milestone: string, what: string]>
>

export type LaterPlace = keyof typeof laterKeys

// The annotation that makes a map one or more places of the table. Its key
// is nigel's own, so the published schemas do not show it.
export const laterPlaces = (...places: ReadonlyArray<LaterPlace>) => ({
  laterPlaces: places,
})

// The annotation of the map under `on` of a signal gate, which takes a list
// of events from 0.3.
export const severalEvents = {
  laterList:
    'a gate that names several events comes with 0.3. 0.1 does not accept a list under "on".',
}

// The annotation of a start, which names one stage and takes a list of
// stages from 0.4.
export const severalStarts = {
  laterList:
    'a start that names several stages comes with 0.4. 0.1 does not accept a list under "start".',
}

// The annotation of the `who` of an approval, which names a role and takes
// a map that names an agent from 0.2.
export const agentApproves = {
  laterMap: {
    key: 'agent',
    message:
      'an approval that an agent gives comes with 0.2. 0.1 does not accept a map with "agent" under "who".',
  },
}

// What a later milestone says about a key that a map does not take: the
// milestone that brings it, when one of the places of the map has the key.
// Nothing for every other key. issues.ts asks this where an unexpected key
// becomes a problem.
export function laterKey(
  ast: SchemaAST.AST,
  key: string,
): { readonly code: string; readonly message: string } | undefined {
  const places = ast.annotations?.laterPlaces
  if (!Array.isArray(places)) return undefined
  for (const place of places as ReadonlyArray<LaterPlace>) {
    const keys: Readonly<Record<string, readonly [string, string]>> =
      laterKeys[place]
    const later = Object.hasOwn(keys, key) ? keys[key] : undefined
    if (later !== undefined) return laterMilestone(key, later)
  }
  return undefined
}

// The keys of a stage that will name its kind in a later milestone. A stage
// with one of them and none of the keys that name a kind in 0.1 is told the
// milestone of each, and nothing else: it was meant as a kind that 0.1 does
// not have.
const laterStageKinds = ['tool', 'process'] as const

export function laterKinds(written: ReadonlyArray<string>): ReadonlyArray<{
  readonly key: string
  readonly code: string
  readonly message: string
}> {
  return laterStageKinds
    .filter((key) => written.includes(key))
    .map((key) => ({ key, ...laterMilestone(key, laterKeys.stage[key]) }))
}

export function laterMilestone(
  key: string,
  [milestone, what]: readonly [string, string],
): { readonly code: string; readonly message: string } {
  return {
    code: 'later_milestone',
    message: `${quoted(key)} comes with ${milestone} (${what}). 0.1 does not accept it.`,
  }
}

// A list where a value stands that takes a list in a later milestone.
// Nothing for every other value.
export function laterList(
  ast: SchemaAST.AST,
  input: unknown,
): { readonly code: string; readonly message: string } | undefined {
  const message = ast.annotations?.laterList
  return typeof message === 'string' && Array.isArray(input)
    ? { code: 'later_milestone', message }
    : undefined
}

// A map with the key of a later milestone where a value stands that takes
// such a map then. Nothing for every other value.
export function laterMap(
  ast: SchemaAST.AST,
  input: unknown,
): { readonly code: string; readonly message: string } | undefined {
  const later = ast.annotations?.laterMap as
    | { readonly key: string; readonly message: string }
    | undefined
  if (later === undefined) return undefined
  const isMap =
    typeof input === 'object' && input !== null && !Array.isArray(input)
  return isMap && Object.hasOwn(input, later.key)
    ? { code: 'later_milestone', message: later.message }
    : undefined
}

// A file of a later milestone: each file under `processes/` is one problem.
export function laterFiles(
  paths: ReadonlyArray<string>,
): ReadonlyArray<Problem> {
  return paths
    .filter((path) => path.startsWith('processes/'))
    .map((file) => ({
      level: 'error',
      code: 'later_milestone',
      file,
      path: '/',
      message:
        'processes inside a process come with 0.4. 0.1 does not accept this file.',
    }))
}
