import { assert, describe, it } from '@effect/vitest'
import { DateTime, Deferred, Effect, Fiber } from 'effect'
import { requestedCapabilities } from '../../src/definition/agent.ts'
import type { DefinitionFiles } from '../../src/definition/parse.ts'
import { validateDefinition } from '../../src/definition/validate.ts'
import { createTask } from '../../src/engine/create.ts'
import { canonical } from '../../src/store/canonical.ts'
import { Database } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import { sha256 } from '../../src/store/hash.ts'
import { decodeId, newId } from '../../src/store/ids.ts'
import { NotFoundError } from '../../src/store/not-found.ts'
import {
  activeDefinition,
  applyDefinition,
  loadDefinition,
} from '../../src/store/snapshots.ts'
import { findTask } from '../../src/store/task.ts'
import { readThread, verifyThread } from '../../src/store/thread.ts'
import { withTask } from '../../src/store/with-task.ts'
import { testTransactionClock } from '../helpers/clock.ts'
import { testDatabase } from '../helpers/database.ts'
import { chain, newTask, withProcess } from '../helpers/engine.ts'
import { byHand } from '../helpers/fold.ts'
import {
  applyFiles,
  applyFixture,
  fixtureFiles,
  named,
} from '../helpers/snapshots.ts'
import { alice, comment, insertProject, withStore } from '../helpers/store.ts'

// Returns once a session of this database waits for a lock.
const untilWaitingForLock = (owner: Database['Service']) =>
  Effect.gen(function* () {
    for (;;) {
      const [row] = yield* owner.query(
        `select count(*)::int as n from pg_locks l
           join pg_stat_activity a using (pid)
          where not l.granted and a.datname = current_database()`,
      )
      if (Number(row?.n) > 0) return
      yield* Effect.yieldNow
    }
  })

describe('applying a definition', () => {
  it.effect('still reads snapshots accepted before the path limit', () =>
    withStore(({ app, owner }) =>
      Effect.gen(function* () {
        const { project, version } = yield* applyFixture()
        const file = 'x'.repeat(1024)
        yield* owner.query(
          `update definitions set files = files || $2::jsonb where project = $1`,
          [project, JSON.stringify({ [`skills/docs/${file}`]: 'old' })],
        )
        const snapshot = yield* loadDefinition(app, project, version)
        assert.strictEqual(snapshot.definition.skills.docs?.[file], 'old')
      }),
    ),
  )

  it.effect(
    'checks the same UTF-8 path limit as validation and keeps the active version on refusal',
    () =>
      withStore(({ app }) =>
        Effect.gen(function* () {
          const files = yield* fixtureFiles
          const path = `skills/docs/${'é'.repeat(506)}`
          const exact = { ...files, [path]: 'x' }
          assert.isTrue(validateDefinition(exact).ok)
          const first = yield* applyFiles(exact)
          const longer = { ...files, [`${path}x`]: 'x' }
          const checked = validateDefinition(longer)
          assert.isFalse(checked.ok)
          assert.deepInclude(checked.problems[0], {
            code: 'limit',
            file: `${path}x`,
          })
          assert.deepStrictEqual(yield* applyDefinition(longer, alice), {
            applied: false,
            problems: checked.problems,
          })
          assert.strictEqual(
            (yield* activeDefinition(app, first.project))?.version,
            first.version,
          )
          assert.strictEqual(
            (yield* applyFiles(files)).version,
            first.version + 1,
          )
        }),
      ),
  )

  it.effect(
    'ignores cases even when the caller supplies the whole folder',
    () =>
      withStore(({ app }) =>
        Effect.gen(function* () {
          const files = yield* fixtureFiles
          const before = yield* applyFiles({
            ...files,
            'tests/draft.yaml': 'task: {}',
          })
          const changed = { ...files, 'tests/draft.yaml': 'broken: [\0' }
          assert.deepStrictEqual(
            validateDefinition(changed),
            validateDefinition(files),
          )
          const after = yield* applyFiles(changed)
          assert.deepStrictEqual(after.changed, [])
          for (const applied of [before, after]) {
            const snapshot = yield* loadDefinition(
              app,
              applied.project,
              applied.version,
            )
            assert.deepStrictEqual(snapshot.files, files)
          }
        }),
      ),
  )

  it.effect('keeps omission distinct from every explicit agent policy', () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const files = yield* fixtureFiles
        const first = yield* applyFiles(files)
        const none = {
          files: 'none',
          shell: false,
          web: 'none',
          enforcement: 'report',
          delegation: 'off',
        }
        for (const choices of [
          {},
          { files: 'read' },
          { shell: true },
          { web: 'search' },
          { enforcement: 'report' },
          { delegation: 'auto' },
          { files: 'write', shell: false, web: 'fetch' },
          { files: 'none', web: 'both', delegation: 'off' },
        ] as const) {
          const source = `---\ncapabilities: ${JSON.stringify(choices)}\nharness: { type: fake }\nenvironment: docker-node\n---\nPlan.`
          yield* applyFiles({ ...files, 'agents/planner.md': source })
          const active = yield* activeDefinition(app, first.project)
          const written = active?.definition.agents.planner?.capabilities
          assert.deepStrictEqual(written, choices)
          assert.deepStrictEqual(requestedCapabilities(written), {
            ...none,
            ...choices,
          })
          assert.strictEqual(active?.files['agents/planner.md'], source)
        }
        const old = yield* loadDefinition(app, first.project, first.version)
        assert.notProperty(old.definition.agents.planner, 'capabilities')
        assert.isUndefined(
          requestedCapabilities(old.definition.agents.planner?.capabilities),
        )
        assert.deepStrictEqual(old.files, files)
      }),
    ),
  )

  it.effect(
    'creates a project with a new id and makes version 1 active, and a second apply is version 2',
    () =>
      withStore(({ app }) =>
        Effect.gen(function* () {
          const first = yield* applyFixture()
          assert.strictEqual(decodeId(first.project)?.kind, 'prj')
          assert.strictEqual(first.name, 'issue-to-pr')
          assert.strictEqual(first.version, 1)
          assert.strictEqual(first.created, true)
          const active = yield* activeDefinition(app, first.project)
          assert.strictEqual(active?.version, 1)
          assert.strictEqual(
            active?.definition.project.process.start,
            'planning',
          )

          const second = yield* applyFixture()
          assert.strictEqual(second.project, first.project)
          assert.strictEqual(second.version, 2)
          assert.strictEqual(second.created, false)
          assert.strictEqual(
            (yield* activeDefinition(app, first.project))?.version,
            2,
          )
        }),
      ),
  )

  it.effect(
    'gives two projects two ids in two fresh databases, for the same files at the same time',
    () =>
      Effect.gen(function* () {
        const apply = Effect.gen(function* () {
          const database = yield* testDatabase
          return yield* applyFixture().pipe(
            Effect.provideService(Database, database.app),
            Effect.provide(testTransactionClock),
          )
        })
        const first = yield* apply
        const second = yield* apply
        assert.strictEqual(first.name, second.name)
        assert.deepStrictEqual(
          decodeId(first.project)?.time,
          decodeId(second.project)?.time,
        )
        assert.notStrictEqual(first.project, second.project)
      }),
  )

  it.effect(
    'names the files that differ from the active definition, sorted',
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const files = yield* fixtureFiles
          const first = yield* applyFiles(files)
          assert.deepStrictEqual(first.changed, [
            'agents/builder.md',
            'agents/planner.md',
            'environments/docker-node.yaml',
            'project.yaml',
            'signals/labeled-issue.yaml',
          ])
          assert.deepStrictEqual((yield* applyFiles(files)).changed, [])

          // A file that goes, one that changes and one that is new. No stage
          // names the signal file or the new agent.
          const { 'signals/labeled-issue.yaml': _, ...rest } = files
          const next = yield* applyFiles({
            ...rest,
            'agents/planner.md': `${files['agents/planner.md']}\nBe brief.\n`,
            'agents/reviewer.md': files['agents/builder.md'] ?? '',
          })
          assert.deepStrictEqual(next.changed, [
            'agents/planner.md',
            'agents/reviewer.md',
            'signals/labeled-issue.yaml',
          ])
        }),
      ),
  )

  it.effect(
    'applies no definition with an error, and the active one stays',
    () =>
      withStore(({ app }) =>
        Effect.gen(function* () {
          const files = yield* fixtureFiles
          const first = yield* applyFiles(files)
          const broken = {
            ...files,
            'project.yaml': (files['project.yaml'] ?? '').replace(
              'schema: v1',
              'schema: v9',
            ),
          }
          const reply = yield* applyDefinition(broken, alice)
          assert.strictEqual(reply.applied, false)
          assert.deepStrictEqual(
            reply.problems
              .filter(({ level }) => level === 'error')
              .map(({ file, path }) => ({ file, path })),
            [{ file: 'project.yaml', path: '/schema' }],
          )
          assert.strictEqual(
            (yield* activeDefinition(app, first.project))?.version,
            1,
          )
          assert.strictEqual((yield* applyFiles(files)).version, 2)

          // Nor is a definition applied whose files do not fit together.
          const { 'agents/builder.md': _, ...withoutAgent } = files
          const unfit = yield* applyDefinition(withoutAgent, alice)
          assert.strictEqual(unfit.applied, false)
          assert.deepStrictEqual(
            unfit.problems
              .filter(({ level }) => level === 'error')
              .map(({ code }) => code),
            ['unknown_agent'],
          )
          assert.strictEqual(
            (yield* activeDefinition(app, first.project))?.version,
            2,
          )

          // Nor does it create a project.
          const other = yield* applyDefinition(named(broken, 'web'), alice)
          assert.strictEqual(other.applied, false)
          assert.strictEqual(yield* activeDefinition(app, 'web'), undefined)
        }),
      ),
  )
})

describe('a snapshot', () => {
  it.effect(
    'records the version of the engine, the schema of project.yaml and the default numbers',
    () =>
      withStore(({ app }) =>
        Effect.gen(function* () {
          const { project } = yield* applyFixture()
          const snapshot = yield* loadDefinition(app, project, 1)
          assert.strictEqual(snapshot.engine_version, '0.1.0')
          assert.strictEqual(snapshot.schema_version, 'v1')
          // The numbers that the code has, as JSON holds them.
          assert.deepStrictEqual(
            snapshot.defaults,
            JSON.parse(JSON.stringify(defaults)),
          )
          const recorded = snapshot.defaults as typeof defaults
          assert.strictEqual(recorded.thread.page, 500)
          assert.strictEqual(recorded.expression.characters, 2000)
        }),
      ),
  )

  it.effect(
    'has as digest the SHA-256 of the canonical form of its fields, and the same files as version 2 give another digest',
    () =>
      withStore(({ app }) =>
        Effect.gen(function* () {
          const files = yield* fixtureFiles
          const { project } = yield* applyFiles(files)
          yield* applyFiles(files)
          const first = yield* loadDefinition(app, project, 1)
          const second = yield* loadDefinition(app, project, 2)
          for (const snapshot of [first, second]) {
            const text = yield* canonical({
              project,
              version: snapshot.version,
              files,
              engine_version: '0.1.0',
              schema_version: 'v1',
              defaults: snapshot.defaults,
            })
            assert.strictEqual(snapshot.digest, sha256(text))
          }
          assert.notStrictEqual(first.digest, second.digest)
        }),
      ),
  )
})

describe('loading a definition', () => {
  it.effect(
    'gives a task the snapshot that it started with, also after a newer apply',
    () =>
      withStore(({ app }) =>
        Effect.gen(function* () {
          const files = yield* fixtureFiles
          const { project } = yield* applyFiles(files)
          const { id: task } = yield* createTask(newTask(project))
          const planner = `${files['agents/planner.md']}Be brief.\n`
          yield* applyFiles({ ...files, 'agents/planner.md': planner })

          const started = yield* withTask(task, (change) =>
            Effect.succeed(change.task),
          )
          const snapshot = yield* loadDefinition(
            app,
            started.project,
            started.definitionVersion,
          )
          assert.strictEqual(snapshot.version, 1)
          assert.deepStrictEqual(snapshot.files, files)
          assert.notInclude(
            snapshot.definition.agents.planner?.instructions,
            'Be brief.',
          )
          const active = yield* activeDefinition(app, project)
          assert.strictEqual(active?.version, 2)
          assert.include(
            active?.definition.agents.planner?.instructions,
            'Be brief.',
          )
        }),
      ),
  )

  it.effect('parses each version once', () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const files = yield* fixtureFiles
        const { project } = yield* applyFiles(files)
        yield* applyFiles(files)
        const first = yield* loadDefinition(app, project, 1)
        const second = yield* loadDefinition(app, project, 2)
        assert.strictEqual(
          (yield* loadDefinition(app, project, 1)).definition,
          first.definition,
        )
        assert.strictEqual(
          (yield* activeDefinition(app, project))?.definition,
          second.definition,
        )
        assert.notStrictEqual(first.definition, second.definition)
      }),
    ),
  )

  it.effect('fails with NotFoundError for a version that is not there', () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { project } = yield* applyFixture()
        const error = yield* Effect.flip(loadDefinition(app, project, 2))
        assert.instanceOf(error, NotFoundError)
        assert.strictEqual(error.what, 'project')
        assert.strictEqual(error.id, project)
      }),
    ),
  )

  it.effect(
    'finds the active definition by the id and by the name of a project, and nothing for an unknown one',
    () =>
      withStore(({ app }) =>
        Effect.gen(function* () {
          const { project } = yield* applyFixture()
          assert.strictEqual(
            (yield* activeDefinition(app, project))?.project,
            project,
          )
          assert.strictEqual(
            (yield* activeDefinition(app, 'issue-to-pr'))?.project,
            project,
          )
          assert.strictEqual(yield* activeDefinition(app, 'web'), undefined)
          assert.strictEqual(
            yield* activeDefinition(app, 'prj_01m8xj3jm0ebsacsd61g9d528s'),
            undefined,
          )
        }),
      ),
  )
})

describe('the check of a thread', () => {
  it.effect(
    'names task.created when the stored files of the snapshot were changed by hand',
    () =>
      withStore((database) =>
        Effect.gen(function* () {
          const { project } = yield* applyFixture()
          const { id: task } = yield* createTask(newTask(project))
          const [created] = yield* readThread(database.app, task)
          yield* comment(task, 'first')
          assert.deepStrictEqual(yield* verifyThread(database.app, task), {
            fits: true,
            // The five events of the creation in the loop of the fixture,
            // and the comment.
            events: 6,
          })

          yield* database.owner.query(
            `update definitions
                set files = jsonb_set(files, '{agents/planner.md}', '"changed"')
              where project = $1 and version = 1`,
            [project],
          )
          assert.deepStrictEqual(yield* verifyThread(database.app, task), {
            fits: false,
            cursor: created?.cursor ?? '',
            type: 'task.created',
            field: 'definition',
          })
        }),
      ),
  )

  it.effect(
    'does not check the snapshot of a thread without task.created',
    () =>
      withStore(({ app, owner }) =>
        Effect.gen(function* () {
          // The snapshot of this project holds no files, and its digest is
          // not that of its fields.
          const project = yield* insertProject(owner)
          const task = yield* newId('tsk', DateTime.makeUnsafe(0))
          // The engine writes task.created when it creates a task, so a task
          // without it is made by hand.
          yield* owner.query(
            `insert into tasks
               (id, project, number, definition_version, title, inputs,
                state, created_at, updated_at)
             values ($1, $2, 1, 1, 'Add a health check', $3, 'open', $4, $4)`,
            [
              task,
              project,
              JSON.stringify({ body: '', trust: 'person' }),
              new Date(0),
            ],
          )
          yield* byHand(owner, task, 'the task has no task.created')
          yield* comment(task, 'first')
          assert.deepStrictEqual(yield* verifyThread(app, task), {
            fits: true,
            events: 1,
          })
        }),
      ),
  )
})

describe('an apply with a target', () => {
  it.effect.each([
    ['its id', (project: string) => project],
    ['its current name', () => 'issue-to-pr'],
  ] as const)('goes to the project that %s names', ([, target]) =>
    withStore(() =>
      Effect.gen(function* () {
        const first = yield* applyFixture()
        const second = yield* applyFixture({ project: target(first.project) })
        assert.strictEqual(second.project, first.project)
        assert.strictEqual(second.version, 2)
        assert.strictEqual(second.created, false)
        assert.notProperty(second, 'renamedFrom')
      }),
    ),
  )

  it.effect(
    'renames the project to the name of project.yaml, and the project keeps its id, its versions and its tasks',
    () =>
      withStore(({ app }) =>
        Effect.gen(function* () {
          // The project `api` holds version 1 and task 1.
          const api = yield* applyFiles(
            named(withProcess(yield* fixtureFiles, chain), 'api'),
          )
          const { id: task } = yield* createTask(newTask(api.project))
          const reply = yield* applyFixture({ project: 'api' })
          assert.strictEqual(reply.project, api.project)
          assert.strictEqual(reply.name, 'issue-to-pr')
          assert.strictEqual(reply.renamedFrom, 'api')
          assert.strictEqual(reply.version, 2)
          assert.strictEqual(reply.created, false)
          assert.strictEqual(
            (yield* activeDefinition(app, 'issue-to-pr'))?.project,
            api.project,
          )
          assert.strictEqual(yield* activeDefinition(app, 'api'), undefined)

          assert.strictEqual(yield* findTask(app, 'issue-to-pr#1'), task)
          const old = yield* Effect.flip(findTask(app, 'api#1'))
          assert.instanceOf(old, NotFoundError)

          assert.strictEqual(
            (yield* applyFixture({ project: api.project })).version,
            3,
          )
        }),
      ),
  )

  it.effect('and the old name creates a new project without a target', () =>
    withStore(() =>
      Effect.gen(function* () {
        const api = yield* applyFiles(named(yield* fixtureFiles, 'api'))
        yield* applyFixture({ project: 'api' })
        const reply = yield* applyFiles(named(yield* fixtureFiles, 'api'))
        assert.notStrictEqual(reply.project, api.project)
        assert.strictEqual(reply.created, true)
        assert.strictEqual(reply.version, 1)
      }),
    ),
  )

  it.effect.each([
    ['its id', (web: string) => web],
    ['its current name', () => 'web'],
  ] as const)(
    'refuses a name that another project holds, with a target by %s, and nothing changes',
    ([, target]) =>
      withStore(({ app }) =>
        Effect.gen(function* () {
          const files = yield* fixtureFiles
          const web = yield* applyFiles(named(files, 'web'))
          const other = yield* applyFiles(files)
          const reply = yield* applyDefinition(files, alice, {
            project: target(web.project),
          })
          assert.strictEqual(reply.applied, false)
          assert.deepStrictEqual(
            reply.problems
              .filter(({ level }) => level === 'error')
              .map(({ level, code, file, path, line }) => ({
                level,
                code,
                file,
                path,
                line,
              })),
            [
              {
                level: 'error',
                code: 'project_name_taken',
                file: 'project.yaml',
                path: '/name',
                line: 2,
              },
            ],
          )
          const stays = yield* activeDefinition(app, 'web')
          assert.strictEqual(stays?.project, web.project)
          assert.strictEqual(stays?.version, 1)
          const taken = yield* activeDefinition(app, 'issue-to-pr')
          assert.strictEqual(taken?.project, other.project)
          assert.strictEqual(taken?.version, 1)
        }),
      ),
  )

  // Why: each apply locks its own project, so two renames to one free name
  // both pass the check, and the second one meets the name at its write.
  it.effect(
    'refuses a name that another apply takes at the same moment, and nothing changes',
    () =>
      withStore(({ owner, app }) =>
        Effect.gen(function* () {
          const files = yield* fixtureFiles
          const web = yield* applyFiles(named(files, 'web'))
          // The other apply: it has written the name and has not committed.
          const written = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const other = yield* Effect.forkChild(
            owner.transaction((tx) =>
              Effect.gen(function* () {
                yield* tx.query(
                  'insert into projects (id, name) values ($1, $2)',
                  ['prj_01m8xj3jm0ebsacsd61g9d528s', 'issue-to-pr'],
                )
                yield* Deferred.succeed(written, undefined)
                yield* Deferred.await(release)
              }),
            ),
          )
          yield* Deferred.await(written)
          const renaming = yield* Effect.forkChild(
            applyDefinition(files, alice, { project: web.project }),
          )
          yield* untilWaitingForLock(owner)
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(other)
          const reply = yield* Fiber.join(renaming)
          assert.strictEqual(reply.applied, false)
          assert.deepStrictEqual(
            reply.problems
              .filter(({ level }) => level === 'error')
              .map(({ level, code, path }) => ({ level, code, path })),
            [{ level: 'error', code: 'project_name_taken', path: '/name' }],
          )
          const stays = yield* activeDefinition(app, 'web')
          assert.strictEqual(stays?.project, web.project)
          assert.strictEqual(stays?.version, 1)
        }),
      ),
  )

  // Why: an apply that finds its name taken reads the project of the name
  // next, and a rename in between leaves no project of that name to read.
  it.effect(
    'creates the project when a rename frees the name after another apply took it',
    () =>
      withStore(({ app }) =>
        Effect.gen(function* () {
          const files = yield* fixtureFiles
          // Another apply, with the plain connection of the control plane.
          const meanwhile = (other: DefinitionFiles, target?: string) =>
            applyFiles(other, { project: target }).pipe(
              Effect.provideService(Database, app),
              Effect.provide(testTransactionClock),
              Effect.orDie,
            )
          // The apply under test runs on a connection that lets the two
          // other applies in between its statements: one creates the
          // project of the name just before this apply writes the name, and
          // one renames that project just before this apply reads it.
          let taken: string | undefined
          let freed = false
          const between: Database['Service'] = {
            ...app,
            transaction: (body) =>
              app.transaction((tx) =>
                body({
                  query: (text, parameters) =>
                    Effect.gen(function* () {
                      if (/^\s*insert into projects/u.test(text)) {
                        if (taken === undefined) {
                          taken = (yield* meanwhile(files)).project
                        }
                      } else if (
                        /from projects where name = \$1 for update/u.test(
                          text,
                        ) &&
                        taken !== undefined &&
                        !freed
                      ) {
                        freed = true
                        yield* meanwhile(named(files, 'web'), taken)
                      }
                      return yield* tx.query(text, parameters)
                    }),
                }),
              ),
          }
          const reply = yield* applyFiles(files).pipe(
            Effect.provideService(Database, between),
          )
          assert.isTrue(freed)
          assert.strictEqual(reply.created, true)
          assert.strictEqual(reply.version, 1)
          assert.notStrictEqual(reply.project, taken)
          assert.strictEqual(
            (yield* activeDefinition(app, 'issue-to-pr'))?.project,
            reply.project,
          )
          assert.strictEqual(
            (yield* activeDefinition(app, 'web'))?.project,
            taken,
          )
        }),
      ),
  )

  it.effect('fails with NotFoundError when it finds no project', () =>
    withStore(() =>
      Effect.gen(function* () {
        const files = yield* fixtureFiles
        for (const target of ['web', 'prj_01m8xj3jm0ebsacsd61g9d528s']) {
          const error = yield* Effect.flip(
            applyDefinition(files, alice, { project: target }),
          )
          assert.instanceOf(error, NotFoundError)
          assert.strictEqual(error.what, 'project')
          assert.strictEqual(error.id, target)
        }
      }),
    ),
  )
})
