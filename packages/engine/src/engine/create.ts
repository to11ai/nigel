// Creating a task (see Creating a task in the spec of #5 and Tasks and the
// thread in docs/design/tasks-and-process.md).

import { Effect, Result } from 'effect'
import { listed, quoted } from '../definition/words.ts'
import type { Actor, Trust } from '../store/event.ts'
import { loadDefinition } from '../store/snapshots.ts'
import { withNewTask } from '../store/with-task.ts'
import { TaskRefusedError } from './errors.ts'
import { graphOf, startNamed } from './graph.ts'
import { walk } from './walk.ts'

/**
 * Who wrote the title and the body of a task. The layer that calls knows it:
 * the API maps a user to `person` and the tool of an agent to `agent`.
 */
export type Writer = 'person' | 'agent' | 'unknown'

// The trust level of the text of each writer. Nobody that is known gives the
// lowest level, which is the default.
export const trustOf: Record<Writer, Trust> = {
  person: 'person',
  agent: 'agent',
  unknown: 'external',
}

/** What a task is created with. */
export interface NewTask {
  /** The project, by its id or by its name. */
  readonly project: string
  /** Masked by the layer that calls, before it calls. */
  readonly title: string
  /** Masked by the layer that calls, before it calls. */
  readonly body: string
  readonly labels: ReadonlyArray<string>
  /** The stage of the top that the task starts at; `process.start` without. */
  readonly start?: string | undefined
  readonly writer: Writer
  /** Who caused the creation. */
  readonly actor: Actor
}

/** The task that a creation made. */
export interface CreatedTask {
  readonly id: string
  readonly number: number
}

/**
 * Creates a task in one transaction under the lock of its project: it takes
 * the next number of the project, keeps the active definition snapshot,
 * appends `task.created` and enters the start. A project without a snapshot
 * and a start that is no start are refused, and nothing is written.
 */
export const createTask = (input: NewTask) =>
  withNewTask(input.project, ({ tx, project, insert }) =>
    Effect.gen(function* () {
      if (project.activeVersion === undefined) {
        return yield* new TaskRefusedError({
          input: 'project',
          message: `the project ${project.name} has no definition; apply one before a task is created`,
        })
      }
      const snapshot = yield* loadDefinition(
        tx,
        project.id,
        project.activeVersion,
      )
      const name = input.start ?? snapshot.definition.project.process.start
      const start = startNamed(graphOf(snapshot), name)
      if (Result.isFailure(start)) {
        return yield* new TaskRefusedError({
          input: 'start',
          message: `${quoted(name)} is no start of the process, which starts at ${listed(start.failure.map(quoted), 'or')}`,
        })
      }
      const context = yield* insert({
        title: input.title,
        inputs: { body: input.body, trust: trustOf[input.writer] },
        labels: input.labels,
        definitionVersion: snapshot.version,
      })
      yield* context.append({
        type: 'task.created',
        payload: {
          title: input.title,
          body: input.body,
          labels: input.labels,
          needs: [],
          number: context.task.number,
          definition: { version: snapshot.version, digest: snapshot.digest },
          start: start.success.name,
        },
        actor: input.actor,
        trust: trustOf[input.writer],
      })
      // The course begins at the start, and the walk enters it.
      yield* context.save({ course: start.success.name })
      yield* walk(context)
      return {
        id: context.task.id,
        number: context.task.number,
      } satisfies CreatedTask
    }),
  )
