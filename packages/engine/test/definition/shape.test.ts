import { describe, expect, test } from 'vitest'
import { validateDefinition as validateAll } from '../../src/definition/validate.ts'
import { fixture } from '../helpers/fixtures.ts'

// The codes of the warnings and notices of what 0.1 does not act on, which
// the example reports at many places. The tests of the shape leave them out.
const notActedOn =
  /^(tokens_not_enforced|ask_is_deny|signals_ignored|boards_ignored|gate_on_by_hand|no_model_credential|not_run_again|setup_secret|image_tag|secret_not_stored|command_unchecked)$/u

// The definition validated, with the problems of the shape and of the other
// cross-checks, but none of what 0.1 does not act on.
function validateDefinition(files: Record<string, string>) {
  const validated = validateAll(files)
  return {
    ...validated,
    problems: validated.problems.filter(({ code }) => !notActedOn.test(code)),
  }
}

// The shape of the process is checked: every `needs` names a stage of its
// own level, nothing forms a cycle, every stage can start, and no two
// stages could run at the same time.

// The example with texts of one file replaced, each `[from, to]` once, and
// with files added or taken away (`undefined`).
async function changed(
  file: string,
  replacements: ReadonlyArray<readonly [string, string]>,
  more: Record<string, string | undefined> = {},
) {
  const files: Record<string, string | undefined> = {
    ...(await fixture('issue-to-pr')),
  }
  for (const [from, to] of replacements) {
    const text = files[file]
    if (text === undefined || !text.includes(from)) {
      throw new Error(`${file} of the fixture has no ${from}`)
    }
    files[file] = text.replace(from, to)
  }
  Object.assign(files, more)
  return Object.fromEntries(
    Object.entries(files).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  )
}

// The example with its process replaced, and with a signal file that starts
// a task at the start of the process.
async function withProcess(process: string) {
  const files = await fixture('issue-to-pr')
  const text = files['project.yaml'] ?? ''
  const signal = 'signals/labeled-issue.yaml'
  return {
    ...files,
    'project.yaml': `${text.slice(0, text.indexOf('process:\n'))}process:\n${process}`,
    [signal]: (files[signal] ?? '').replace('start: planning\n', ''),
  }
}

// Each problem as its level, code, file and path, sorted.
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
const build = `${stages}/build/loop/stages`
const check = `${build}/check`

describe('unknown_stage', () => {
  test('a needs that names no stage is an error at the key, with the nearest name', async () => {
    const validated = validateDefinition(
      await changed('project.yaml', [
        ['needs: implement\n', 'needs: implemnt\n'],
      ]),
    )
    expect(validated.ok).toBe(false)
    expect(
      validated.problems.filter(({ code }) => code === 'unknown_stage'),
    ).toEqual([
      {
        level: 'error',
        code: 'unknown_stage',
        file: 'project.yaml',
        path: `${check}/needs`,
        line: 42,
        column: 13,
        message: '"check" needs "implemnt", and no stage has this name',
        hint: 'Did you mean "implement"?',
      },
    ])
  })

  test('leaves the order of its level unchecked, and says so once', async () => {
    const validated = validateDefinition(
      await changed('project.yaml', [
        ['needs: implement\n', 'needs: implemnt\n'],
      ]),
    )
    expect(found(validated.problems)).toEqual([
      `error unknown_stage project.yaml ${check}/needs`,
      `unchecked shape_unchecked project.yaml ${build}`,
    ])
    expect(
      validated.problems.find(({ code }) => code === 'shape_unchecked'),
    ).toEqual({
      level: 'unchecked',
      code: 'shape_unchecked',
      file: 'project.yaml',
      path: build,
      line: 30,
      column: 9,
      message:
        'the order of the stages of the loop "build" was not checked, because of the error unknown_stage in the "needs" of "check"; run again when it is gone',
    })
  })

  test('in a list is an error at its item', async () => {
    const validated = validateDefinition(
      await changed('project.yaml', [
        ['needs: build\n', 'needs: [build, biuld]\n'],
      ]),
    )
    expect(found(validated.problems)).toEqual([
      `error unknown_stage project.yaml ${stages}/merged/needs/1`,
      `unchecked shape_unchecked project.yaml ${stages}`,
    ])
    expect(validated.problems[0]).toMatchObject({
      line: 46,
      column: 22,
      hint: 'Did you mean "build"?',
    })
  })

  test('the start of the process that names no stage is an error', async () => {
    const validated = validateDefinition(
      await changed('project.yaml', [['start: planning', 'start: planing']]),
    )
    expect(validated.problems).toEqual([
      {
        level: 'error',
        code: 'unknown_stage',
        file: 'project.yaml',
        path: '/process/start',
        line: 10,
        column: 3,
        message: 'the start "planing" names no stage',
        hint: 'Did you mean "planning"?',
      },
    ])
  })

  test('the start of a signal file that names no stage is an error', async () => {
    const validated = validateDefinition(
      await changed('signals/labeled-issue.yaml', [
        ['start: planning', 'start: triage'],
      ]),
    )
    expect(found(validated.problems)).toEqual([
      'error unknown_stage signals/labeled-issue.yaml /start',
    ])
    expect(validated.problems[0]?.hint).toBeUndefined()
  })

  test('a needs that names a stage which was not read is no unknown_stage', async () => {
    const validated = validateDefinition(
      await changed('project.yaml', [
        ['    merged:\n', '    later: 5\n    merged:\n'],
        ['needs: build\n', 'needs: later\n'],
      ]),
    )
    expect(
      found(validated.problems).filter((line) => !line.startsWith('error')),
    ).toEqual([`unchecked shape_unchecked project.yaml ${stages}`])
    expect(
      validated.problems.some(({ code }) => code === 'unknown_stage'),
    ).toBe(false)
    expect(
      validated.problems.find(({ code }) => code === 'shape_unchecked')
        ?.message,
    ).toBe(
      'the order of the stages of the process was not checked, because "merged" needs "later", which was not read; run again when the error there is gone',
    )
  })
})

describe('a loop that was not read', () => {
  test('leaves a needs elsewhere that names no stage unknown_stage', async () => {
    const validated = validateDefinition(
      await changed('project.yaml', [
        ['needs: implement\n', 'needs: implemnt\n'],
        [
          '    merged:\n',
          '    side:\n      needs: build\n      loop: 3\n    merged:\n',
        ],
      ]),
    )
    expect(
      validated.problems
        .filter(({ code }) => code === 'unknown_stage')
        .map(({ path }) => path),
    ).toEqual([`${check}/needs`])
  })
})

describe('a stage of its own level that was not read', () => {
  test('is what a needs names, and no stage of another level with that name', async () => {
    const validated = validateDefinition(
      await changed('project.yaml', [
        [
          '    merged:\n      needs: build\n',
          '    plan: 5\n    merged:\n      needs: plan\n',
        ],
      ]),
    )
    expect(
      validated.problems
        .filter(({ code }) =>
          ['need_outside_loop', 'unknown_stage', 'shape_unchecked'].includes(
            code,
          ),
        )
        .map(({ code, path }) => `${code} ${path}`),
    ).toEqual([`shape_unchecked ${stages}`])
  })
})

describe('need_outside_loop', () => {
  test('a needs from outside a loop into it is an error with a hint to need the loop', async () => {
    const validated = validateDefinition(
      await changed('project.yaml', [['needs: build\n', 'needs: check\n']]),
    )
    expect(found(validated.problems)).toEqual([
      `error need_outside_loop project.yaml ${stages}/merged/needs`,
      `unchecked shape_unchecked project.yaml ${stages}`,
    ])
    expect(validated.problems[0]).toMatchObject({
      message: '"merged" needs "check", which stands inside the loop "build"',
      hint: 'A stage outside a loop needs the loop and not a stage inside it: write "build" in place of "check".',
    })
  })

  test('a needs from inside a loop out of it is an error with a hint to put it on the loop', async () => {
    const validated = validateDefinition(
      await changed('project.yaml', [
        ['needs: implement\n', 'needs: planning\n'],
      ]),
    )
    expect(found(validated.problems)).toEqual([
      `error need_outside_loop project.yaml ${check}/needs`,
      `unchecked shape_unchecked project.yaml ${build}`,
    ])
    expect(validated.problems[0]).toMatchObject({
      message:
        '"check" needs "planning", which stands outside the loop "build"',
      hint: 'A stage inside a loop names stages of the same loop. What the whole loop waits for stands in the "needs" of "build".',
    })
  })

  test('a needs of a loop that names a stage of its own level is valid', async () => {
    const validated = validateDefinition(await fixture('issue-to-pr'))
    expect(
      validated.problems.filter(({ code }) =>
        [
          'unknown_stage',
          'need_outside_loop',
          'needs_cycle',
          'stage_twice',
          'no_stages',
          'start_needs',
          'needs_other_start',
          'parallel_stages',
          'approval_needs',
          'start_by_hand',
          'shape_unchecked',
        ].includes(code),
      ),
    ).toEqual([])
  })
})

// An action stage of the example, with its needs.
function action(name: string, needs?: string, more = '') {
  return `    ${name}:\n${needs === undefined ? '' : `      needs: ${needs}\n`}      run: npm test\n      environment: docker-node\n${more}`
}

// Stages of the top of a process, written to stand in the stages of a loop
// at the top.
function inLoop(text: string) {
  return text.replace(/^/gmu, '      ').replace(/ +$/u, '')
}

describe('needs_cycle', () => {
  test('a cycle of two stages is an error that names them', async () => {
    const validated = validateDefinition(
      await withProcess(
        `  start: a\n  stages:\n${action('a')}${action('b', '[a, c]')}${action('c', 'b')}`,
      ),
    )
    expect(
      validated.problems.filter(({ level }) => level !== 'warning'),
    ).toMatchObject([
      {
        level: 'error',
        code: 'needs_cycle',
        file: 'project.yaml',
        path: `${stages}/b/needs`,
        message: 'the "needs" of "b" and "c" form a cycle',
      },
      {
        level: 'unchecked',
        code: 'shape_unchecked',
        path: stages,
        message:
          'the order of the stages of the process was not checked, because of the error needs_cycle in the "needs" of "b"; run again when it is gone',
      },
    ])
  })

  test('a cycle of three stages is an error that names them', async () => {
    const validated = validateDefinition(
      await withProcess(
        `  start: a\n  stages:\n${action('a')}${action('b', '[a, d]')}${action('c', 'b')}${action('d', 'c')}`,
      ),
    )
    expect(
      found(validated.problems).filter((line) => !line.startsWith('warning')),
    ).toEqual([
      `error needs_cycle project.yaml ${stages}/b/needs`,
      `unchecked shape_unchecked project.yaml ${stages}`,
    ])
    expect(
      validated.problems.find(({ code }) => code === 'needs_cycle')?.message,
    ).toBe('the "needs" of "b", "c" and "d" form a cycle')
  })

  test('a chain of three stages is valid', async () => {
    const validated = validateDefinition(
      await withProcess(
        `  start: a\n  stages:\n${action('a')}${action('b', 'a')}${action('c', 'b')}`,
      ),
    )
    expect(validated.ok).toBe(true)
    expect(
      validated.problems.filter(({ level }) => level !== 'warning'),
    ).toEqual([])
  })
})

describe('stage_twice', () => {
  test('a name at the top and inside a loop is an error at the second place', async () => {
    const validated = validateDefinition(
      await changed('project.yaml', [
        [
          '      passes: result.payload.merged\n',
          `      passes: result.payload.merged\n${action('check', 'merged')}`,
        ],
      ]),
    )
    expect(validated.problems).toEqual([
      {
        level: 'error',
        code: 'stage_twice',
        file: 'project.yaml',
        path: `${stages}/check`,
        line: 51,
        column: 5,
        message: `the name "check" is given to a stage at ${check} already; a name of a stage comes once in the process`,
      },
    ])
  })

  test('a name in two loops is an error at the second place', async () => {
    const validated = validateDefinition(
      await changed('project.yaml', [
        ['          check:\n', '          plan:\n'],
      ]),
    )
    expect(found(validated.problems)).toEqual([
      `error stage_twice project.yaml ${build}/plan`,
    ])
  })

  test('a name that comes once is valid', async () => {
    const validated = validateDefinition(
      await changed('project.yaml', [
        [
          '      passes: result.payload.merged\n',
          `      passes: result.payload.merged\n${action('test', 'merged')}`,
        ],
      ]),
    )
    expect(validated.ok).toBe(true)
  })

  test('a name twice in one map stays yaml_duplicate_key', async () => {
    const validated = validateDefinition(
      await changed('project.yaml', [
        [
          '      passes: result.payload.merged\n',
          `      passes: result.payload.merged\n${action('merged', 'build')}`,
        ],
      ]),
    )
    expect(
      validated.problems
        .map(({ code }) => code)
        .filter((code) => code !== 'shape_unchecked'),
    ).toEqual(['yaml_duplicate_key'])
  })
})

describe('no_stages', () => {
  test('a process without a stage is an error at stages', async () => {
    const validated = validateDefinition(
      await withProcess('  start: a\n  stages: {}\n'),
    )
    expect(validated.problems).toEqual([
      {
        level: 'error',
        code: 'no_stages',
        file: 'project.yaml',
        path: stages,
        line: 11,
        column: 3,
        message: 'the process holds no stage',
      },
    ])
  })

  test('a loop without a stage is an error at its stages', async () => {
    const validated = validateDefinition(
      await withProcess(
        `  start: a\n  stages:\n${action('a')}    b:\n      needs: a\n      loop: { stages: {} }\n`,
      ),
    )
    expect(validated.problems).toMatchObject([
      {
        level: 'error',
        code: 'no_stages',
        path: `${stages}/b/loop/stages`,
        message: 'the loop "b" holds no stage',
      },
    ])
  })

  test('a loop with one stage is valid', async () => {
    const validated = validateDefinition(
      await withProcess(
        `  start: a\n  stages:\n${action('a')}    b:\n      needs: a\n      loop:\n        stages:\n${inLoop(action('c'))}`,
      ),
    )
    expect(
      validated.problems.filter(({ level }) => level !== 'warning'),
    ).toEqual([])
  })
})

// An approval of the example, with its needs and the rest of its map.
function approval(name: string, needs?: string, more = '') {
  return `    ${name}:\n${needs === undefined ? '' : `      needs: ${needs}\n`}      approval: { who: approver${more} }\n`
}

const other = {
  'signals/other.yaml': 'connector: github\nevent: issue.opened\nstart: c\n',
}

describe('start_needs', () => {
  test('a start that names a stage inside a loop is an error', async () => {
    const validated = validateDefinition(
      await changed('project.yaml', [['start: planning', 'start: plan']]),
    )
    expect(validated.problems).toEqual([
      {
        level: 'error',
        code: 'start_needs',
        file: 'project.yaml',
        path: '/process/start',
        line: 10,
        column: 3,
        message:
          'the start "plan" names a stage inside the loop "planning"; a start names a stage of the top of the process that needs nothing',
        hint: 'Name the loop "planning", which holds it.',
      },
    ])
  })

  test('a start that names a stage which needs something is an error', async () => {
    const validated = validateDefinition(
      await changed('project.yaml', [['start: planning', 'start: build']]),
    )
    expect(validated.problems).toMatchObject([
      {
        level: 'error',
        code: 'start_needs',
        path: '/process/start',
        message:
          'the start "build" names a stage that needs "planning"; a start names a stage of the top of the process that needs nothing',
      },
    ])
  })

  test('the start of a signal file inside a loop is an error', async () => {
    const validated = validateDefinition(
      await changed('signals/labeled-issue.yaml', [
        ['start: planning', 'start: implement'],
      ]),
    )
    expect(found(validated.problems)).toEqual([
      'error start_needs signals/labeled-issue.yaml /start',
    ])
  })
})

describe('needs_other_start', () => {
  test('a stage that follows from two stages that need nothing is an error where the two meet', async () => {
    const validated = validateDefinition(
      await withProcess(
        `  start: a\n  stages:\n${action('a')}${action('b')}${action('c', '[a, b]')}${action('d', 'c')}`,
      ),
    )
    expect(found(validated.problems)).toEqual([
      `error needs_other_start project.yaml ${stages}/c/needs`,
      `warning start_by_hand project.yaml ${stages}/b`,
    ])
    expect(
      validated.problems.find(({ code }) => code === 'needs_other_start'),
    ).toMatchObject({
      line: 19,
      column: 7,
      message:
        '"c" follows from "a" and from "b", which both need nothing; a task has one start and never runs both',
    })
  })

  // The messages of this code, each with the `needs` that it stands at.
  const meetings = (
    problems: ReadonlyArray<{
      readonly code: string
      readonly path: string
      readonly message: string
    }>,
  ) =>
    problems
      .filter(({ code }) => code === 'needs_other_start')
      .map(({ path, message }) => `${path}: ${message}`)

  test('a stage in which four starts meet gets one problem that names them all', async () => {
    const validated = validateDefinition(
      await withProcess(
        `  start: lint\n  stages:\n${action('lint')}${action('test')}${action('build')}${action('docs')}${action('merge', '[lint, test, build, docs]')}`,
      ),
    )
    expect(meetings(validated.problems)).toEqual([
      `${stages}/merge/needs: "merge" follows from "lint", "test", "build" and "docs", which all need nothing; a task has one start and never runs more than one of them`,
    ])
  })

  test('a stage names only the starts that meet in it first', async () => {
    // "a" and "b" meet in "p" and "b" and "c" in "q", so "s" is the first
    // stage only for "a" and "c".
    const validated = validateDefinition(
      await withProcess(
        `  start: a\n  stages:\n${action('a')}${action('b')}${action('c')}${action('p', '[a, b]')}${action('q', '[b, c]')}${action('s', '[p, q]')}`,
      ),
    )
    expect(meetings(validated.problems)).toEqual([
      `${stages}/p/needs: "p" follows from "a" and from "b", which both need nothing; a task has one start and never runs both`,
      `${stages}/q/needs: "q" follows from "b" and from "c", which both need nothing; a task has one start and never runs both`,
      `${stages}/s/needs: "s" follows from "a" and from "c", which both need nothing; a task has one start and never runs both`,
    ])
  })

  test('a stage after the one in which the starts met is not told again', async () => {
    const validated = validateDefinition(
      await withProcess(
        `  start: a\n  stages:\n${action('a')}${action('b')}${action('c')}${action('m', '[a, b, c]')}${action('n', '[m, a]')}`,
      ),
    )
    expect(meetings(validated.problems)).toEqual([
      `${stages}/m/needs: "m" follows from "a", "b" and "c", which all need nothing; a task has one start and never runs more than one of them`,
    ])
  })

  test('two chains with a start each are valid', async () => {
    const validated = validateDefinition({
      ...(await withProcess(
        `  start: a\n  stages:\n${action('a')}${action('b', 'a')}${action('c')}${action('d', 'c')}`,
      )),
      ...other,
    })
    expect(validated.ok).toBe(true)
    expect(found(validated.problems)).toEqual([])
  })
})

describe('parallel_stages', () => {
  test('two stages of one start that nothing orders are an error that names both', async () => {
    const validated = validateDefinition(
      await withProcess(
        `  start: a\n  stages:\n${action('a')}${action('b', 'a')}${action('c', 'a')}`,
      ),
    )
    expect(found(validated.problems)).toEqual([
      `error parallel_stages project.yaml ${stages}/c`,
    ])
    expect(
      validated.problems.find(({ code }) => code === 'parallel_stages'),
    ).toMatchObject({
      message:
        'nothing orders "c" and "b", and 0.1 runs one stage of a task at a time',
      hint: 'Add "b" to the "needs" of "c", or "c" to the "needs" of "b".',
    })
  })

  test('the same stages in a chain are valid', async () => {
    const validated = validateDefinition(
      await withProcess(
        `  start: a\n  stages:\n${action('a')}${action('b', 'a')}${action('c', 'b')}`,
      ),
    )
    expect(found(validated.problems)).toEqual([])
  })

  test('a chain of stages with when is valid', async () => {
    const validated = validateDefinition(
      await withProcess(
        `  start: a\n  stages:\n${action('a')}${action('b', 'a', '      when: "\'big\' in task.labels"\n')}${action('c', 'b', '      when: "\'small\' in task.labels"\n')}`,
      ),
    )
    expect(found(validated.problems)).toEqual([])
  })

  test('a loop with two stages that need nothing is refused', async () => {
    const validated = validateDefinition(
      await changed('project.yaml', [['            needs: implement\n', '']]),
    )
    expect(found(validated.problems)).toEqual([
      `error parallel_stages project.yaml ${check}`,
    ])
    expect(validated.problems[0]?.message).toBe(
      'nothing orders "check" and "implement", and 0.1 runs one stage of a task at a time',
    )
  })
})

describe('approval_needs', () => {
  test('an approval without subject that needs two stages is an error', async () => {
    const validated = validateDefinition(
      await withProcess(
        `  start: a\n  stages:\n${action('a')}${action('b', 'a')}${approval('g', '[a, b]')}`,
      ),
    )
    expect(found(validated.problems)).toEqual([
      `error approval_needs project.yaml ${stages}/g/needs`,
    ])
    expect(validated.problems[0]).toMatchObject({
      message:
        '"g" is an approval without "subject" and needs 2 stages; it asks about the result of the one stage that it needs',
      hint: 'Let "g" need one stage, or name the result with "subject".',
    })
  })

  test('an approval without subject that needs no stage is an error', async () => {
    const validated = validateDefinition(
      await withProcess(
        `  start: g\n  stages:\n${approval('g')}${action('a', 'g')}`,
      ),
    )
    expect(found(validated.problems)).toEqual([
      `error approval_needs project.yaml ${stages}/g/needs`,
    ])
    expect(validated.problems[0]?.message).toBe(
      '"g" is an approval without "subject" and needs no stage; it asks about the result of the one stage that it needs',
    )
  })

  const loop = `  start: a\n  stages:\n${action('a')}    l:\n      needs: a\n      loop:\n        stages:\n${inLoop(action('c'))}`

  test('an approval without subject that needs a loop is an error with a hint to name the result', async () => {
    const validated = validateDefinition(
      await withProcess(`${loop}${approval('g', 'l')}`),
    )
    expect(found(validated.problems)).toEqual([
      `error approval_needs project.yaml ${stages}/g/needs`,
    ])
    expect(validated.problems[0]).toMatchObject({
      message:
        '"g" is an approval without "subject" and needs the loop "l", which has no result of its own',
      hint: 'Name the result with "subject", such as subject: task.results.c.',
    })
  })

  test('the hint names the last stage inside the loop that is no gate', async () => {
    const gateLast = `${loop}${inLoop(approval('d', 'c', ', subject: task.results.c'))}`
    const validated = validateDefinition(
      await withProcess(`${gateLast}${approval('g', 'l')}`),
    )
    expect(
      validated.problems.find(({ code }) => code === 'approval_needs')?.hint,
    ).toBe('Name the result with "subject", such as subject: task.results.c.')
  })

  test('the hint names no stage when every stage inside the loop is a gate', async () => {
    const gatesOnly = `  start: a\n  stages:\n${action('a')}    l:\n      needs: a\n      loop:\n        stages:\n${inLoop(approval('d', undefined, ', subject: task.results.a'))}`
    const validated = validateDefinition(
      await withProcess(`${gatesOnly}${approval('g', 'l')}`),
    )
    expect(
      validated.problems.find(({ code }) => code === 'approval_needs')?.hint,
    ).toBe(
      'Name the result with "subject", such as subject: task.results.<stage inside the loop>.',
    )
  })

  test('an approval with a subject inside the loop that it needs is valid', async () => {
    const validated = validateDefinition(
      await withProcess(
        `${loop}${approval('g', 'l', ', subject: task.results.c')}`,
      ),
    )
    expect(found(validated.problems)).toEqual([])
  })
})

describe('loop_entries', () => {
  test('five rounds fit and six warn at max without refusing the definition', async () => {
    const validated = validateDefinition(
      await changed('project.yaml', [
        ['planning:\n      loop:', 'planning:\n      loop:\n        max: 5'],
        [
          'needs: planning\n      loop:',
          'needs: planning\n      loop:\n        max: 6',
        ],
      ]),
    )
    expect(validated.ok).toBe(true)
    expect(found(validated.problems)).toEqual([
      `warning loop_entries project.yaml ${stages}/build/loop/max`,
    ])
    expect(validated.problems[0]).toMatchObject({
      line: 31,
      column: 9,
      message:
        'the rounds of "build" (6) can take a stage past the limit of 5 entries per task',
    })
  })

  test('only the first crossing warns, counting omitted rounds', async () => {
    const validated = validateDefinition(
      await withProcess(`  start: outer
  stages:
    outer:
      loop:
        max: 2
        stages:
          middle:
            loop:
              stages:
                inner:
                  loop:
                    max: 8
                    stages:
${inLoop(inLoop(inLoop(action('check'))))}`),
    )
    expect(validated.ok).toBe(true)
    expect(found(validated.problems)).toEqual([
      `warning loop_entries project.yaml ${stages}/outer/loop/stages/middle/loop/max`,
    ])
    expect(validated.problems[0]?.message).toBe(
      'the rounds of "outer" (2) × "middle" (3) can take a stage past the limit of 5 entries per task',
    )
  })
})

describe('start_by_hand', () => {
  test('a stage of the top that needs nothing and that no start names is a warning', async () => {
    const validated = validateDefinition(
      await withProcess(`  start: a\n  stages:\n${action('a')}${action('c')}`),
    )
    expect(found(validated.problems)).toEqual([
      `warning start_by_hand project.yaml ${stages}/c`,
    ])
    expect(
      validated.problems.find(({ code }) => code === 'start_by_hand'),
    ).toMatchObject({
      line: 15,
      column: 5,
      message:
        'no start names "c", which needs nothing, so a task reaches it only with --start or by a move',
    })
  })

  test('the same stage that a signal file names is valid', async () => {
    const validated = validateDefinition({
      ...(await withProcess(
        `  start: a\n  stages:\n${action('a')}${action('c')}`,
      )),
      ...other,
    })
    expect(found(validated.problems)).toEqual([])
  })
})

describe('a stage named end', () => {
  test('is a stage like any other', async () => {
    const validated = validateDefinition(
      await withProcess(
        `  start: a\n  stages:\n${action('a')}${action('end', 'a')}`,
      ),
    )
    expect(validated.ok).toBe(true)
    expect(found(validated.problems)).toEqual([])
  })
})

describe('shape_unchecked', () => {
  test('a cycle inside a loop leaves the order of that loop unchecked and the others checked', async () => {
    const validated = validateDefinition(
      await changed('project.yaml', [
        [
          '          implement:\n',
          '          implement:\n            needs: check\n',
        ],
        ['needs: build\n', 'needs: planning\n'],
      ]),
    )
    expect(found(validated.problems)).toEqual([
      `error needs_cycle project.yaml ${build}/implement/needs`,
      `error parallel_stages project.yaml ${stages}/merged`,
      `unchecked shape_unchecked project.yaml ${build}`,
    ])
  })

  test('a needs that was not read leaves the order of its level unchecked', async () => {
    const validated = validateDefinition(
      await changed('project.yaml', [
        ['needs: implement\n', 'needs: { stage: implement }\n'],
        ['    merged:\n', `${action('two', 'build')}    merged:\n`],
      ]),
    )
    expect(found(validated.problems)).toEqual([
      `error parallel_stages project.yaml ${stages}/merged`,
      `error schema project.yaml ${check}/needs`,
      `unchecked shape_unchecked project.yaml ${build}`,
    ])
    expect(
      validated.problems.find(({ code }) => code === 'shape_unchecked')
        ?.message,
    ).toBe(
      'the order of the stages of the loop "build" was not checked, because the "needs" of "check" was not read; run again when the error there is gone',
    )
  })
})
