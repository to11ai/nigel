import { describe, expect, test } from 'vitest'
import { validateDefinition } from '../../src/definition/validate.ts'
import { fixture } from '../helpers/fixtures.ts'

// A definition that keeps the limits of a file validates in bounded time and
// does not throw, whatever the shape of its process. Each test writes a
// project.yaml near the limit of 1 MB of one file.

const fileBytes = 1024 * 1024
// Why generous: reading a file of 1 MB alone takes about two seconds, and
// the faults that these tests guard against take minutes or crash.
const bound = 6_000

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
})
