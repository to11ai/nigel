import { describe, expect, test } from 'vitest'
import { parseDefinition } from '../../src/definition/parse.ts'
import { fixture } from '../helpers/fixtures.ts'

// A definition is read to its end past its faults: a fault costs the
// smallest part around it, and the parser gives later checks what it read
// and the places that it did not read.

// The example with one text of one file replaced by another, or with files
// added.
async function changed(
  file: string,
  from: string,
  to: string,
  more: Record<string, string> = {},
) {
  const files = await fixture('issue-to-pr')
  const text = files[file]
  if (text === undefined || !text.includes(from)) {
    throw new Error(`${file} of the fixture has no ${from}`)
  }
  return { ...files, [file]: text.replace(from, to), ...more }
}

// Each problem as its level, code, file and path, in order.
function found(
  problems: ReadonlyArray<{
    readonly level: string
    readonly code: string
    readonly file?: string
    readonly path: string
  }>,
) {
  return problems
    .map(({ level, code, file, path }) => `${level} ${code} ${file} ${path}`)
    .sort()
}

const stages = '/process/stages'
const plan = `${stages}/planning/loop/stages/plan`
const approval = `${stages}/planning/loop/stages/plan_approval`
const implement = `${stages}/build/loop/stages/implement`
const check = `${stages}/build/loop/stages/check`

describe('a key that its place does not have', () => {
  test('costs that key only, and the other keys of the file are read', async () => {
    const { definition, problems, read } = parseDefinition(
      await changed(
        'project.yaml',
        'name: issue-to-pr\n',
        'name: issue-to-pr\ncolour: blue\n',
      ),
    )
    expect(found(problems)).toEqual(['error unknown_key project.yaml /colour'])
    expect(definition).toBeUndefined()
    expect(read.project?.name).toBe('issue-to-pr')
    expect(read.project?.process?.stages?.planning?.kind).toBe('loop')
    expect(read.notRead('project.yaml', '/colour')).toBe(true)
    expect(read.notRead('project.yaml', '/name')).toBe(false)
    expect(read.notRead('project.yaml', plan)).toBe(false)
  })

  test('of a later milestone, or of another kind of stage, costs that key only, and a missing list, map or number gets its default', async () => {
    const { problems, read } = parseDefinition(
      await changed(
        'project.yaml',
        '    build:\n      needs: planning\n',
        '    build:\n      needs: planning\n      fresh: true\n      timeout: 1h\n',
      ),
    )
    expect(found(problems)).toEqual([
      `error later_milestone project.yaml ${stages}/build/fresh`,
      `error unknown_key project.yaml ${stages}/build/timeout`,
    ])
    const build = read.project?.process?.stages?.build
    expect(build).toMatchObject({ kind: 'loop', needs: ['planning'] })
    expect(build?.kind === 'loop' && build.loop?.max).toBe(3)
    const inner = build?.kind === 'loop' ? build.loop?.stages : undefined
    expect(inner?.implement).toMatchObject({
      kind: 'agent',
      agent: 'builder',
      skills: [],
      with: {},
      env: {},
    })
    expect(read.notRead('project.yaml', `${stages}/build/fresh`)).toBe(true)
    expect(read.notRead('project.yaml', `${stages}/build/timeout`)).toBe(true)
    expect(read.notRead('project.yaml', `${stages}/build/needs`)).toBe(false)
  })
})

describe('a value that does not fit its key, and a required key that is missing', () => {
  test('cost that key only: an agent stage without prompt keeps its agent, needs, when and passes', async () => {
    const { definition, problems, read } = parseDefinition(
      await changed(
        'project.yaml',
        '            prompt: Implement the approved plan on the current branch. Push it and open a pull request. Do not merge.\n',
        '            needs: [check]\n            when: task.visits.implement < 3\n            passes: has(result.pr_url)\n',
        {},
      ).then((files) => ({
        ...files,
        'project.yaml': (files['project.yaml'] ?? '').replace(
          '  start: planning\n',
          '  start: 3\n',
        ),
      })),
    )
    expect(found(problems)).toEqual([
      `error missing_key project.yaml ${implement}/prompt`,
      'error schema project.yaml /process/start',
    ])
    expect(definition).toBeUndefined()
    const build = read.project?.process?.stages?.build
    const stage = build?.kind === 'loop' ? build.loop?.stages?.implement : {}
    expect(stage).toMatchObject({
      kind: 'agent',
      agent: 'builder',
      needs: ['check'],
      when: 'task.visits.implement < 3',
      passes: 'has(result.pr_url)',
    })
    expect(read.project?.process?.start).toBeUndefined()
    expect(read.notRead('project.yaml', '/process/start')).toBe(true)
    expect(read.notRead('project.yaml', `${implement}/prompt`)).toBe(true)
    expect(read.notRead('project.yaml', `${implement}/agent`)).toBe(false)
  })

  test('cost the value of that key only, also in a map inside a stage', async () => {
    const { problems, read } = parseDefinition(
      await changed(
        'project.yaml',
        'approval: { who: approver, timeout: 72h }',
        'approval: { who: approver, timeout: soon, colour: blue }',
      ),
    )
    expect(found(problems)).toEqual([
      `error schema project.yaml ${approval}/approval/timeout`,
      `error unknown_key project.yaml ${approval}/approval/colour`,
    ])
    const planning = read.project?.process?.stages?.planning
    const gate =
      planning?.kind === 'loop' ? planning.loop?.stages?.plan_approval : {}
    expect(gate).toMatchObject({
      kind: 'approval',
      needs: ['plan'],
      approval: { who: 'approver' },
    })
    expect(read.notRead('project.yaml', `${approval}/approval/timeout`)).toBe(
      true,
    )
    expect(read.notRead('project.yaml', `${approval}/approval/who`)).toBe(false)
  })
})

describe('a map inside a signal gate', () => {
  test('is read past its faults', async () => {
    const { problems, read } = parseDefinition(
      await changed(
        'project.yaml',
        '        timeout: 14d\n',
        '        timeout: soon\n        object: issue\n',
      ),
    )
    expect(found(problems)).toEqual([
      `error later_milestone project.yaml ${stages}/merged/signal/object`,
      `error schema project.yaml ${stages}/merged/signal/timeout`,
    ])
    expect(read.project?.process?.stages?.merged).toEqual({
      kind: 'signal',
      needs: ['build'],
      signal: { on: { connector: 'github', event: 'pull_request.closed' } },
      passes: 'result.payload.merged',
    })
  })
})

describe('a tag, an alias and a key that comes twice', () => {
  test('cost the value of that key only, and the other stages of the file are read', async () => {
    const { definition, problems, read } = parseDefinition(
      await changed(
        'project.yaml',
        '            agent: planner\n',
        '            agent: planner\n            when: !result.ok\n',
      ).then((files) => ({
        ...files,
        'project.yaml': (files['project.yaml'] ?? '').replace(
          '            run: npm test\n',
          '            run: npm test\n            run: npm test\n            colour: blue\n',
        ),
      })),
    )
    expect(found(problems)).toEqual([
      `error unknown_key project.yaml ${check}/colour`,
      `error yaml_duplicate_key project.yaml ${check}/run`,
      `error yaml_tag project.yaml ${plan}/when`,
    ])
    expect(definition).toBeUndefined()
    const planning = read.project?.process?.stages?.planning
    const inPlanning = planning?.kind === 'loop' ? planning.loop?.stages : {}
    expect(inPlanning?.plan).toMatchObject({ kind: 'agent', agent: 'planner' })
    expect(inPlanning?.plan).not.toHaveProperty('when')
    const build = read.project?.process?.stages?.build
    const inBuild = build?.kind === 'loop' ? build.loop?.stages : {}
    expect(inBuild?.check).toMatchObject({
      kind: 'run',
      needs: ['implement'],
      environment: 'docker-node',
    })
    expect(inBuild?.check).not.toHaveProperty('run')
    expect(read.project?.process?.stages?.merged?.kind).toBe('signal')
    expect(read.notRead('project.yaml', `${plan}/when`)).toBe(true)
    expect(read.notRead('project.yaml', `${check}/run`)).toBe(true)
    expect(read.notRead('project.yaml', `${check}/environment`)).toBe(false)
  })

  test('an alias costs the value of its key, and its stage is read', async () => {
    const { problems, read } = parseDefinition(
      await changed(
        'project.yaml',
        '            result:\n              type: object\n              required: [plan]\n',
        '            result: &plan\n              type: object\n              required: [plan]\n',
      ).then((files) => ({
        ...files,
        'project.yaml': (files['project.yaml'] ?? '').replace(
          '            artifacts:\n',
          '            result: *plan\n            artifacts:\n',
        ),
      })),
    )
    expect(found(problems)).toEqual([
      `error yaml_alias project.yaml ${implement}/result`,
      `error yaml_duplicate_key project.yaml ${implement}/result`,
    ])
    const build = read.project?.process?.stages?.build
    const stage = build?.kind === 'loop' ? build.loop?.stages?.implement : {}
    expect(stage).toMatchObject({ kind: 'agent', agent: 'builder' })
    expect(stage).not.toHaveProperty('result')
    expect(read.notRead('project.yaml', `${implement}/result`)).toBe(true)
  })
})

describe('a stage with two keys that name a kind, or with none', () => {
  test('stays a stage: its name exists, and its description, needs and when are read', async () => {
    const { problems, read } = parseDefinition(
      await changed(
        'project.yaml',
        '            needs: implement\n            run: npm test\n',
        '            needs: implement\n            description: Tests.\n            when: task.visits.check < 3\n            agent: builder\n            run: npm test\n',
      ).then((files) => ({
        ...files,
        'project.yaml': (files['project.yaml'] ?? '').replace(
          '      needs: build\n      signal:',
          '      needs: build\n      signa:',
        ),
      })),
    )
    expect(found(problems)).toEqual([
      `error schema project.yaml ${check}`,
      `error schema project.yaml ${stages}/merged`,
    ])
    const build = read.project?.process?.stages?.build
    const stage = build?.kind === 'loop' ? build.loop?.stages?.check : undefined
    expect(stage).toEqual({
      needs: ['implement'],
      description: 'Tests.',
      when: 'task.visits.check < 3',
    })
    // `passes` is a key that a loop does not have.
    expect(read.project?.process?.stages?.merged).toEqual({ needs: ['build'] })
    expect(read.notRead('project.yaml', `${stages}/merged/passes`)).toBe(true)
    for (const key of ['kind', 'agent', 'run', 'environment']) {
      expect(read.notRead('project.yaml', `${check}/${key}`)).toBe(true)
    }
    expect(read.notRead('project.yaml', `${check}/needs`)).toBe(false)
    expect(read.notRead('project.yaml', `${stages}/merged/signa`)).toBe(true)
  })

  test('an artifact without url or document is read as an artifact without a kind', async () => {
    const { problems, read } = parseDefinition(
      await changed(
        'project.yaml',
        '              - url: result.pr_url\n',
        '              - link: result.pr_url\n                title: The change\n              - url: result.pr_url\n                colour: blue\n',
      ),
    )
    expect(found(problems)).toEqual([
      `error schema project.yaml ${implement}/artifacts/0`,
      `error unknown_key project.yaml ${implement}/artifacts/1/colour`,
    ])
    const build = read.project?.process?.stages?.build
    const stage = build?.kind === 'loop' ? build.loop?.stages?.implement : {}
    expect(stage?.kind === 'agent' && stage.artifacts).toEqual([
      { title: 'The change' },
      { kind: 'url', url: 'result.pr_url' },
    ])
    expect(read.notRead('project.yaml', `${implement}/artifacts/0/kind`)).toBe(
      true,
    )
  })
})

describe('a stage inside a loop in a loop', () => {
  test('is read past its faults, as at the top', async () => {
    const project = `schema: v0
name: acme
process:
  start: outer
  stages:
    outer:
      loop:
        max: 0
        stages:
          inner:
            loop:
              stages:
                write:
                  agent: writer
                  needs: 3
                  colour: blue
                review:
                  agent: reviewer
                  needs: write
`
    const { problems, read } = parseDefinition({ 'project.yaml': project })
    const inner = `${stages}/outer/loop/stages/inner/loop/stages`
    expect(found(problems)).toEqual([
      `error missing_key project.yaml ${inner}/review/prompt`,
      `error missing_key project.yaml ${inner}/write/prompt`,
      `error schema project.yaml ${stages}/outer/loop/max`,
      `error schema project.yaml ${inner}/write/needs`,
      `error unknown_key project.yaml ${inner}/write/colour`,
    ])
    const outer = read.project?.process?.stages?.outer
    const loop = outer?.kind === 'loop' ? outer.loop : undefined
    expect(loop?.max).toBeUndefined()
    const middle = loop?.stages?.inner
    const deepest = middle?.kind === 'loop' ? middle.loop?.stages : undefined
    expect(deepest).toEqual({
      write: {
        kind: 'agent',
        agent: 'writer',
        result: { type: 'object', additionalProperties: false },
        skills: [],
        with: {},
        env: {},
        artifacts: [],
      },
      review: {
        kind: 'agent',
        agent: 'reviewer',
        needs: ['write'],
        result: { type: 'object', additionalProperties: false },
        skills: [],
        with: {},
        env: {},
        artifacts: [],
      },
    })
    expect(read.notRead('project.yaml', `${inner}/write/needs`)).toBe(true)
    expect(read.notRead('project.yaml', `${inner}/review/needs`)).toBe(false)
  })
})

describe('the other files', () => {
  test('are read past their faults: an agent file, an environment file and a signal file', async () => {
    const files = await fixture('issue-to-pr')
    const { problems, read } = parseDefinition({
      ...files,
      'agents/planner.md': (files['agents/planner.md'] ?? '')
        .replace('environment: docker-node\n', 'environment: 3\ncolour: blue\n')
        .replace('decision: deny', 'decision: maybe'),
      'environments/docker-node.yaml': (
        files['environments/docker-node.yaml'] ?? ''
      ).replace('image: node:24\n', 'image: [node]\nnetwork: open\n'),
      'signals/labeled-issue.yaml': (
        files['signals/labeled-issue.yaml'] ?? ''
      ).replace('filter: { repo: [acme/api], label: [agent] }', 'filter: 3'),
    })
    expect(found(problems)).toEqual([
      'error later_milestone environments/docker-node.yaml /network',
      'error schema agents/planner.md /environment',
      'error schema agents/planner.md /permissions/0/decision',
      'error schema environments/docker-node.yaml /image',
      'error schema signals/labeled-issue.yaml /filter',
      'error unknown_key agents/planner.md /colour',
    ])
    expect(read.agents.planner).toMatchObject({
      harness: { type: 'claude-code', auth: 'ANTHROPIC_API_KEY' },
      budget: { tokens: 2_000_000 },
      permissions: [{ kind: 'execute', match: 'git push --force*' }],
      skills: [],
      instructions: 'You plan changes for the acme/api repository.\n',
    })
    expect(read.agents.planner).not.toHaveProperty('environment')
    expect(read.environments['docker-node']).toMatchObject({
      sandbox: 'docker',
      secrets: ['GITHUB_TOKEN'],
      env: {},
    })
    expect(read.signals['labeled-issue']).toEqual({
      connector: 'github',
      event: 'issue.labeled',
      start: 'planning',
    })
    expect(read.notRead('agents/planner.md', '/environment')).toBe(true)
    expect(read.notRead('agents/planner.md', '/permissions/0/decision')).toBe(
      true,
    )
    expect(read.notRead('agents/planner.md', '/permissions/0/kind')).toBe(false)
    expect(read.notRead('signals/labeled-issue.yaml', '/filter')).toBe(true)
    expect(read.notRead('agents/builder.md', '/environment')).toBe(false)
  })
})

describe('a file that cannot be read', () => {
  const unchecked = (file: string, message: string) => ({
    level: 'unchecked',
    code: 'file_unchecked',
    file,
    path: '/',
    line: 1,
    column: 1,
    message,
  })

  test('that is no YAML is not read, and the faults of the other files are reported', async () => {
    const files = await fixture('issue-to-pr')
    const { definition, problems, read } = parseDefinition({
      ...files,
      'project.yaml': 'schema: v0\nname: "acme\n',
      'environments/docker-node.yaml': `${files['environments/docker-node.yaml']}colour: blue\n`,
    })
    expect(problems).toContainEqual(
      unchecked(
        'project.yaml',
        'the process was not checked, nor anything else in project.yaml, because of the error yaml_syntax; run again when it is gone',
      ),
    )
    expect(found(problems)).toEqual([
      'error unknown_key environments/docker-node.yaml /colour',
      'error yaml_syntax project.yaml /',
      'unchecked file_unchecked project.yaml /',
    ])
    expect(definition).toBeUndefined()
    expect(read.project).toEqual({})
    expect(read.notRead('project.yaml', '/process/stages')).toBe(true)
  })

  test.each([
    ['empty', '', 'empty_file'],
    ['without front matter', 'You plan.\n', 'front_matter'],
  ])(
    'an agent file that is %s is not read, and the agent is there',
    async (_, text, error) => {
      const files = await fixture('issue-to-pr')
      const { problems, read } = parseDefinition({
        ...files,
        'agents/planner.md': text === '' ? '---\n---\nYou plan.\n' : text,
      })
      expect(problems).toEqual([
        expect.objectContaining({ code: error, file: 'agents/planner.md' }),
        unchecked(
          'agents/planner.md',
          `nothing in this file was checked, because of the error ${error}; run again when it is gone`,
        ),
      ])
      expect(Object.keys(read.agents).sort()).toEqual(['builder', 'planner'])
      expect(read.notRead('agents/planner.md', '/')).toBe(true)
      expect(read.notRead('agents/planner.md', '/environment')).toBe(true)
      expect(read.notRead('agents/builder.md', '/')).toBe(false)
    },
  )
})

describe('what was read', () => {
  test('of a valid definition is the definition, and nothing is left unread', async () => {
    const files = await fixture('issue-to-pr')
    const { definition, problems, read } = parseDefinition(files)
    expect(problems).toEqual([])
    expect(read.project).toEqual(definition?.project)
    expect(read.agents).toEqual(definition?.agents)
    expect(read.notRead('project.yaml', '/')).toBe(false)
    expect(read.notRead('project.yaml', plan)).toBe(false)
  })

  test('says nothing is unread about a file that is not there', async () => {
    const { read } = parseDefinition(await fixture('issue-to-pr'))
    expect(read.notRead('agents/reviewer.md', '/')).toBe(false)
  })

  test('gives the position of a path, as a problem has it', async () => {
    const { read } = parseDefinition(await fixture('issue-to-pr'))
    expect(read.positionOf('project.yaml', `${plan}/prompt`)).toEqual({
      line: 17,
      column: 13,
    })
    expect(read.positionOf('agents/planner.md', '/environment')).toEqual({
      line: 3,
      column: 1,
    })
  })
})
