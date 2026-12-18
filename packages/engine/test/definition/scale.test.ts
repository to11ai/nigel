import { describe, expect, test } from 'vitest'
import { expressionLimits } from '../../src/definition/limits.ts'
import { validateDefinition } from '../../src/definition/validate.ts'
import { fixture } from '../helpers/fixtures.ts'

// A definition that keeps its limits validates in bounded time and does not
// throw, whatever the shape of its process. Each test writes a project.yaml
// at the limit of 1,000 stages of one process, or above it near the limit
// of 1 MB of one file.

const fileBytes = 1024 * 1024
const limit = 1_000
// Why generous: other tests run at the same time, and the faults that these
// tests guard against take minutes or hours, or crash.
const bound = 10_000

// One run stage, with more keys.
const stage = (name: string, more = '') =>
  `    ${name}:\n      run: x\n      environment: docker-node\n      repeatable: true\n${more}`

// The example with its project.yaml replaced by a process of these stages,
// the problems that validating it gives, and the time that it takes.
async function validated(
  start: string,
  stages: string,
  more: Record<string, string> = {},
) {
  const text = `schema: v1\nname: acme\nprocess:\n  start: ${start}\n  stages:\n${stages}`
  const files = {
    ...(await fixture('issue-to-pr')),
    'project.yaml': text,
    ...more,
  }
  const began = performance.now()
  const { problems } = validateDefinition(files)
  return { problems, took: performance.now() - began, bytes: text.length }
}

const shapeCodes = /^(needs_cycle|needs_other_start|parallel_stages)$/u

test('one stage accepts 200 file selectors and refuses the next, including optional ones', async () => {
  const check = async (count: number) =>
    (
      await validated(
        'planning',
        stage(
          'planning',
          `      files: [${"{ path: '**/*.wav', optional: true }, ".repeat(count)}]\n`,
        ),
      )
    ).problems.filter(({ level }) => level === 'error')
  expect(await check(200)).toEqual([])
  expect(await check(201)).toMatchObject([
    {
      level: 'error',
      path: '/process/stages/planning/files',
      message: expect.stringContaining('200'),
    },
  ])
})

test('a files-only start needs no result and has the same selector limit', async () => {
  const check = async (count: number) =>
    (
      await validated(
        'planning',
        `    planning:
      approval:
        who: owner
        files: [${"'clips/**', ".repeat(count)}]
`,
      )
    ).problems.filter(({ level }) => level === 'error')
  expect(await check(200)).toEqual([])
  expect(await check(201)).toMatchObject([
    { code: 'limit', path: '/process/stages/planning/approval/files' },
  ])
})

describe('a process at the limit of its stages', () => {
  test('warns once for each possible secret across a nearly full file', async () => {
    const env = `      env: { SERVICE_TOKEN: ${'x'.repeat(850)}, GH: ghp_synthetic }\n`
    const name = (i: number) => (i ? `s${i}` : 'planning')
    const chain = Array.from({ length: limit }, (_, i) =>
      stage(name(i), env + (i ? `      needs: ${name(i - 1)}\n` : '')),
    ).join('')
    const { problems, took, bytes } = await validated('planning', chain)
    expect(bytes).toBeGreaterThan(fileBytes * 0.9)
    expect(bytes).toBeLessThan(fileBytes)
    expect(problems.filter((p) => p.level === 'error').slice(0, 3)).toEqual([])
    expect(problems.filter((p) => p.code === 'secret_in_env')).toHaveLength(
      2 * limit,
    )
    expect(took).toBeLessThan(bound)
  }, 60_000)

  test('499 sibling loops each cross the entry limit independently', async () => {
    const loops = Array.from(
      { length: 499 },
      (_, i) =>
        `          l${i}:\n            needs: ${i === 0 ? 'start' : `l${i - 1}`}\n            loop: { max: 3, stages: { s${i}: { run: x, environment: docker-node, repeatable: true } } }\n`,
    )
    const { problems, took } = await validated(
      'planning',
      `    planning:
      loop:
        max: 2
        stages:
          start: { run: x, environment: docker-node, repeatable: true }
${loops.join('')}`,
    )
    expect(problems.filter(({ level }) => level === 'error')).toEqual([])
    const warnings = problems.filter(({ code }) => code === 'loop_entries')
    expect(new Set(warnings.map(({ path }) => path)).size).toBe(499)
    expect(warnings).toHaveLength(499)
    expect(took).toBeLessThan(bound)
  })

  test('accepts a chain with nearly a full file of producer names', async () => {
    const names = Array.from({ length: limit }, (_, i) =>
      i ? `s${i}` : 'planning',
    )
    const stages = names
      .map(
        (name, i) => `    ${name}:
      agent: planner
      prompt: Review.
      reads: [${names.slice(0, Math.min(i, 230)).join(',')}]
${i ? `      needs: ${names[i - 1]}\n` : ''}`,
      )
      .join('')
    const { problems, took, bytes } = await validated('planning', stages)
    expect(bytes).toBeGreaterThan(fileBytes * 0.9)
    expect(bytes).toBeLessThan(fileBytes)
    expect(problems.filter((p) => p.level === 'error').slice(0, 3)).toEqual([])
    expect(took).toBeLessThan(bound)
  }, 60_000)

  test('each whole-map read gives one fault even with many hidden producers', async () => {
    const stages = Array.from(
      { length: limit },
      (_, i) =>
        `    s${i}:
      agent: planner
      prompt: Review.
      reads: [s0]
      with: { COUNT: string(task.results.size()) }
${i ? `      needs: s${i - 1}\n` : ''}`,
    ).join('')
    const { problems, took } = await validated('s0', stages)
    expect(
      problems.filter(({ code }) => code === 'undeclared_read'),
    ).toHaveLength(limit)
    expect(took).toBeLessThan(bound)
  }, 60_000)

  test('checks each selector once across a chain of stages', async () => {
    const stages = Array.from({ length: limit }, (_, i) =>
      stage(
        `s${i}`,
        `${i ? `      needs: s${i - 1}\n` : ''}      files: [${"'**/a*/**/*.wav', ".repeat(40)}'a**']\n`,
      ),
    ).join('')
    const { problems, took, bytes } = await validated('s0', stages)
    expect(bytes).toBeLessThan(fileBytes)
    expect(
      problems.filter(({ code }) => code === 'file_selector'),
    ).toHaveLength(limit)
    expect(took).toBeLessThan(bound)
  }, 60_000)

  test('each handoff can name the first approval but not the last', async () => {
    const stages = `    planning:
      approval: { who: owner, files: [cut] }
${Array.from({ length: limit - 2 }, (_, i) =>
  stage(
    `s${i}`,
    `      needs: ${i ? `s${i - 1}` : 'planning'}
      files: [{ approved_by: planning }, { approved_by: last }]
`,
  ),
).join('')}    last:
      needs: s${limit - 3}
      approval: { who: owner, files: [cut] }
`
    const { problems, took } = await validated('planning', stages)
    const faults = problems.filter(({ code }) => code === 'file_selector')
    expect(faults).toHaveLength(limit - 2)
    expect(
      faults.every(({ path }) => path.endsWith('/files/1/approved_by')),
    ).toBe(true)
    expect(took).toBeLessThan(bound)
  }, 60_000)

  test('a file declared many times gives one problem per stage', async () => {
    const stages = Array.from({ length: limit }, (_, i) =>
      stage(
        `s${i}`,
        `${i ? `      needs: s${i - 1}\n` : ''}      artifacts: [${'{ file: x }, '.repeat(60)}]\n`,
      ),
    ).join('')
    const { problems, took, bytes } = await validated('s0', stages)
    expect(bytes).toBeLessThan(fileBytes)
    expect(problems.filter(({ code }) => code === 'file_twice')).toHaveLength(
      limit,
    )
    expect(took).toBeLessThan(bound)
  }, 60_000)

  test('a chain of 999 stages, each needing the one written after it', async () => {
    const count = limit - 1
    const chain = Array.from({ length: count }, (_, index) =>
      stage(
        `s${index}`,
        index < count - 1 ? `      needs: s${index + 1}\n` : '',
      ),
    ).join('')
    const last = `s${count - 1}`
    const { problems, took } = await validated(
      last,
      `${chain}${stage('apart', `      needs: ${last}\n`)}`,
    )
    expect(problems.filter(({ code }) => shapeCodes.test(code))).toEqual([
      expect.objectContaining({
        code: 'parallel_stages',
        path: '/process/stages/apart',
        message: expect.stringContaining('"apart" and "s0"'),
      }),
    ])
    expect(took).toBeLessThan(bound)
  }, 60_000)

  test('999 stages that need nothing, two of which meet', async () => {
    const count = limit - 1
    const roots = Array.from({ length: count }, (_, index) =>
      stage(`s${index}`),
    ).join('')
    const { problems, took } = await validated(
      's0',
      `${roots}${stage('meet', '      needs: [s0, s1]\n')}`,
    )
    expect(problems.filter(({ code }) => shapeCodes.test(code))).toEqual([
      expect.objectContaining({
        code: 'needs_other_start',
        path: '/process/stages/meet/needs',
        message: expect.stringContaining('from "s0" and from "s1"'),
      }),
    ])
    expect(took).toBeLessThan(bound)
  }, 60_000)

  test('999 stages that need nothing, all of which meet at one stage, give one problem', async () => {
    const count = limit - 1
    const names = Array.from({ length: count }, (_, index) => `s${index}`)
    const { problems, took } = await validated(
      's0',
      `${names.map((name) => stage(name)).join('')}${stage('meet', `      needs: [${names.join(', ')}]\n`)}`,
    )
    const meetings = problems.filter(({ code }) => code === 'needs_other_start')
    expect(meetings).toHaveLength(1)
    expect(meetings[0]?.path).toBe('/process/stages/meet/needs')
    // It names each of them once.
    expect(meetings[0]?.message.match(/"s\d+"/gu)).toEqual(
      names.map((name) => `"${name}"`),
    )
    expect(took).toBeLessThan(bound)
  }, 60_000)

  test('500 stages that need nothing, each of which meets the ones before it at a stage of its own', async () => {
    const count = limit / 2
    // "m1" needs "r0" and "r1", and each later "m" the "m" before it and
    // its own "r".
    const stages = Array.from({ length: count }, (_, index) =>
      index === 0
        ? stage('r0')
        : `${stage(`r${index}`)}${stage(`m${index}`, `      needs: [${index === 1 ? 'r0' : `m${index - 1}`}, r${index}]\n`)}`,
    ).join('')
    const { problems, took } = await validated('r0', stages)
    const meetings = problems.filter(({ code }) => code === 'needs_other_start')
    expect(meetings.map(({ path }) => path)).toEqual(
      Array.from(
        { length: count - 1 },
        (_, index) => `/process/stages/m${index + 1}/needs`,
      ),
    )
    // The last one names every one of the 500.
    expect(meetings.at(-1)?.message.match(/"r\d+"/gu)).toHaveLength(count)
    expect(took).toBeLessThan(bound)
  }, 60_000)

  test('1,000 stages, each reading the result of a stage that no stage is', async () => {
    const count = limit
    const chain = Array.from({ length: count }, (_, index) =>
      stage(
        `s${index}`,
        `${index > 0 ? `      needs: s${index - 1}\n` : ''}      when: 'has(task.results.nosuch${index})'\n`,
      ),
    ).join('')
    const { problems, took } = await validated('s0', chain)
    const unknown = problems.filter(({ code }) => code === 'unknown_name')
    expect(unknown).toHaveLength(count)
    expect(unknown[1]).toMatchObject({
      path: '/process/stages/s1/when',
      message:
        '"task.results.nosuch1" names no stage: no stage has the name "nosuch1"',
    })
    expect(took).toBeLessThan(bound)
  }, 60_000)
})

describe('a process above the limit of its stages', () => {
  test('70,000 stages in a file near 1 MB are refused without building the order of the process', async () => {
    const count = 70_000
    const stages = Array.from(
      { length: count },
      (_, index) => `    s${index}: {}\n`,
    ).join('')
    const before = process.memoryUsage().arrayBuffers
    const { problems, took, bytes } = await validated('s0', stages)
    const grew = process.memoryUsage().arrayBuffers - before
    expect(bytes).toBeGreaterThan(fileBytes * 0.85)
    expect(bytes).toBeLessThan(fileBytes)
    expect(
      problems
        .filter(({ file }) => file === 'project.yaml')
        .map(({ code, path }) => `${code} ${path}`),
    ).toEqual(['limit /process/stages', 'file_unchecked /'])
    // The order of 70,000 stages takes more than 1 GB.
    expect(grew).toBeLessThan(16 * 1024 * 1024)
    expect(took).toBeLessThan(bound)
  }, 60_000)
})

describe('what the stages of a process give their runs', () => {
  test('999 stages share one environment that almost fills one event, and each is refused', async () => {
    const count = limit - 1
    const event = 2 * 1024 * 1024
    // Bell characters, written as escapes: each is 2 bytes in the file and
    // 6 bytes in an event. The environment alone stays 600 bytes below one
    // event, and each stage adds more than that.
    const setup = `"${'\\a'.repeat((event - 600) / 6)}"`
    const stages = Array.from({ length: count }, (_, index) =>
      stage(`s${index}`, index > 0 ? `      needs: s${index - 1}\n` : ''),
    ).join('')
    const { problems, took } = await validated('s0', stages, {
      'environments/docker-node.yaml': `sandbox: docker\nsetup:\n  - ${setup}\n`,
    })
    const refused = problems.filter(({ code }) => code === 'limit')
    expect(refused).toHaveLength(count)
    expect(refused[1]).toMatchObject({
      file: 'project.yaml',
      path: '/process/stages/s1',
    })
    expect(took).toBeLessThan(bound)
  }, 60_000)
})

describe('the events of a prompt', () => {
  test('1,000 agent stages each count the events of the earlier results of 1,000 stages, and each is refused', async () => {
    const event = 2 * 1024 * 1024
    // The environment leaves 400 KB of one event, and the events of a
    // prompt of 1,000 stages take about 492 KB.
    const setup = `"${'\\a'.repeat((event - 400 * 1024) / 6)}"`
    const stages = Array.from(
      { length: limit },
      (_, index) =>
        `    s${index}:\n      agent: planner\n      prompt: x\n${index > 0 ? `      needs: s${index - 1}\n` : ''}`,
    ).join('')
    const { problems, took } = await validated('s0', stages, {
      'environments/docker-node.yaml': `sandbox: docker\nsetup:\n  - ${setup}\n`,
    })
    const refused = problems.filter(({ code }) => code === 'limit')
    expect(refused).toHaveLength(limit)
    expect(took).toBeLessThan(bound)
  }, 60_000)
})

describe('the whole of task.results', () => {
  test('read by 1,000 stages', async () => {
    const count = limit
    const chain = Array.from({ length: count }, (_, index) =>
      stage(
        `s${index}`,
        `${index > 0 ? `      needs: s${index - 1}\n` : ''}      when: 'size(task.results) > 0'\n`,
      ),
    ).join('')
    const { problems, took } = await validated('s0', chain)
    expect(problems.filter(({ code }) => code === 'type_mismatch')).toEqual([])
    expect(took).toBeLessThan(bound)
  }, 60_000)
})

describe('a read below forms that join lists', () => {
  // `s0` declares the lists `l0` to `l99`, each of objects with `url`, and
  // each later stage reads below a join of them, as one chain of `+` or as
  // `? :` nested to the limit of the depth. 500 stages with such an
  // expression fill most of the 1 MB of one file.
  const lists = 100
  const count = 500
  const result = `      result: ${JSON.stringify({
    type: 'object',
    required: Array.from({ length: lists }, (_, index) => `l${index}`),
    properties: Object.fromEntries(
      Array.from({ length: lists }, (_, index) => [
        `l${index}`,
        {
          type: 'array',
          maxItems: 20,
          items: {
            type: 'object',
            required: ['url'],
            properties: { url: { type: 'string' } },
          },
        },
      ]),
    ),
  })}\n`
  const side = (index: number) => `task.results.s0.l${index}`
  const process = (join: (stage: number) => string) =>
    Array.from({ length: count }, (_, index) =>
      stage(
        `s${index}`,
        index === 0
          ? result
          : `      needs: s${index - 1}\n      when: '(${join(index)}).all(t, t.ulr != "")'\n`,
      ),
    ).join('')
  const codes = (problems: ReadonlyArray<{ readonly code: string }>) => {
    const counted = new Map<string, number>()
    for (const { code } of problems) {
      if (!/^(unknown_name|read_unchecked|type_mismatch)$/u.test(code)) continue
      counted.set(code, (counted.get(code) ?? 0) + 1)
    }
    return Object.fromEntries(counted)
  }

  test('a chain of + of 60 lists in each of 499 stages gives a problem for each side', async () => {
    const sides = 60
    const { problems, took } = await validated(
      's0',
      process((offset) =>
        Array.from({ length: sides }, (_, index) =>
          side((index + offset) % lists),
        ).join(' + '),
      ),
    )
    expect(codes(problems)).toEqual({ unknown_name: (count - 1) * sides })
    expect(took).toBeLessThan(bound)
  }, 60_000)

  test('a chain of + of more lists than the checks follow gives one read_unchecked for each stage, and checks the sides after it', async () => {
    const sides = 80
    const { problems, took } = await validated(
      's0',
      process((offset) =>
        Array.from({ length: sides }, (_, index) =>
          side((index + offset) % lists),
        ).join(' + '),
      ),
    )
    // The first sides up to the limit are one part that is not followed,
    // and each side that `+` joins to that part is checked.
    const { followedValues } = expressionLimits
    expect(codes(problems)).toEqual({
      read_unchecked: count - 1,
      unknown_name: (count - 1) * (sides - followedValues - 1),
    })
    expect(took).toBeLessThan(bound)
  }, 60_000)

  test('? : nested to the limit of the depth in each of 499 stages gives a problem for each side', async () => {
    // 28 levels and the macro below them are the deepest that parses.
    const levels = 28
    const nested = (offset: number) => {
      let text = side(offset % lists)
      for (let level = 1; level <= levels; level++) {
        text = `true ? ${side((level + offset) % lists)} : ${text}`
      }
      return text
    }
    const { problems, took } = await validated('s0', process(nested))
    expect(codes(problems)).toEqual({
      unknown_name: (count - 1) * (levels + 1),
    })
    expect(took).toBeLessThan(bound)
  }, 60_000)
})

describe('lists that cel.bind holds inside lists', () => {
  test('a few bindings of eight copies each give read_unchecked in time', async () => {
    const count = 500
    // Each binding holds eight copies of the one before, so the values
    // below the last are 8^6 without a limit.
    let text = 'cel.bind(v0, [task.results.s0.ok], '
    for (let level = 1; level <= 6; level++) {
      text += `cel.bind(v${level}, [${Array(8)
        .fill(`v${level - 1}`)
        .join(', ')}], `
    }
    text += `v6[0][0][0][0] != null${')'.repeat(7)}`
    const stages = Array.from({ length: count }, (_, index) =>
      stage(
        `s${index}`,
        index === 0
          ? ''
          : `      needs: s${index - 1}\n      when: '${text}'\n`,
      ),
    ).join('')
    const { problems, took } = await validated('s0', stages)
    expect(
      problems.filter(({ code }) => code === 'read_unchecked'),
    ).toHaveLength(count - 1)
    expect(took).toBeLessThan(bound)
  }, 60_000)

  test('bindings of eight copies of an empty list each give read_unchecked in time', async () => {
    const count = 500
    // Without a limit on the lists themselves, the lists below the last
    // binding are 8^9, and none of them holds a read.
    let text = 'cel.bind(v0, [], '
    for (let level = 1; level <= 9; level++) {
      text += `cel.bind(v${level}, [${Array(8)
        .fill(`v${level - 1}`)
        .join(', ')}], `
    }
    text += `v9[0][0] != null${')'.repeat(10)}`
    const stages = Array.from({ length: count }, (_, index) =>
      stage(
        `s${index}`,
        index === 0
          ? ''
          : `      needs: s${index - 1}\n      when: '${text}'\n`,
      ),
    ).join('')
    const { problems, took } = await validated('s0', stages)
    expect(
      problems.filter(({ code }) => code === 'read_unchecked'),
    ).toHaveLength(count - 1)
    expect(took).toBeLessThan(bound)
  }, 60_000)
})

describe('the hint for a name', () => {
  test('near a long name keeps a few numbers for each letter, not a row as long as the name', async () => {
    const { didYouMean } = await import('../../src/definition/words.ts')
    const name = 'a'.repeat(5_000)
    const before = process.memoryUsage().arrayBuffers
    const hint = didYouMean(name.slice(1), [name, 'b'])
    const grew = process.memoryUsage().arrayBuffers - before
    expect(hint).toBe(`Did you mean "${name}"?`)
    // A row as long as the name for each of its letters is 100 MB here.
    expect(grew).toBeLessThan(1024 * 1024)
  })
})
