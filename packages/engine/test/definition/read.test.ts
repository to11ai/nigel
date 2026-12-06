import {
  cp,
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { parseDefinition } from '../../src/definition/parse.ts'
import {
  DefinitionFolderError,
  DefinitionReadError,
  readDefinitionDir,
} from '../../src/definition/read.ts'
import { fixture, fixtures } from '../helpers/fixtures.ts'

// A folder in a temporary place, removed when the test ends.
const temporaryFolder = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), 'nigel-definition-'))),
  (folder) =>
    Effect.promise(() => rm(folder, { recursive: true, force: true })),
)

// A copy of the fixture in a temporary folder, with some files added.
// Returns the temporary folder; the definition is its `definition` folder.
const example = (files: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const folder = yield* temporaryFolder
    const definition = join(folder, 'definition')
    yield* Effect.promise(async () => {
      await cp(join(fixtures, 'issue-to-pr'), definition, { recursive: true })
      for (const [path, text] of Object.entries(files)) {
        await mkdir(dirname(join(definition, path)), { recursive: true })
        await writeFile(join(definition, path), text)
      }
    })
    return { folder, definition }
  })

describe('reading a definition folder', () => {
  it.effect(
    'gives the files of the example, which parse without problems',
    () =>
      Effect.gen(function* () {
        const { definition } = yield* example()
        const files = yield* readDefinitionDir(definition)
        assert.deepStrictEqual(
          files,
          yield* Effect.promise(() => fixture('issue-to-pr')),
        )
        assert.deepStrictEqual(parseDefinition(files).problems, [])
      }),
  )

  it.effect('gives every file of a skill, and of processes/', () =>
    Effect.gen(function* () {
      const { definition } = yield* example({
        'skills/grilling/SKILL.md': 'Ask.\n',
        'skills/grilling/reference/questions.md': 'Why?\n',
        'processes/review.yaml': 'stages: {}\n',
      })
      const files = yield* readDefinitionDir(definition)
      assert.strictEqual(files['skills/grilling/SKILL.md'], 'Ask.\n')
      assert.strictEqual(
        files['skills/grilling/reference/questions.md'],
        'Why?\n',
      )
      assert.strictEqual(files['processes/review.yaml'], 'stages: {}\n')
    }),
  )

  it.effect('leaves tests/ and the other entries at the top alone', () =>
    Effect.gen(function* () {
      const { definition } = yield* example({
        'tests/merged.yaml': 'task: {}\n',
        'README.md': 'A definition.\n',
        'drafts/planner.md': 'Later.\n',
      })
      const files = yield* readDefinitionDir(definition)
      assert.deepStrictEqual(
        Object.keys(files).sort(),
        Object.keys(yield* Effect.promise(() => fixture('issue-to-pr'))).sort(),
      )
    }),
  )

  it.effect(
    'gives a file with a wrong ending to parsing, which reports it',
    () =>
      Effect.gen(function* () {
        const { definition } = yield* example({
          'agents/reviewer.yaml': 'a: 1\n',
        })
        const files = yield* readDefinitionDir(definition)
        assert.deepStrictEqual(
          parseDefinition(files).problems.map(({ code, file }) => [code, file]),
          [['unexpected_file', 'agents/reviewer.yaml']],
        )
      }),
  )

  it.effect('gives a project.yml to parsing, which names it', () =>
    Effect.gen(function* () {
      const { definition } = yield* example()
      yield* Effect.promise(() =>
        rename(
          join(definition, 'project.yaml'),
          join(definition, 'project.yml'),
        ),
      )
      const files = yield* readDefinitionDir(definition)
      const [problem] = parseDefinition(files).problems
      assert.strictEqual(problem?.code, 'project_missing')
      assert.include(problem?.message, 'project.yml')
    }),
  )
})

// Makes a link at `path` inside `folder` that points to `target`.
const link = (folder: string, path: string, target: string) =>
  Effect.promise(async () => {
    await mkdir(dirname(join(folder, path)), { recursive: true })
    await symlink(target, join(folder, path))
  })

const write = (folder: string, path: string, text: string) =>
  Effect.promise(async () => {
    await mkdir(dirname(join(folder, path)), { recursive: true })
    await writeFile(join(folder, path), text)
  })

describe('a symbolic link in a definition folder', () => {
  it.effect('to a file inside the folder is read like any other file', () =>
    Effect.gen(function* () {
      const { definition } = yield* example({ 'shared/SKILL.md': 'Ask.\n' })
      yield* link(
        definition,
        'skills/grilling/SKILL.md',
        '../../shared/SKILL.md',
      )
      yield* link(definition, 'skills/tdd', '../shared')
      const files = yield* readDefinitionDir(definition)
      assert.strictEqual(files['skills/grilling/SKILL.md'], 'Ask.\n')
      assert.strictEqual(files['skills/tdd/SKILL.md'], 'Ask.\n')
    }),
  )

  it.effect('to a place inside a root that the caller names is read', () =>
    Effect.gen(function* () {
      const { folder, definition } = yield* example()
      yield* write(folder, 'common/grilling/SKILL.md', 'Ask.\n')
      yield* link(definition, 'skills/grilling', '../../common/grilling')
      const files = yield* readDefinitionDir(definition, { root: folder })
      assert.strictEqual(files['skills/grilling/SKILL.md'], 'Ask.\n')
    }),
  )

  it.effect('to a folder above it is not followed in a circle', () =>
    Effect.gen(function* () {
      const { definition } = yield* example({
        'skills/grilling/SKILL.md': 'Ask.\n',
      })
      yield* link(definition, 'skills/grilling/again', '..')
      const files = yield* readDefinitionDir(definition)
      assert.strictEqual(files['skills/grilling/SKILL.md'], 'Ask.\n')
      assert.strictEqual(
        files['skills/grilling/again/grilling/SKILL.md'],
        undefined,
      )
    }),
  )

  it.effect.each([
    ['a folder outside', 'skills/grilling', (outside: string) => outside],
    [
      'one file outside',
      'agents/reviewer.md',
      (outside: string) => join(outside, 'reviewer.md'),
    ],
  ] as const)('to %s the root is refused', ([, path, target]) =>
    Effect.gen(function* () {
      const { folder, definition } = yield* example()
      const outside = join(folder, 'outside')
      yield* write(outside, 'reviewer.md', '---\na: 1\n---\n')
      yield* link(definition, path, target(outside))
      const error = yield* Effect.flip(readDefinitionDir(definition))
      assert.instanceOf(error, DefinitionReadError)
      assert.strictEqual(error._tag, 'DefinitionReadError')
      assert.deepStrictEqual(error.problems, [
        {
          level: 'error',
          code: 'link_outside',
          file: path,
          path: '/',
          message: `the link points outside ${definition}; a definition may only link to files inside it`,
        },
      ])
    }),
  )

  it.effect('to a link to the outside is refused', () =>
    Effect.gen(function* () {
      const { folder, definition } = yield* example({ 'shared/x.md': 'x' })
      yield* write(folder, 'outside/SKILL.md', 'Ask.\n')
      yield* link(definition, 'shared/grilling', join(folder, 'outside'))
      yield* link(definition, 'skills/grilling', '../shared/grilling')
      const error = yield* Effect.flip(readDefinitionDir(definition))
      assert.instanceOf(error, DefinitionReadError)
      assert.deepStrictEqual(
        error.problems.map(({ code, file }) => [code, file]),
        [['link_outside', 'skills/grilling']],
      )
    }),
  )

  it.effect('outside a root that the caller names is refused', () =>
    Effect.gen(function* () {
      const { folder, definition } = yield* example()
      yield* link(definition, 'skills/grilling', folder)
      const error = yield* Effect.flip(
        readDefinitionDir(definition, { root: join(folder, 'definition') }),
      )
      assert.instanceOf(error, DefinitionReadError)
      assert.deepStrictEqual(
        error.problems.map(({ code, file }) => [code, file]),
        [['link_outside', 'skills/grilling']],
      )
    }),
  )
})

const megabyte = 1024 * 1024

describe('the limits on the files of a folder', () => {
  it.effect('refuse more than 1,000 files', () =>
    Effect.gen(function* () {
      const { definition } = yield* example()
      yield* Effect.promise(async () => {
        await mkdir(join(definition, 'skills/many'), { recursive: true })
        for (let i = 0; i < 1_000; i++) {
          await writeFile(join(definition, `skills/many/${i}.md`), 'x')
        }
      })
      const error = yield* Effect.flip(readDefinitionDir(definition))
      assert.instanceOf(error, DefinitionReadError)
      assert.deepStrictEqual(error.problems, [
        {
          level: 'error',
          code: 'limit',
          path: '/',
          message: 'a definition holds at most 1,000 files',
        },
      ])
    }),
  )

  it.effect('refuse a file of more than 1 MB, and stop at the first one', () =>
    Effect.gen(function* () {
      const { definition } = yield* example({
        'skills/big/a.md': 'x'.repeat(megabyte + 1),
        'skills/big/b.md': 'x'.repeat(megabyte + 1),
        'skills/big/c.md': 'x'.repeat(megabyte),
      })
      const error = yield* Effect.flip(readDefinitionDir(definition))
      assert.instanceOf(error, DefinitionReadError)
      assert.deepStrictEqual(error.problems, [
        {
          level: 'error',
          code: 'limit',
          file: 'skills/big/a.md',
          path: '/',
          line: 1,
          column: 1,
          message: 'a file of a definition is at most 1 MB',
        },
      ])
    }),
  )

  it.effect('refuse files of more than 16 MB together', () =>
    Effect.gen(function* () {
      const files: Record<string, string> = {}
      for (let i = 0; i < 16; i++)
        files[`skills/big/${i}.md`] = 'x'.repeat(megabyte)
      const { definition } = yield* example(files)
      const error = yield* Effect.flip(readDefinitionDir(definition))
      assert.instanceOf(error, DefinitionReadError)
      assert.deepStrictEqual(error.problems, [
        {
          level: 'error',
          code: 'limit',
          path: '/',
          message: 'the files of a definition are at most 16 MB together',
        },
      ])
    }),
  )

  // Why: each folder links twice to the next, so the walk would visit the
  // last of 25 folders 2^24 times without reading one file.
  it.effect('stop after 10,000 folders and links', () =>
    Effect.gen(function* () {
      const { definition } = yield* example()
      yield* Effect.promise(async () => {
        const levels = 25
        for (let level = 0; level < levels; level++) {
          const folder = join(definition, `skills/wide/${level}`)
          await mkdir(folder, { recursive: true })
          if (level + 1 < levels) {
            await symlink(
              join(definition, `skills/wide/${level + 1}`),
              join(folder, 'a'),
            )
            await symlink(
              join(definition, `skills/wide/${level + 1}`),
              join(folder, 'b'),
            )
          }
        }
      })
      const error = yield* Effect.flip(readDefinitionDir(definition))
      assert.instanceOf(error, DefinitionReadError)
      assert.deepStrictEqual(error.problems, [
        {
          level: 'error',
          code: 'limit',
          path: '/',
          message:
            'reading a definition passes through at most 10,000 folders and links',
        },
      ])
    }),
  )
})

describe('a folder that cannot be read', () => {
  it.effect('fails with the error of the file system', () =>
    Effect.gen(function* () {
      const folder = yield* temporaryFolder
      const error = yield* Effect.flip(
        readDefinitionDir(join(folder, 'missing')),
      )
      assert.instanceOf(error, DefinitionFolderError)
      assert.strictEqual(error._tag, 'DefinitionFolderError')
      assert.strictEqual(error.code, 'ENOENT')
      assert.isDefined(error.cause)
    }),
  )
})
