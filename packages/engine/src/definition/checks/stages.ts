import type { Partly } from '../parse.ts'
import { pointer } from '../problem.ts'
import type { Project } from '../project.ts'
import type { Stage } from '../stage.ts'

// One stage of the process as far as it was read, with its place.
export interface ReadStage {
  readonly name: string
  readonly stage: Partly<Stage>
  // The JSON pointer of the stage in project.yaml.
  readonly path: string
  // The JSON pointer of the map of stages that holds it: the top of the
  // process, or the inside of one loop.
  readonly level: string
}

// Every stage of the process that was read, at every depth, a loop before
// the stages inside it. A stage that was not read is left out.
export function everyStage(
  project: Partly<Project> | undefined,
): ReadonlyArray<ReadStage> {
  const found: Array<ReadStage> = []
  const walk = (
    stages: Partly<Readonly<Record<string, Stage>>> | undefined,
    at: ReadonlyArray<string>,
  ) => {
    for (const [name, stage] of Object.entries(stages ?? {})) {
      if (stage === undefined) continue
      const path = [...at, name]
      found.push({ name, stage, path: pointer(path), level: pointer(at) })
      if (stage.kind === 'loop')
        walk(stage.loop?.stages, [...path, 'loop', 'stages'])
    }
  }
  walk(project?.process?.stages, ['process', 'stages'])
  return found
}
