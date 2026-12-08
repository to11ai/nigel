import { describe, expect, test } from 'vitest'
import { parseDefinition } from '../../src/definition/parse.ts'
import type { Problem } from '../../src/definition/problem.ts'
import { validateDefinition } from '../../src/definition/validate.ts'
import { fixture } from '../helpers/fixtures.ts'

// The fixture with the text of each named file changed.
async function example(
  changes: Record<string, (text: string) => string> = {},
  added: Record<string, string> = {},
) {
  const files = await fixture('issue-to-pr')
  for (const [file, change] of Object.entries(changes)) {
    files[file] = change(files[file] ?? '')
  }
  return { ...files, ...added }
}

// Puts lines after the first line that holds `after`.
function insert(after: string, lines: string) {
  return (text: string) => {
    const at = text.indexOf('\n', text.indexOf(after)) + 1
    return `${text.slice(0, at)}${lines}${text.slice(at)}`
  }
}

function seen(problems: ReadonlyArray<Problem>) {
  return problems
    .map(({ level, code, file, path, message }) => ({
      level,
      code,
      file,
      path,
      message,
    }))
    .sort((a, b) =>
      `${a.file} ${a.path}`.localeCompare(`${b.file} ${b.path}`, 'en'),
    )
}

function later(file: string, path: string, message: string): Problem {
  return { level: 'error', code: 'later_milestone', file, path, message }
}

const stages = '/process/stages'
const plan = `${stages}/planning/loop/stages/plan`
const check = `${stages}/build/loop/stages/check`

describe('a key of a later milestone', () => {
  test('names its milestone in every place of the table, and is no unknown key', async () => {
    const { definition, problems } = parseDefinition(
      await example({
        'project.yaml': (text) =>
          [
            insert('name: issue-to-pr', 'packs: [review]\nlimits: {}\n'),
            (t: string) =>
              t.replace('duration: 6h }', 'duration: 6h, usd: 20 }'),
            insert(
              'agent: planner',
              '            check: x\n            session: planning\n            permissions: []\n',
            ),
            insert(
              'environment: docker-node',
              [
                'fresh: true',
                'for_each: task.labels',
                'max_parallel: 2',
                'process: review',
                'publish: {}',
                'engine_tools: []',
                'status: {}',
                'reads: []',
                'retries: {}',
                'tool: x',
                'resource: x',
              ]
                .map((line) => `            ${line}\n`)
                .join(''),
            ),
            (t: string) =>
              t.replace(
                'approval: { who: approver, timeout: 72h }',
                'approval: { who: approver, timeout: 72h, count: 2, not_creator: true }',
              ),
            insert('signal:', '        object: task.results.implement\n'),
          ].reduce((t, change) => change(t), text),
        'agents/planner.md': insert(
          'environment: docker-node',
          'placement: split\n',
        ),
        'environments/docker-node.yaml': insert(
          'image: node:24',
          'network: []\nsources: []\nrefresh: 1d\n',
        ),
        'signals/labeled-issue.yaml': insert(
          'start: planning',
          'cron: "0 9 * * 1"\ntimezone: Europe/Berlin\noverlap: skip\nstop_on: []\nallow_external: true\n',
        ),
      }),
    )
    expect(definition).toBeUndefined()
    expect(seen(problems)).toEqual(
      seen([
        later(
          'project.yaml',
          '/packs',
          '"packs" comes with 0.4 (packs). 0.1 does not accept it.',
        ),
        later(
          'project.yaml',
          '/limits',
          '"limits" comes with 0.3 (limits of a project). 0.1 does not accept it.',
        ),
        later(
          'project.yaml',
          '/budget/usd',
          '"usd" comes with 0.2 (budgets in money). 0.1 does not accept it.',
        ),
        later(
          'project.yaml',
          `${plan}/check`,
          '"check" comes with 0.2 (a check inside a stage). 0.1 does not accept it.',
        ),
        later(
          'project.yaml',
          `${plan}/session`,
          '"session" comes with 0.4 (stages that share a session). 0.1 does not accept it.',
        ),
        later(
          'project.yaml',
          `${plan}/permissions`,
          '"permissions" comes with 0.4 (permission rules of a stage). 0.1 does not accept it.',
        ),
        later(
          'project.yaml',
          `${check}/fresh`,
          '"fresh" comes with 0.4 (stages that start fresh). 0.1 does not accept it.',
        ),
        later(
          'project.yaml',
          `${check}/for_each`,
          '"for_each" comes with 0.4 (one run for each item). 0.1 does not accept it.',
        ),
        later(
          'project.yaml',
          `${check}/max_parallel`,
          '"max_parallel" comes with 0.4 (one run for each item). 0.1 does not accept it.',
        ),
        later(
          'project.yaml',
          `${check}/process`,
          '"process" comes with 0.4 (a process inside a process). 0.1 does not accept it.',
        ),
        later(
          'project.yaml',
          `${check}/publish`,
          '"publish" comes with 0.2 (publishing by the engine). 0.1 does not accept it.',
        ),
        later(
          'project.yaml',
          `${check}/engine_tools`,
          '"engine_tools" comes with 0.2 (the engine tools that create and read other tasks). 0.1 does not accept it.',
        ),
        later(
          'project.yaml',
          `${check}/status`,
          '"status" comes with 0.3 (a status that the engine reports to an outside system). 0.1 does not accept it.',
        ),
        later(
          'project.yaml',
          `${check}/reads`,
          '"reads" comes with 0.3 (stages that declare what they read). 0.1 does not accept it.',
        ),
        later(
          'project.yaml',
          `${check}/retries`,
          '"retries" comes with 0.3 (runs that are tried again for a named reason). 0.1 does not accept it.',
        ),
        later(
          'project.yaml',
          `${check}/tool`,
          '"tool" comes with 0.3 (connector stages). 0.1 does not accept it.',
        ),
        later(
          'project.yaml',
          `${check}/resource`,
          '"resource" comes with 0.3 (limits of a project). 0.1 does not accept it.',
        ),
        later(
          'project.yaml',
          '/process/stages/planning/loop/stages/plan_approval/approval/count',
          '"count" comes with 0.2 (more than one person at a gate). 0.1 does not accept it.',
        ),
        later(
          'project.yaml',
          '/process/stages/planning/loop/stages/plan_approval/approval/not_creator',
          '"not_creator" comes with 0.2 (more than one person at a gate). 0.1 does not accept it.',
        ),
        later(
          'project.yaml',
          `${stages}/merged/signal/object`,
          '"object" comes with 0.3 (gates that wait for one object). 0.1 does not accept it.',
        ),
        later(
          'agents/planner.md',
          '/placement',
          '"placement" comes with 0.2 (the split placement). 0.1 does not accept it.',
        ),
        later(
          'environments/docker-node.yaml',
          '/network',
          '"network" comes with 0.2 (the network list, sources). 0.1 does not accept it.',
        ),
        later(
          'environments/docker-node.yaml',
          '/sources',
          '"sources" comes with 0.2 (the network list, sources). 0.1 does not accept it.',
        ),
        later(
          'environments/docker-node.yaml',
          '/refresh',
          '"refresh" comes with 0.4 (snapshots of prepared environments). 0.1 does not accept it.',
        ),
        later(
          'signals/labeled-issue.yaml',
          '/cron',
          '"cron" comes with 0.3 (schedules). 0.1 does not accept it.',
        ),
        later(
          'signals/labeled-issue.yaml',
          '/timezone',
          '"timezone" comes with 0.3 (schedules). 0.1 does not accept it.',
        ),
        later(
          'signals/labeled-issue.yaml',
          '/overlap',
          '"overlap" comes with 0.3 (schedules). 0.1 does not accept it.',
        ),
        later(
          'signals/labeled-issue.yaml',
          '/stop_on',
          '"stop_on" comes with 0.3 (events that stop a task). 0.1 does not accept it.',
        ),
        later(
          'signals/labeled-issue.yaml',
          '/allow_external',
          '"allow_external" comes with 0.3 (tasks that anyone can start). 0.1 does not accept it.',
        ),
      ]),
    )
  })
})

describe('a key of a later milestone on a stage', () => {
  test.each([
    ['an agent stage', plan, 'agent: planner', 12],
    ['an action stage', check, 'environment: docker-node', 12],
    [
      'an approval gate',
      `${stages}/planning/loop/stages/plan_approval`,
      'approval: { who',
      12,
    ],
    ['a signal gate', `${stages}/merged`, 'passes: result.payload.merged', 6],
    ['a loop', `${stages}/build`, 'needs: planning', 6],
  ])('is refused on %s', async (_, path, after, spaces) => {
    const indent = ' '.repeat(spaces)
    const { problems } = parseDefinition(
      await example({
        'project.yaml': insert(after, `${indent}retries: {}\n`),
      }),
    )
    expect(seen(problems)).toEqual([
      later(
        'project.yaml',
        `${path}/retries`,
        '"retries" comes with 0.3 (runs that are tried again for a named reason). 0.1 does not accept it.',
      ),
    ])
  })

  // `tool` and `process` will name the kind of a stage, so a stage that has
  // one of them and none of the keys of 0.1 is told its milestone alone.
  test.each([
    ['tool', 'tool: slack.post\n      with: { text: task.title }', ['tool']],
    ['process', 'process: review', ['process']],
    [
      'tool and process',
      'tool: slack.post\n      process: review',
      ['process', 'tool'],
    ],
  ])(
    'is the one problem of a stage with %s and no kind of 0.1',
    async (_, lines, keys) => {
      const { definition, problems } = parseDefinition(
        await example({
          'project.yaml': insert('  stages:', `    connect:\n      ${lines}\n`),
        }),
      )
      const messages: Record<string, string> = {
        tool: '"tool" comes with 0.3 (connector stages). 0.1 does not accept it.',
        process:
          '"process" comes with 0.4 (a process inside a process). 0.1 does not accept it.',
      }
      expect(seen(problems)).toEqual(
        keys.map((key) =>
          later(
            'project.yaml',
            `${stages}/connect/${key}`,
            messages[key] ?? '',
          ),
        ),
      )
      expect(definition).toBeUndefined()
    },
  )

  // Why: the key of 0.1 says what the stage is now, and `tool` is a key of
  // a later milestone on it, as on any stage.
  test('with tool beside a kind of 0.1 is read as that kind and refuses tool alone', async () => {
    const { problems } = parseDefinition(
      await example({
        'project.yaml': insert(
          '  stages:',
          '    connect:\n      agent: planner\n      prompt: Post it.\n      tool: slack.post\n',
        ),
      }),
    )
    expect(seen(problems)).toEqual([
      later(
        'project.yaml',
        `${stages}/connect/tool`,
        '"tool" comes with 0.3 (connector stages). 0.1 does not accept it.',
      ),
    ])
  })

  test('parallel is an unknown key like any other', async () => {
    const { problems } = parseDefinition(
      await example({
        'project.yaml': insert(
          'environment: docker-node',
          '            parallel: true\n',
        ),
      }),
    )
    expect(problems).toMatchObject([
      { code: 'unknown_key', file: 'project.yaml', path: `${check}/parallel` },
    ])
  })
})

describe('a signal gate that names several events', () => {
  test('is one problem at the path of on', async () => {
    const { definition, problems } = parseDefinition(
      await example({
        'project.yaml': (text) =>
          text.replace(
            'on: { connector: github, event: pull_request.closed }',
            'on:\n          - { connector: github, event: pull_request.closed }\n          - { connector: github, event: review.submitted }',
          ),
      }),
    )
    expect(definition).toBeUndefined()
    expect(seen(problems)).toEqual([
      later(
        'project.yaml',
        `${stages}/merged/signal/on`,
        'a gate that names several events comes with 0.3. 0.1 does not accept a list under "on".',
      ),
    ])
  })

  test('is not what an on of another wrong form is', async () => {
    const { problems } = parseDefinition(
      await example({
        'project.yaml': (text) =>
          text.replace(
            'on: { connector: github, event: pull_request.closed }',
            'on: pull_request.closed',
          ),
      }),
    )
    expect(problems).toMatchObject([
      { code: 'schema', path: `${stages}/merged/signal/on` },
    ])
  })
})

describe('a start that names several stages', () => {
  const message =
    'a start that names several stages comes with 0.4. 0.1 does not accept a list under "start".'

  test('is one problem at the start of the process', async () => {
    const { definition, problems } = parseDefinition(
      await example({
        'project.yaml': (text) =>
          text.replace('start: planning', 'start: [planning, build]'),
      }),
    )
    expect(definition).toBeUndefined()
    expect(seen(problems)).toEqual([
      later('project.yaml', '/process/start', message),
    ])
  })

  test('is one problem at the start of a signal file', async () => {
    const { definition, problems } = parseDefinition(
      await example({
        'signals/labeled-issue.yaml': (text) =>
          text.replace('start: planning', 'start: [planning, build]'),
      }),
    )
    expect(definition).toBeUndefined()
    expect(seen(problems)).toEqual([
      later('signals/labeled-issue.yaml', '/start', message),
    ])
  })

  test('is the only problem that the cross-checks leave', async () => {
    const { problems } = validateDefinition(
      await example({
        'project.yaml': (text) =>
          text.replace('start: planning', 'start: [planning, build]'),
      }),
    )
    const unchanged = validateDefinition(await example()).problems
    expect(seen(problems)).toEqual(
      seen([...unchanged, later('project.yaml', '/process/start', message)]),
    )
  })

  test('is not what a start of another wrong form is', async () => {
    const { problems } = parseDefinition(
      await example({
        'project.yaml': (text) => text.replace('start: planning', 'start: 3'),
      }),
    )
    expect(problems).toMatchObject([{ code: 'schema', path: '/process/start' }])
  })
})

describe('an approval that names an agent', () => {
  const who = `${stages}/planning/loop/stages/plan_approval/approval/who`
  const withWho = (value: string) =>
    example({
      'project.yaml': (text) => text.replace('who: approver', `who: ${value}`),
    })

  test('is one problem at who that names its milestone', async () => {
    const { definition, problems } = parseDefinition(
      await withWho('{ agent: reviewer }'),
    )
    expect(definition).toBeUndefined()
    expect(seen(problems)).toEqual([
      later(
        'project.yaml',
        who,
        'an approval that an agent gives comes with 0.2. 0.1 does not accept a map with "agent" under "who".',
      ),
    ])
  })

  test('is not what another wrong who is', async () => {
    for (const value of ['reviewer', '{ group: leads }', '[approver]']) {
      const { problems } = parseDefinition(await withWho(value))
      expect(seen(problems)).toEqual([
        {
          level: 'error',
          code: 'schema',
          file: 'project.yaml',
          path: who,
          message: '"who" is "approver" or "owner"',
        },
      ])
    }
  })
})

describe('a file under processes/', () => {
  test('is one problem at / with the name of that file', async () => {
    const { definition, problems } = parseDefinition(
      await example({}, { 'processes/review.yaml': 'stages: {}\n' }),
    )
    expect(definition).toBeUndefined()
    expect(seen(problems)).toEqual([
      later(
        'processes/review.yaml',
        '/',
        'processes inside a process come with 0.4. 0.1 does not accept this file.',
      ),
    ])
  })
})
