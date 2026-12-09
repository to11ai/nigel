import { describe, expect, test } from 'vitest'
import { validateDefinition } from '../../src/definition/validate.ts'
import { withProcess } from '../helpers/engine.ts'
import { fixture } from '../helpers/fixtures.ts'

// `run.spec` records the texts that a stage and its environment give a run.
// The thread cannot record a zero character or half of a character pair, so
// a definition that gives a run such a text is refused when it is checked.

// The example with another process and more files, and the problems of this
// check that validating it gives.
async function unrecordable(
  process: string,
  more: Record<string, string> = {},
) {
  const files = {
    ...withProcess(await fixture('issue-to-pr'), process),
    ...more,
  }
  return validateDefinition(files)
    .problems.filter(({ code }) => code === 'unrecordable_text')
    .map(({ level, file, path, message }) => ({ level, file, path, message }))
}

const zero = 'holds a zero character, which the thread cannot record'
const half = 'holds half of a character pair, which the thread cannot record'

const action = (more = '') => `process:
  start: check
  stages:
    check:
      run: npm test
      environment: odd-env
${more}`

describe('a text that a stage or its environment gives a run', () => {
  test('is refused in an environment, at each key that holds it', async () => {
    const found = await unrecordable(action(), {
      'environments/odd-env.yaml': `sandbox: "dock\\0er"
image: "node\\ud800"
secrets: [FINE, "TOK\\0EN"]
setup:
  - npm ci
  - "echo \\0"
start:
  - "echo \\udfff"
env:
  A: "a\\0b"
  "B\\ud800": fine
`,
    })
    const file = 'environments/odd-env.yaml'
    const error = (path: string, message: string) => ({
      level: 'error',
      file,
      path,
      message,
    })
    expect(found).toEqual([
      error('/sandbox', `the text ${zero}`),
      error('/image', `the text ${half}`),
      error('/secrets/1', `the text ${zero}`),
      error('/setup/1', `the text ${zero}`),
      error('/start/0', `the text ${half}`),
      error('/env/A', `the text ${zero}`),
      // The path holds U+FFFD in the place of the half.
      error('/env/B\ufffd', `the name ${half}`),
    ])
  })

  test('stands at the key of a name with half of a character pair, not at a key that the printable path also names', async () => {
    const files = {
      ...withProcess(await fixture('issue-to-pr'), action()),
      'environments/odd-env.yaml': `sandbox: docker
env:
  "B\ufffd": fine
  "B\ud800": fine
`,
    }
    const found = validateDefinition(files).problems.filter(
      ({ code }) => code === 'unrecordable_text',
    )
    expect(found).toEqual([
      expect.objectContaining({
        file: 'environments/odd-env.yaml',
        path: '/env/B\ufffd',
        line: 4,
        column: 3,
      }),
    ])
  })

  test('is refused in an action stage', async () => {
    const found = await unrecordable(
      `process:
  start: check
  stages:
    check:
      run: "npm test \\0"
      environment: docker-node
      secrets: ["NPM\\ud800"]
      env:
        "A\\0": fine
        B: "\\ud800"
`,
    )
    const stage = '/process/stages/check'
    expect(
      found.map(({ file, path, message }) => [file, path, message]),
    ).toEqual([
      ['project.yaml', `${stage}/run`, `the text ${zero}`],
      ['project.yaml', `${stage}/secrets/0`, `the text ${half}`],
      ['project.yaml', `${stage}/env/A\u0000`, `the name ${zero}`],
      ['project.yaml', `${stage}/env/B`, `the text ${half}`],
    ])
  })

  test('is refused in the env of an agent stage, also inside a loop', async () => {
    const found = await unrecordable(
      `process:
  start: planning
  stages:
    planning:
      loop:
        stages:
          plan:
            agent: planner
            prompt: Write a short plan.
            env:
              A: "\\0"
            result:
              type: object
              required: [plan]
              properties:
                plan: { type: string }
          plan_approval:
            needs: plan
            approval: { who: approver, timeout: 72h }
`,
    )
    expect(found.map(({ path }) => path)).toEqual([
      '/process/stages/planning/loop/stages/plan/env/A',
    ])
  })

  test('is accepted with a whole character pair and with another control character', async () => {
    const found = await unrecordable(
      action(`      env:
        A: "\\ud83d\\ude00"
        B: "\\a\\e\\t"
`),
      {
        'environments/odd-env.yaml':
          'sandbox: docker\nsetup:\n  - "echo \\ud83d\\ude00 \\a"\n',
      },
    )
    expect(found).toEqual([])
  })

  test('says nothing about the example', async () => {
    expect(
      validateDefinition(await fixture('issue-to-pr')).problems.filter(
        ({ code }) => code === 'unrecordable_text',
      ),
    ).toEqual([])
  })
})
