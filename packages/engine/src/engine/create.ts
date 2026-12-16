// Creating a task (see Tasks and the thread in
// docs/design/tasks-and-process.md).

import { Effect, Result, Schema } from 'effect'
import { validDestinations } from '../definition/file-path.ts'
import { listed, quoted } from '../definition/words.ts'
import { ReadFile, validFile } from '../runs/input.ts'
import { canonical } from '../store/canonical.ts'
import { defaults } from '../store/defaults.ts'
import type { Trust } from '../store/event.ts'
import { sha256 } from '../store/hash.ts'
import { isId } from '../store/ids.ts'
import { InputActor, Name, Text } from '../store/input.ts'
import { loadDefinition } from '../store/snapshots.ts'
import { withNewTask } from '../store/with-task.ts'
import { engine } from './enter.ts'
import { TaskRefusedError } from './errors.ts'
import { checkFiles } from './file-limits.ts'
import { graphOf, startNamed } from './graph.ts'
import { ownerInput } from './input.ts'
import { lockNeeds, resolveNeeds } from './needs.ts'
import { walk } from './walk.ts'

/**
 * Who wrote the title and the body of a task. The layer that calls knows it:
 * the API maps a user to `person` and the tool of an agent to `agent`.
 */
export const Writer = Schema.Literals(['person', 'agent', 'unknown'])
export type Writer = typeof Writer.Type

// The trust level of the text of each writer. Nobody that is known gives the
// lowest level, which is the default.
export const trustOf: Record<Writer, Trust> = {
  person: 'person',
  agent: 'agent',
  unknown: 'external',
}

/** What a task is created with. */
export const NewTask = Schema.Struct({
  /** The project, by its id or by its name. */
  project: Name.project,
  creationRef: Schema.optional(Text),
  files: Schema.optional(
    Schema.Struct({
      uploadId: Text,
      entries: Schema.Array(Schema.Struct({ path: Text, ...ReadFile.fields })),
    }),
  ),
  /** Masked by the layer that calls, before it calls. */
  title: Text,
  /** Masked by the layer that calls, before it calls. */
  body: Text,
  labels: Schema.Array(Text),
  /** The stage of the top that the task starts at; `process.start` without. */
  start: Schema.optional(Text),
  /** The tasks of the project that it needs, by their ids or short forms. */
  needs: Schema.optional(Schema.Array(Text)),
  writer: Writer,
  /** Who caused the creation. */
  actor: InputActor,
})
export type NewTask = typeof NewTask.Type

/** The task that a creation made. */
export interface CreatedTask {
  readonly id: string
  readonly number: number
  readonly replayed: boolean
}

export class CreationConflictError extends Schema.TaggedError<CreationConflictError>()(
  'CreationConflictError',
  {
    code: Schema.Literals(['creation_conflict', 'creation_input_removed']),
  },
) {}

const refuse = (input: TaskRefusedError['input'], message: string) =>
  Effect.fail(new TaskRefusedError({ input, message }))

/**
 * Under the project lock a repeat returns the original task before checking
 * the current definition or the states of its needs. A new creation takes
 * the next number of the project, keeps the active definition snapshot,
 * appends `task.created` and enters the start. A task with a need that is not
 * finished is blocked instead: it appends `task.blocked` and enters no stage.
 * A project without a snapshot, a title, a body, a label or an actor that
 * holds a zero character, a start that is no start, and a need that names
 * no task of the project or a cancelled one are refused, and nothing is
 * written.
 */
export const createTask = ownerInput(NewTask, (input) => {
  const ref = input.creationRef
  const files = input.files?.entries ?? []
  if (
    input.files &&
    (!isId('tsk', input.files.uploadId) ||
      !files.every(validFile) ||
      !validDestinations(files))
  )
    return refuse('files', 'invalid uploaded files')
  if (
    ref !== undefined &&
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      ref,
    )
  )
    return refuse('creationRef', 'expected a lowercase version 4 UUID')
  const {
    titleBytes,
    bodyBytes,
    labels,
    labelBytes,
    needs: maxNeeds,
  } = defaults.newTask
  for (const [field, limit] of [
    ['title', titleBytes],
    ['body', bodyBytes],
  ] as const) {
    if (Buffer.byteLength(input[field], 'utf8') > limit) {
      return refuse(field, `the ${field} holds at most ${limit} bytes in UTF-8`)
    }
  }
  if (input.labels.length > labels) {
    return refuse('labels', `a task has at most ${labels} labels`)
  }
  if (
    input.labels.some((label) => Buffer.byteLength(label, 'utf8') > labelBytes)
  ) {
    return refuse(
      'labels',
      `a label holds at most ${labelBytes} bytes in UTF-8`,
    )
  }
  if ((input.needs?.length ?? 0) > maxNeeds) {
    return refuse(
      'needs',
      `needs holds at most ${maxNeeds} references, including duplicates`,
    )
  }
  return withNewTask(input.project, ({ tx, project, insert }) =>
    Effect.gen(function* () {
      const [prior] =
        ref === undefined
          ? []
          : yield* tx.query(
              `select id, number, creation_digest from creation_references r
                 join tasks on tasks.id = r.task
                where r.project = $1 and r.creation_ref = $2`,
              [project.id, ref],
            )
      if (prior?.creation_digest === null)
        return yield* new CreationConflictError({
          code: 'creation_input_removed',
        })
      const resolved = yield* resolveNeeds(tx, input.needs ?? [])
      const needs = resolved.ids
      let creation: { ref: string; digest: string } | undefined
      if (ref !== undefined) {
        const digest = sha256(
          yield* canonical({
            project: project.id,
            title: input.title,
            body: input.body,
            labels: input.labels,
            needs,
            start: input.start ?? null,
            ...(files.length && { files }),
          }),
        )
        if (prior) {
          if (prior.creation_digest !== digest)
            return yield* new CreationConflictError({
              code: 'creation_conflict',
            })
          return {
            id: String(prior.id),
            number: Number(prior.number),
            replayed: true,
          }
        }
        creation = { ref, digest }
      }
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
      const waiting = yield* lockNeeds(tx, project.id, resolved)
      const context = yield* insert({
        uploadId: input.files?.uploadId,
        title: input.title,
        inputs: { body: input.body, trust: trustOf[input.writer] },
        labels: input.labels,
        needs,
        definitionVersion: snapshot.version,
      })
      if (creation) {
        yield* tx.query(
          `insert into creation_references (project, creation_ref, task, creation_digest)
           values ($1, $2, $3, $4)`,
          [project.id, creation.ref, context.task.id, creation.digest],
        )
      }
      const payload = {
        title: input.title,
        body: input.body,
        labels: input.labels,
        needs,
        number: context.task.number,
        definition: { version: snapshot.version, digest: snapshot.digest },
        start: start.success.name,
      }
      if (
        Buffer.byteLength(yield* canonical(payload), 'utf8') >
        defaults.thread.payload
      ) {
        return yield* refuse(
          'payload',
          `the task.created payload holds at most ${defaults.thread.payload} bytes in its canonical form`,
        )
      }
      yield* context.append({
        type: 'task.created',
        payload,
        actor: input.actor,
        trust: trustOf[input.writer],
      })
      if ((yield* checkFiles(context, files)).faults.size)
        return yield* refuse('files', 'task input files exceed storage limits')
      for (const file of files) {
        yield* context.append({
          type: 'artifact.added',
          payload: { ...file, stage: '@input' },
          actor: input.actor,
          trust: trustOf[input.writer],
        })
      }
      // The course begins at the start, and the walk enters it once the
      // task is not blocked.
      yield* context.save({ course: start.success.name })
      if (waiting.length > 0) {
        yield* context.save({ state: 'blocked' })
        yield* context.append({
          type: 'task.blocked',
          payload: { needs: waiting },
          actor: engine,
        })
      }
      yield* walk(context)
      return {
        id: context.task.id,
        number: context.task.number,
        replayed: false,
      } satisfies CreatedTask
    }),
  )
})
