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
import { stageScript } from '../../src/cases/agent.ts'
import { checkSuite } from '../../src/definition/cases.ts'
import { definitionLimits } from '../../src/definition/limits.ts'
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

const exampleCase = `task: { title: Draft }
stages:
  plan: [{ plan: Write, extra: { free: true } }]
expect: { path: [planning, plan, plan_approval], state: waiting, stage: plan_approval }
`

describe('checking all cases before running any', () => {
  it.effect(
    'writes a numeric path after its child when the case lists the child first',
    () =>
      Effect.gen(function* () {
        const project = (yield* Effect.promise(() => fixture('issue-to-pr')))[
          'project.yaml'
        ]
        assert.isDefined(project)
        const { definition } = yield* example({
          'project.yaml': project.replace(
            'agent: planner',
            `agent: planner\n            artifacts: [{ file: '2' }, { file: 2/file }]`,
          ),
          'tests/write.yaml': `${exampleCase}outputs:\n  plan: [{ 2/file: child, '2': parent }]`,
        })
        const checked = (yield* checkSuite(definition)).suite?.cases[0]
        assert.isDefined(checked)
        const { script } = stageScript(checked.stages, checked.outputs)
        assert.deepStrictEqual(
          script(1, '', {
            env: { NIGEL_STAGE: 'plan', NIGEL_IDEMPOTENCY_KEY: 'a' },
          }).slice(0, 2),
          [
            { type: 'write', path: '2/file', text: 'child' },
            { type: 'write', path: '2', text: 'parent' },
          ],
        )
      }),
  )

  it.effect(
    'checks every output map against its producer and entry count',
    () =>
      Effect.gen(function* () {
        const project = (yield* Effect.promise(() => fixture('issue-to-pr')))[
          'project.yaml'
        ]
        assert.isDefined(project)
        const files = {
          'project.yaml': project.replace(
            'agent: planner',
            'agent: planner\n            artifacts: [{ file: out/plan.md }]',
          ),
          'tests/write.yaml': `${exampleCase}outputs:\n  plan: [{ out/plan.md: draft }]`,
          'tests/missing.yaml': `${exampleCase}outputs:\n  plan: [{}]`,
        }
        const valid = yield* example(files)
        assert.deepStrictEqual(
          (yield* checkSuite(valid.definition)).suite?.cases[1]?.outputs,
          { plan: [[['out/plan.md', 'draft']]] },
        )
        const { definition } = yield* example({
          ...files,
          'tests/absent.yaml': exampleCase,
          'tests/bad.yaml': `${exampleCase}outputs:
  plan:
    - ../escape: bad
      /absolute: bad
      wrong: unused
      out/plan.md: 1
    - {}
  planning: []
  check: []
  unknown: []`,
        })
        const { problems, suite } = yield* checkSuite(definition)
        assert.isUndefined(suite)
        assert.sameDeepMembers(
          problems
            .filter((p) => p.level === 'error')
            .map((p) => [p.path, p.line]),
          [
            ['/stages/plan', 3],
            ['/outputs/plan', 6],
            ['/outputs/plan/0/..~1escape', 7],
            ['/outputs/plan/0/~1absolute', 8],
            ['/outputs/plan/0/wrong', 9],
            ['/outputs/plan/0/out~1plan.md', 10],
            ['/outputs/planning', 12],
            ['/outputs/check', 13],
            ['/outputs/unknown', 14],
          ],
        )
      }),
  )

  it.effect('only terminal run failures can replace stage results', () =>
    Effect.gen(function* () {
      const { definition } = yield* example({
        'tests/fail.yaml': `task: { title: Draft }
stages:
  plan: [timeout, could_not_run, not_passed]
  check: [command_killed, reported_could_not_run, { exit_code: 75 }]
expect: { path: [planning, plan], state: needs_decision, stage: plan, reason: 'run_failed:unknown' }`,
      })
      const { problems, suite } = yield* checkSuite(definition)
      assert.isUndefined(suite)
      assert.sameMembers(
        problems.filter((p) => p.level === 'error').map((p) => p.path),
        [
          '/stages/plan/1',
          '/stages/plan/2',
          '/stages/check/1',
          '/expect/reason',
        ],
      )
    }),
  )

  it.effect('checks action files against the schema only on zero exit', () =>
    Effect.gen(function* () {
      const project = (yield* Effect.promise(() => fixture('issue-to-pr')))[
        'project.yaml'
      ]
      assert.isDefined(project)
      const { definition } = yield* example({
        'project.yaml': project.replace(
          'run: npm test',
          `run: npm test
            could_not_run: 75
            result:
              type: object
              additionalProperties: false
              required: [count]
              properties:
                count: { type: integer }`,
        ),
        'tests/check.yaml': `task: { title: Check }
stages:
  check:
    - { exit_code: 1 }
    - { exit_code: 0, result: { count: 3 } }
    - { exit_code: 0, result: { count: false } }
    - { exit_code: 0 }
    - { exit_code: 75 }
    - { exit_code: 1, result: { count: 9007199254740992 } }
    - { exit_code: 1, result: { ok: true, exit_code: 0 } }
    - { exit_code: 1, result: [] }
    - { exit_code: 1.5 }
    - { exit_code: 256 }
    - { exit_code: -1 }
    - { count: 3 }
expect: { path: [], state: finished }`,
      })
      const { problems, suite } = yield* checkSuite(definition)
      assert.isUndefined(suite)
      assert.sameMembers(
        problems.filter((p) => p.level === 'error').map((p) => p.path),
        [
          '2/result/count',
          '3/result',
          '4/exit_code',
          '5/result/count',
          '6/result/ok',
          '6/result/exit_code',
          '7/result',
          '8/exit_code',
          '9/exit_code',
          '10/exit_code',
          '11/count',
          '11/exit_code',
        ].map((path) => `/stages/check/${path}`),
      )
    }),
  )

  it.effect('checks each answer against its gate before running any case', () =>
    Effect.gen(function* () {
      const { definition } = yield* example({
        'tests/good.yaml': `${exampleCase}gates:
  plan_approval: [reject, approve]
  merged: { payload: { merged: true } }
`,
        'tests/once.yaml': `${exampleCase}gates: { plan_approval: reject }`,
      })
      const checked = yield* checkSuite(definition)
      assert.deepStrictEqual(checked.suite?.cases[1]?.gates, {
        plan_approval: ['reject'],
      })
      assert.deepStrictEqual(checked.suite?.cases[0]?.gates, {
        plan_approval: ['reject', 'approve'],
        merged: [{ payload: { merged: true } }],
      })
      yield* Effect.promise(() =>
        writeFile(
          join(definition, 'tests/bad.yaml'),
          `${exampleCase}gates:
  plan: []
  missing: approve
  plan_approval: [reject, yes, { payload: true }]
  merged: [approve, {}, { payload: null, extra: true }, { payload: 9007199254740992 }]
`,
        ),
      )
      const { suite, problems } = yield* checkSuite(definition)
      assert.isUndefined(suite)
      assert.sameMembers(
        problems.filter((p) => p.level === 'error').map((p) => p.path),
        [
          '/gates/plan',
          '/gates/missing',
          '/gates/plan_approval/1',
          '/gates/plan_approval/2',
          '/gates/merged/0',
          '/gates/merged/1/payload',
          '/gates/merged/2/extra',
          '/gates/merged/3/payload',
        ],
      )
    }),
  )

  it.effect(
    'skips a refused result schema but checks other results and the entry form',
    () =>
      Effect.gen(function* () {
        const project = (yield* Effect.promise(() => fixture('issue-to-pr')))[
          'project.yaml'
        ]
        assert.isDefined(project)
        const { definition } = yield* example({
          'project.yaml': project.replace(
            'plan: { type: string }',
            'plan: { type: string, pattern: "^Draft$" }',
          ),
          'tests/draft.yaml': `task: { title: Draft }
stages:
  plan: [{ plan: Write }, { plan: Draft, count: 9007199254740992 }]
  implement: [{ pr_url: false }]
expect: { path: [], state: finished }`,
        })
        const { problems, suite } = yield* checkSuite(definition)
        assert.isUndefined(suite)
        assert.isTrue(
          problems.some(
            (p) =>
              p.code === 'schema_limit' && p.path.endsWith('/plan/pattern'),
          ),
        )
        assert.deepStrictEqual(
          problems.filter((p) => p.code === 'case_result').map((p) => p.path),
          ['/stages/plan/1/count', '/stages/implement/0/pr_url'],
        )
      }),
  )

  it.effect('leaves an unread start dependency to the definition check', () =>
    Effect.gen(function* () {
      const project = (yield* Effect.promise(() => fixture('issue-to-pr')))[
        'project.yaml'
      ]
      assert.isDefined(project)
      const { definition } = yield* example({
        'project.yaml': project.replace(
          'planning:\n',
          'planning:\n      needs: 1\n',
        ),
        'tests/start.yaml': exampleCase.replace(
          'title: Draft',
          'title: Draft, start: planning',
        ),
        'tests/blocked.yaml': exampleCase.replace(
          'title: Draft',
          'title: Draft, start: build',
        ),
      })
      const { problems, suite } = yield* checkSuite(definition)
      assert.isUndefined(suite)
      assert.isTrue(
        problems.some(
          (p) =>
            p.path === '/process/stages/planning/needs' && p.level === 'error',
        ),
      )
      assert.deepStrictEqual(
        problems.filter((p) => p.code === 'case_start').map((p) => p.file),
        ['tests/blocked.yaml'],
      )
    }),
  )

  it.effect(
    'locates case names and results the run would refuse before schema checks',
    () =>
      Effect.gen(function* () {
        const { definition } = yield* example({
          'tests/Bad.yaml': `task: { title: Draft }
stages:
  plan:
    - plan: Write
      count: 9007199254740992
    - plan: ${'x'.repeat(256 * 1024)}
expect: { path: [], state: finished }`,
        })
        const { problems } = yield* checkSuite(definition)
        assert.deepStrictEqual(
          problems
            .filter((p) => p.level === 'error')
            .map((p) => [p.code, p.path, p.line, p.column]),
          [
            ['name_form', '/', 1, 1],
            ['case_result', '/stages/plan/0/count', 5, 7],
            ['case_result', '/stages/plan/1', 6, 7],
          ],
        )
      }),
  )

  it.effect(
    'counts bytes rather than characters and names the oversized case',
    () =>
      Effect.gen(function* () {
        const { definition } = yield* example({
          'tests/large.yaml': `#${'é'.repeat(definitionLimits.fileBytes / 2)}`,
        })
        const { problems, suite } = yield* checkSuite(definition)
        assert.isUndefined(suite)
        const limit = problems.find((p) => p.code === 'limit')
        assert.strictEqual(limit?.file, 'tests/large.yaml')
        assert.include(limit?.message ?? '', 'case')
      }),
  )

  it.effect(
    'uses the harness qualifications of this suite for required delegation',
    () =>
      Effect.gen(function* () {
        const { definition } = yield* example({
          'agents/planner.md':
            '---\ncapabilities: { delegation: required }\nharness: { type: fake }\nenvironment: docker-node\n---\nPlan.',
          'tests/draft.yaml': exampleCase,
        })
        const refused = yield* checkSuite(definition, { subAgents: ['other'] })
        assert.isUndefined(refused.suite)
        assert.include(
          refused.problems.map((p) => p.code),
          'delegation_unavailable',
        )
        const accepted = yield* checkSuite(definition, { subAgents: ['fake'] })
        assert.isDefined(accepted.suite)
      }),
  )

  it.effect(
    'reports a repeated YAML fault once and continues to the next case',
    () =>
      Effect.gen(function* () {
        const { definition } = yield* example({
          'tests/many.yaml':
            exampleCase +
            'extra:\n'.repeat(Math.floor(definitionLimits.fileBytes / 8)),
          'tests/next.yaml': 'task: [',
        })
        const { problems } = yield* checkSuite(definition)
        assert.deepStrictEqual(
          problems
            .filter((p) => p.level === 'error')
            .map((p) => [p.file, p.code]),
          [
            ['tests/many.yaml', 'yaml_duplicate_key'],
            ['tests/next.yaml', 'yaml_syntax'],
          ],
        )
      }),
    { timeout: 15000 },
  )

  it.effect(
    'still checks case structure when a definition link escapes the root',
    () =>
      Effect.gen(function* () {
        const { folder, definition } = yield* example({
          'tests/bad.yaml': 'task: {}\nexpect: { path: [], state: finished }',
          'tests/raw.yaml': `${exampleCase}#\0`,
        })
        yield* Effect.promise(() =>
          symlink(folder, join(definition, 'agents/other.md')),
        )
        const checked = yield* checkSuite(definition)
        assert.isUndefined(checked.suite)
        assert.sameMembers(
          checked.problems.map((p) => p.code),
          ['link_outside', 'missing_key', 'unrecordable_text'],
        )
      }),
  )

  it.effect(
    'names the missing or empty folder and refuses a link in its place',
    () =>
      Effect.gen(function* () {
        const { definition } = yield* example()
        const folder = join(definition, 'tests')
        const refused = Effect.fnUntraced(function* (expected: string) {
          const checked = yield* checkSuite(definition)
          assert.isUndefined(checked.suite)
          assert.include(
            checked.problems.find((p) => p.code === expected)?.message ?? '',
            folder,
          )
        })
        yield* refused('empty_suite')
        yield* Effect.promise(() => mkdir(folder))
        yield* refused('empty_suite')
        yield* Effect.promise(() => rm(folder, { recursive: true }))
        yield* Effect.promise(() => symlink(join(definition, 'agents'), folder))
        yield* refused('case_folder')
      }),
  )

  it.effect(
    'rejects nested entries, links and other extensions without reading them',
    () =>
      Effect.gen(function* () {
        const { definition } = yield* example({
          'tests/nested/x.yaml': '[',
          'tests/a.yml': '[',
          'tests/ok.yaml': exampleCase,
        })
        yield* Effect.promise(() =>
          symlink('ok.yaml', join(definition, 'tests/link.yaml')),
        )
        const checked = yield* checkSuite(definition)
        assert.deepStrictEqual(
          checked.problems
            .filter((p) => p.level === 'error')
            .map((p) => [p.code, p.file]),
          [
            ['case_file', 'tests/a.yml'],
            ['case_file', 'tests/link.yaml'],
            ['case_file', 'tests/nested'],
          ],
        )
      }),
  )

  it.effect(
    'counts case bytes independently and stops before parsing a file over the limit',
    () =>
      Effect.gen(function* () {
        const full = `${exampleCase}#`.padEnd(definitionLimits.fileBytes, 'x')
        const files = Object.fromEntries(
          Array.from(
            {
              length: definitionLimits.totalBytes / definitionLimits.fileBytes,
            },
            (_, i) => [`tests/c${i}.yaml`, full],
          ),
        )
        const { definition } = yield* example(files)
        assert.isDefined((yield* checkSuite(definition)).suite)
        yield* Effect.promise(() =>
          writeFile(join(definition, 'tests/z.yaml'), '['),
        )
        const checked = yield* checkSuite(definition)
        assert.deepStrictEqual(
          checked.problems
            .filter((p) => p.level === 'error')
            .map((p) => [p.code, p.file]),
          [['limit', 'tests/z.yaml']],
        )
      }),
  )

  it.effect(
    'keeps arbitrary result data and returns named cases in order despite warnings',
    () =>
      Effect.gen(function* () {
        const { definition } = yield* example({
          'tests/a-b.yaml': exampleCase,
          'tests/a.yaml': exampleCase.replace(
            'stages:',
            'stages:\n  check: [{ exit_code: 0 }]',
          ),
        })
        const { suite, problems } = yield* checkSuite(definition)
        assert.isTrue(problems.some((p) => p.level === 'warning'))
        assert.deepStrictEqual(
          suite?.cases.map((c) => c.name),
          ['a', 'a-b'],
        )
        assert.deepStrictEqual(suite?.cases[0]?.task, {
          title: 'Draft',
          body: '',
          labels: [],
        })
        assert.deepStrictEqual(suite?.cases[0]?.stages.plan, [
          { plan: 'Write', extra: { free: true } },
        ])
        assert.deepStrictEqual(suite?.cases[0]?.stages.check, [
          { exit_code: 0 },
        ])
      }),
  )

  it.effect(
    'checks independent faults across malformed files, stage kinds and stops',
    () =>
      Effect.gen(function* () {
        const { definition } = yield* example({
          'tests/Bad.yaml': 'task: [',
          'tests/stop.yaml': `task: { title: Draft, files: { brief: 42, notes: text, notes/a: more } }
stages: { planning: [], plan_approval: [], a/b: [], check: [{ exit_code: 0, ok: true }] }
expect: { path: [plan, plan, end, missing], state: waiting, stage: plan, reason: stopped, extra: true }
outputs: {}
`,
          'tests/decision.yaml':
            'task: { title: Draft }\nexpect: { path: [], state: needs_decision }',
          'tests/finished.yaml':
            'task: { title: Draft }\nexpect: { path: [], state: finished, stage: plan }',
        })
        const { problems } = yield* checkSuite(definition)
        assert.sameMembers(
          problems
            .filter((p) => p.level === 'error')
            .map((p) => `${p.code}:${p.path}`),
          [
            'name_form:/',
            'yaml_syntax:/',
            'schema:/task/files/brief',
            'file_path:/task/files/notes~1a',
            'case_kind:/stages/planning',
            'case_kind:/stages/plan_approval',
            'unknown_key:/stages/check/0/ok',
            'unknown_stage:/stages/a~1b',
            'unknown_stage:/expect/path/2',
            'unknown_stage:/expect/path/3',
            'case_kind:/expect/stage',
            'case_expect:/expect/reason',
            'unknown_key:/expect/extra',
            'case_expect:/expect/stage',
            'case_expect:/expect/reason',
            'case_expect:/expect/stage',
          ],
        )
      }),
  )

  it.effect('checks the initial path quota before running any case', () =>
    Effect.gen(function* () {
      const inputs = (count: number) =>
        exampleCase.replace(
          'title: Draft',
          `title: Draft, files: { ${Array.from({ length: count }, (_, i) => `f${i}: ''`).join(', ')} }`,
        )
      const { definition } = yield* example({
        'tests/full.yaml': inputs(200),
        'tests/over.yaml': inputs(201),
      })
      const checked = yield* checkSuite(definition)
      assert.isUndefined(checked.suite)
      assert.deepStrictEqual(
        checked.problems
          .filter((p) => p.level === 'error')
          .map((p) => [p.file, p.code, p.path]),
        [['tests/over.yaml', 'limit', '/task/files']],
      )
    }),
  )

  it.effect('refuses malformed UTF-8 rather than changing initial bytes', () =>
    Effect.gen(function* () {
      const { definition } = yield* example({ 'tests/a.yaml': exampleCase })
      const bytes = Buffer.from(
        exampleCase.replace(
          'title: Draft',
          'title: Draft, files: { brief: X }',
        ),
      )
      bytes[bytes.indexOf('X')] = 0xff
      yield* Effect.promise(() =>
        writeFile(join(definition, 'tests/a.yaml'), bytes),
      )
      const checked = yield* checkSuite(definition)
      assert.isUndefined(checked.suite)
      assert.isTrue(
        checked.problems.some(
          (p) => p.code === 'case_file' && p.message.includes('UTF-8'),
        ),
      )
    }),
  )

  it.effect('checks a stage name even when its script is not a list', () =>
    Effect.gen(function* () {
      const { definition } = yield* example({
        'tests/typo.yaml': `task: { title: Draft }
stages: { paln: { plan: Write } }
expect: { path: [], state: finished }`,
      })
      const { problems } = yield* checkSuite(definition)
      const faults = problems.filter((p) => p.path === '/stages/paln')
      assert.lengthOf(faults, 2)
      assert.include(
        faults.map((p) => p.code),
        'unknown_stage',
      )
    }),
  )

  it.effect('withholds even the first case for faults in the last', () =>
    Effect.gen(function* () {
      const project = (yield* Effect.promise(() => fixture('issue-to-pr')))[
        'project.yaml'
      ]
      assert.isDefined(project)
      const { definition } = yield* example({
        'project.yaml': project.replace(
          'agent: builder',
          'agent: builder\n            when: "false"',
        ),
        'tests/first.yaml': exampleCase,
        'tests/last.yaml': `task: { title: Draft, start: plan }
stages:
  plan: [{ plan: 12 }]
  implement: [timeuot]
expect: { path: [], state: finished }
`,
      })
      const checked = yield* checkSuite(definition)
      assert.isUndefined(checked.suite)
      const errors = checked.problems.filter((p) => p.level === 'error')
      assert.sameDeepMembers(
        errors.map(({ file, path, line, column }) => [
          file,
          path,
          line,
          column,
        ]),
        [
          ['tests/last.yaml', '/task/start', 1, 23],
          ['tests/last.yaml', '/stages/plan/0/plan', 3, 12],
          ['tests/last.yaml', '/stages/implement/0', 4, 15],
        ],
      )
    }),
  )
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
  it.effect(
    'count the whole relative path in UTF-8 before reading a file',
    () =>
      Effect.gen(function* () {
        const path = `skills/docs/${`${'é'.repeat(100)}/`.repeat(5)}file.txt`
        const { definition } = yield* example({ [path]: 'x' })
        const error = yield* Effect.flip(readDefinitionDir(definition))
        assert.instanceOf(error, DefinitionReadError)
        assert.deepInclude(error.problems[0], { code: 'limit', file: path })
      }),
  )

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
