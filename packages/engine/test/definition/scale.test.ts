import { describe, expect, test } from 'vitest'
import { validateDefinition } from '../../src/definition/validate.ts'
import { fixture } from '../helpers/fixtures.ts'

// A definition that keeps the limits of a file validates in bounded time and
// does not throw, whatever the shape of its process. Each test writes a
// project.yaml near the limit of 1 MB of one file.

const fileBytes = 1024 * 1024
// Why generous: reading a file of 1 MB alone takes two to three seconds,
// more while other tests run, and the faults that these tests guard
// against take minutes or hours, or crash.
const bound = 10_000

// One run stage, with more keys.
const stage = (name: string, more = '') =>
  `    ${name}:\n      run: x\n      environment: docker-node\n      repeatable: true\n${more}`

// The example with its project.yaml replaced by a process of these stages,
// the problems that validating it gives, and the time that it takes.
async function validated(start: string, stages: string) {
  const text = `schema: v1\nname: acme\nprocess:\n  start: ${start}\n  stages:\n${stages}`
  expect(text.length).toBeGreaterThan(fileBytes * 0.85)
  expect(text.length).toBeLessThan(fileBytes)
  const files = { ...(await fixture('issue-to-pr')), 'project.yaml': text }
  const began = performance.now()
  const { problems } = validateDefinition(files)
  return { problems, took: performance.now() - began }
}

const shapeCodes = /^(needs_cycle|needs_other_start|parallel_stages)$/u

describe('a process near the limit of a file', () => {
  test('a chain of 10,000 stages, each needing the one written after it', async () => {
    const count = 10_000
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

  test('13,000 stages that need nothing, two of which meet', async () => {
    const count = 13_000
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

  test('500 stages that need nothing, all of which meet at one stage', async () => {
    const count = 500
    const names = Array.from({ length: count }, (_, index) => `s${index}`)
    const files = {
      ...(await fixture('issue-to-pr')),
      'project.yaml': `schema: v1\nname: acme\nprocess:\n  start: s0\n  stages:\n${names.map((name) => stage(name)).join('')}${stage('meet', `      needs: [${names.join(', ')}]\n`)}`,
    }
    const meetings = validateDefinition(files).problems.filter(
      ({ code }) => code === 'needs_other_start',
    )
    // One problem for each pair of them.
    expect(meetings).toHaveLength((count * (count - 1)) / 2)
  }, 60_000)

  test('7,500 stages, each reading the result of a stage that no stage is', async () => {
    const count = 7_500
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

describe('the whole of task.results', () => {
  test('read by 7,000 stages', async () => {
    const count = 7_000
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
