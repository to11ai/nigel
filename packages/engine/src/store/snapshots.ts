// Definition snapshots. An apply stores a definition whole, with what an
// upgrade needs, and makes it the active definition of its project. A task
// keeps the snapshot that it started with (see Definition files in
// docs/design/definitions.md and docs/operations/upgrades.md#compatibility).

import { DateTime, Effect, Schema } from 'effect'
import {
  type Definition,
  type DefinitionFiles,
  parseDefinition,
  type ReadDefinition,
  withoutCases,
} from '../definition/parse.ts'
import { positionOf } from '../definition/position.ts'
import type { Problem } from '../definition/problem.ts'
import { type Deployment, validateDefinition } from '../definition/validate.ts'
import { type CanonicalError, canonical } from './canonical.ts'
import {
  Database,
  type DatabaseError,
  type NoAnswerError,
  type Statements,
} from './database.ts'
import { defaults } from './defaults.ts'
import type { Actor } from './event.ts'
import { sha256 } from './hash.ts'
import { isId, newId } from './ids.ts'
import { InputActor, Name, storeInput, Text } from './input.ts'
import { NotFoundError } from './not-found.ts'
import { recentlyUsed } from './recent.ts'
import { TransactionClock } from './transaction-clock.ts'

/** The version of the engine that a snapshot records. */
export const engineVersion = '0.1.0'

/** What the digest of a snapshot is worked out from. */
export interface SnapshotFields {
  /** The id of the project. */
  readonly project: string
  readonly version: number
  readonly files: DefinitionFiles
  readonly engine_version: string
  /** The `schema` of its `project.yaml`. */
  readonly schema_version: string
  /** The default numbers of the code when it was applied. */
  readonly defaults: unknown
}

/**
 * The digest of a snapshot: the SHA-256 of the canonical form of its fields.
 * `task.created` holds it, and the check of a thread compares it.
 */
export const snapshotDigest = (fields: SnapshotFields) =>
  Effect.map(
    canonical({
      project: fields.project,
      version: fields.version,
      files: fields.files,
      engine_version: fields.engine_version,
      schema_version: fields.schema_version,
      defaults: fields.defaults,
    }),
    sha256,
  )

/** A stored snapshot, with its definition parsed. */
export interface Snapshot extends SnapshotFields {
  readonly digest: string
  readonly definition: Definition
  /**
   * What the parser read. The checks of a definition read it, and the graph
   * of the process is built from it. The same snapshot gives the same object.
   */
  readonly read: ReadDefinition
}

export interface ApplyOptions
  extends Pick<Deployment, 'subAgents' | 'workingTools'> {
  /**
   * The project that the apply goes to: its id or its current name. Without
   * it the apply goes to the project that the `name` of `project.yaml` names,
   * or creates one.
   */
  readonly project?: string | undefined
}

/**
 * What an apply replies. A definition with an error is not applied, and the
 * reply holds its problems. An applied definition can have problems that are
 * no error, such as a warning.
 */
export type ApplyReply = Applied | NotApplied

export interface NotApplied {
  readonly applied: false
  readonly problems: ReadonlyArray<Problem>
}

export interface Applied {
  readonly applied: true
  readonly problems: ReadonlyArray<Problem>
  /** The id of the project. */
  readonly project: string
  readonly name: string
  readonly version: number
  /**
   * The paths of the files that differ from the definition that was active
   * before, sorted: new, changed or gone. At the first apply every file.
   */
  readonly changed: ReadonlyArray<string>
  readonly created: boolean
  /** The name of the project before the apply, when the apply renamed it. */
  readonly renamedFrom?: string
}

/**
 * Checks the files and, when they have no error, stores them as the next
 * version of the snapshot of their project and makes it active, in one
 * transaction under the lock of the project. An actor whose id or name
 * holds a zero character is refused before the files are checked, and a
 * project that a text with one names is not there.
 */
export const applyDefinition = storeInput(
  Schema.Struct({
    actor: InputActor,
    project: Schema.optional(Name.project),
    subAgents: Schema.optional(Schema.Array(Text)),
  }),
  (_files: DefinitionFiles, actor: Actor, options: ApplyOptions = {}) => ({
    actor,
    project: options.project,
    subAgents: options.subAgents,
  }),
  Effect.fnUntraced(function* (
    { actor, project, subAgents }: { readonly actor: Actor } & ApplyOptions,
    input: DefinitionFiles,
    _actor: Actor,
    options: ApplyOptions = {},
  ): Effect.fn.Return<
    ApplyReply,
    CanonicalError | NotFoundError | DatabaseError | NoAnswerError,
    Database | TransactionClock
  > {
    // The whole check: every file, and how the files fit together.
    const files = withoutCases(input)
    const { definition, problems } = validateDefinition(files, {
      subAgents,
      ...(options.workingTools && { workingTools: options.workingTools }),
    })
    if (definition === undefined) return { applied: false, problems }
    const name = definition.project.name
    const database = yield* Database
    const clock = yield* TransactionClock
    return yield* apply(database, clock, files, definition, problems, actor, {
      project,
    }).pipe(
      // Why: each apply locks its own project, so two applies that give two
      // projects one free name both pass the check of the name. The second
      // one then breaks the constraint of the name when it writes, and its
      // transaction has rolled back by here.
      Effect.catchIf(
        (error) =>
          error._tag === 'DatabaseError' &&
          error.code === '23505' &&
          error.constraint === 'projects_name_key',
        () =>
          Effect.succeed({
            applied: false,
            problems: [...problems, nameTaken(files, name)],
          } satisfies ApplyReply),
      ),
    )
  }),
)

// The transaction of an apply, under the lock of its project.
const apply = (
  database: Database['Service'],
  clock: TransactionClock['Service'],
  files: DefinitionFiles,
  definition: Definition,
  problems: ReadonlyArray<Problem>,
  actor: Actor,
  options: ApplyOptions,
): Effect.Effect<
  ApplyReply,
  CanonicalError | NotFoundError | DatabaseError | NoAnswerError
> => {
  const name = definition.project.name
  return database.transaction((tx) =>
    Effect.gen(function* () {
      // The project, locked: the target, or the project of the name.
      const target =
        options.project === undefined
          ? yield* lockProject(tx, 'name', name)
          : yield* lockProject(
              tx,
              isId('prj', options.project) ? 'id' : 'name',
              options.project,
            )
      if (options.project !== undefined && target === undefined) {
        return yield* new NotFoundError({
          what: 'project',
          id: options.project,
          message: `no project has the id or the name ${options.project}`,
        })
      }
      // A rename to a name that another project holds.
      if (target !== undefined && target.name !== name) {
        const holders = yield* tx.query(
          'select 1 from projects where name = $1',
          [name],
        )
        if (holders.length > 0) {
          return {
            applied: false,
            problems: [...problems, nameTaken(files, name)],
          } satisfies ApplyReply
        }
      }
      let at = yield* clock.time(tx)
      let found = target
      let created = false
      // Why more than one round: another apply can take the name between
      // the read above and the write, and a rename can free the name again
      // before the project of the name is read. Each further round needs
      // two more applies in those same places.
      for (let round = 0; found === undefined && round < nameRounds; round++) {
        const id = yield* newId('prj', at)
        const inserted = yield* tx.query(
          `insert into projects (id, name) values ($1, $2)
             on conflict (name) do nothing returning id`,
          [id, name],
        )
        created = inserted.length > 0
        if (created) {
          found = { id, name, activeVersion: undefined }
        } else {
          // Another apply created the project of the name since it was read,
          // and this one waited for it.
          found = yield* lockProject(tx, 'name', name)
          at = yield* clock.time(tx)
        }
      }
      if (found === undefined) {
        return yield* Effect.die(
          new Error(
            `the project ${name} is neither there nor new after ${nameRounds} rounds`,
          ),
        )
      }
      const project = found.id
      const [active] =
        found.activeVersion === undefined
          ? []
          : yield* tx.query(
              'select files from definitions where project = $1 and version = $2',
              [project, found.activeVersion],
            )
      const changed = changedFiles(
        (active?.files as DefinitionFiles | undefined) ?? {},
        files,
      )
      const [last] = yield* tx.query(
        'select coalesce(max(version), 0) as version from definitions where project = $1',
        [project],
      )
      const version = Number(last?.version) + 1
      const fields: SnapshotFields = {
        project,
        version,
        files,
        engine_version: engineVersion,
        schema_version: definition.project.schema,
        defaults,
      }
      const digest = yield* snapshotDigest(fields)
      yield* tx.query(
        `insert into definitions
           (project, version, files, engine_version, schema_version, defaults,
            digest, applied_at, applied_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          project,
          version,
          JSON.stringify(files),
          fields.engine_version,
          fields.schema_version,
          JSON.stringify(defaults),
          digest,
          DateTime.toDate(at),
          JSON.stringify(actor),
        ],
      )
      // The project takes the name of the new snapshot.
      yield* tx.query(
        'update projects set name = $2, active_version = $3 where id = $1',
        [project, name, version],
      )
      return {
        applied: true,
        problems,
        project,
        name,
        version,
        changed,
        created,
        ...(found.name === name ? {} : { renamedFrom: found.name }),
      } satisfies ApplyReply
    }),
  )
}

// The rounds in which an apply writes the name of a new project or reads
// the project that holds it. A number of the code, which nobody meets.
const nameRounds = 3

interface LockedProject {
  readonly id: string
  readonly name: string
  readonly activeVersion: number | undefined
}

// The project of an id or a name, with its row locked, or nothing.
const lockProject = Effect.fnUntraced(function* (
  tx: Statements,
  by: 'id' | 'name',
  text: string,
) {
  const [row] = yield* tx.query(
    `select id, name, active_version from projects where ${by} = $1 for update`,
    [text],
  )
  if (row === undefined) return undefined
  return {
    id: String(row.id),
    name: String(row.name),
    activeVersion:
      row.active_version === null ? undefined : Number(row.active_version),
  } satisfies LockedProject
})

// The problem of a name that another project holds.
function nameTaken(files: DefinitionFiles, name: string): Problem {
  return {
    level: 'error',
    code: 'project_name_taken',
    file: 'project.yaml',
    path: '/name',
    ...positionOf(files, 'project.yaml', '/name'),
    message: `another project is named ${name}`,
    hint: 'Write another name, or apply to that project.',
  }
}

// The paths of the files that are new, changed or gone, sorted.
function changedFiles(
  before: DefinitionFiles,
  after: DefinitionFiles,
): ReadonlyArray<string> {
  const paths = new Set([...Object.keys(before), ...Object.keys(after)])
  return [...paths]
    .filter(
      (path) =>
        !Object.hasOwn(before, path) ||
        !Object.hasOwn(after, path) ||
        before[path] !== after[path],
    )
    .sort()
}

/**
 * The snapshot of a project at a version, from its stored files. Loading reads
 * the database and nothing else, so it may run under the lock of a task.
 */
export const loadDefinition = Effect.fnUntraced(function* (
  on: Statements,
  project: string,
  version: number,
) {
  const [row] = yield* on.query(
    `select project, version, files, engine_version, schema_version, defaults,
            digest
       from definitions where project = $1 and version = $2`,
    [project, version],
  )
  if (row === undefined) {
    return yield* new NotFoundError({
      what: 'project',
      id: project,
      message: `the project ${project} has no definition of version ${version}`,
    })
  }
  const files = row.files as DefinitionFiles
  const digest = String(row.digest)
  const key = `${project}:${version}:${digest}`
  let found = parsed.get(key)
  if (found === undefined) {
    const result = parseDefinition(files, 'snapshot')
    if (result.definition === undefined) {
      return yield* Effect.die(
        new Error(
          `the definition of version ${version} of the project ${project} does not parse`,
          { cause: result.problems },
        ),
      )
    }
    found = { definition: result.definition, read: result.read }
    parsed.set(key, found)
  }
  const { definition, read } = found
  return {
    project,
    version,
    files,
    engine_version: String(row.engine_version),
    schema_version: String(row.schema_version),
    defaults: row.defaults,
    digest,
    definition,
    read,
  } satisfies Snapshot
})

// The parsed definitions of the versions that were loaded last, each with
// what the parser read, by the project, the version and the digest. Why the
// digest too: a snapshot never changes, and two databases can hold the same
// project id and version. Why a limit: every apply makes a version, and a
// definition can hold 16 MB of files. A version that was dropped is parsed
// again from its stored files. The limit is a number of the code and no
// default number of the design: nobody who writes a definition meets it.
const parsed = recentlyUsed<
  string,
  { readonly definition: Definition; readonly read: ReadDefinition }
>(32)

// A new task uses the active version. An unfinished task can still run with
// an older one. Select both in one statement before reading immutable versions.
export const maskingDefinitions = Effect.fnUntraced(function* (on: Statements) {
  const versions = yield* on.query(
    `select id as project, active_version as version from projects where active_version is not null
     union
     select project, definition_version from tasks where state not in ('finished', 'cancelled')`,
  )
  return yield* Effect.forEach(versions, (row) =>
    Effect.map(
      loadDefinition(on, String(row.project), Number(row.version)),
      (snapshot) => snapshot.read,
    ),
  )
})

/** The active snapshot of a project that its id or its name names. */
export const activeDefinition = storeInput(
  Schema.Struct({ project: Name.project }),
  (_on: Statements, project: string) => ({ project }),
  Effect.fnUntraced(function* (
    { project }: { readonly project: string },
    on: Statements,
  ) {
    const [row] = yield* on.query(
      `select id, active_version from projects where id = $1 or name = $1`,
      [project],
    )
    if (row === undefined || row.active_version === null) return undefined
    return yield* loadDefinition(on, String(row.id), Number(row.active_version))
  }),
  // A text with a zero character names no project, so it has none.
  () => Effect.undefined,
)
