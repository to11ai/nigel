import { describe, expect, test } from 'vitest'
import { recordOf, specOf } from '../../src/definition/run-spec.ts'
import { validateDefinition } from '../../src/definition/validate.ts'
import { withProcess } from '../helpers/engine.ts'
import { fixture } from '../helpers/fixtures.ts'

// A stage gives its run commands and variables, and `run.spec` records them
// in one event. A definition whose stage gives more than one event holds is
// refused when it is checked, so no task of it waits for a run that can
// never be claimed.

const KB = 1024

// The payload of one event, in bytes.
const eventLimit = 2 * KB * KB

// A text of double quotes in a single-quoted YAML scalar: each is 1 byte in
// the file and 2 bytes in an event.
const quotes = (bytes: number) => `'${'"'.repeat(bytes / 2)}'`

// A text of bell characters, written as escapes in a double-quoted YAML
// scalar: each is 2 bytes in the file and 6 bytes in an event.
const bells = (bytes: number) => `"${'\\a'.repeat(bytes / 6)}"`

// The example with another process and more files, and the problems of the
// limit that validating it gives.
async function limits(process: string, more: Record<string, string> = {}) {
  const files = {
    ...withProcess(await fixture('issue-to-pr'), process),
    ...more,
  }
  return validateDefinition(files)
    .problems.filter(({ code }) => code === 'limit')
    .map(({ level, file, path, message }) => ({ level, file, path, message }))
}

const environment = (env: string) => `sandbox: docker\nenv:\n  A: ${env}\n`

const action = (name: string, env: string) => `    ${name}:
      run: npm test
      environment: big-env
      env:
        B: ${env}
`

describe('what a stage gives its run', () => {
  test('is refused above one event, at the stage, with its environment named', async () => {
    const found = await limits(
      `process:\n  start: check\n  stages:\n${action('check', quotes(1200 * KB))}`,
      { 'environments/big-env.yaml': environment(quotes(1200 * KB)) },
    )
    expect(found).toEqual([
      {
        level: 'error',
        file: 'project.yaml',
        path: '/process/stages/check',
        message: expect.stringMatching(
          /^the stage "check" and its environment "big-env" give a run 2,40\d KB of commands and variables, 1,20\d KB of them from the environment; the thread records at most 2,048 KB of what a run is given$/u,
        ),
      },
    ])
  })

  test('is accepted when it fits, also next to a stage that does not', async () => {
    const found = await limits(
      `process:\n  start: check\n  stages:\n${action('check', quotes(400 * KB))}${action('other', "'x'")}`,
      { 'environments/big-env.yaml': environment(quotes(1700 * KB)) },
    )
    expect(found.map(({ path }) => path)).toEqual(['/process/stages/check'])
  })

  test('is reported once, at the environment, when the environment alone is too large', async () => {
    // The file holds 700 KB, below the limit of one file.
    const found = await limits(
      `process:\n  start: check\n  stages:\n${action('check', "'x'")}${action('other', "'y'")}`,
      {
        'environments/big-env.yaml': `sandbox: docker\nsetup:\n  - ${bells(2100 * KB)}\n`,
      },
    )
    expect(found).toEqual([
      {
        level: 'error',
        file: 'environments/big-env.yaml',
        path: '/',
        message: expect.stringMatching(
          /^the environment gives every run 2,10\d KB of commands and variables; the thread records at most 2,048 KB of what a run is given$/u,
        ),
      },
    ])
  })

  test.each([0, 1, 2])(
    'is refused for an environment whose part alone is %i bytes below one event',
    async (below) => {
      // The part of an environment whose variable A holds `bytes` bytes in
      // an event: a run.spec of an agent that is given nothing else.
      const partOf = (bytes: number) =>
        Buffer.byteLength(
          JSON.stringify(
            recordOf(
              specOf(
                {
                  kind: 'agent',
                  env: {},
                  given: {
                    agent: '',
                    delegation: false,
                    prompt: '',
                    instructions: '',
                    harness: { type: '' },
                    result: {},
                    permissions: [],
                    skills: [],
                    secrets: [],
                  },
                  // The time limit with which the check measures the part
                  // of an environment.
                  timeLimitMs: 0,
                  timeLimitOf: 'task',
                },
                'big-env',
                {
                  sandbox: 'docker',
                  secrets: [],
                  setup: [],
                  start: [],
                  env: { A: 'x'.repeat(bytes) },
                },
              ),
              // A prompt of the size of one stored content of 16 MB, which
              // holds the text of task.created, under a cursor of 21
              // characters.
              {
                reference: { digest: '0'.repeat(64), size: 16 * KB * KB },
                events: [`e${'0'.repeat(11)}.00000000`],
              },
            ),
          ),
          'utf8',
        )
      const bytes = eventLimit - below - partOf(0)
      const filled = `'${'"'.repeat(Math.floor(bytes / 2))}${'x'.repeat(bytes % 2)}'`
      const found = await limits(
        `process:\n  start: check\n  stages:\n${action('check', "'x'")}`,
        { 'environments/big-env.yaml': environment(filled) },
      )
      expect(found.map(({ file, path }) => `${file} ${path}`)).toEqual([
        'project.yaml /process/stages/check',
      ])
    },
  )

  test('counts the environment of the agent of an agent stage', async () => {
    const files = await fixture('issue-to-pr')
    const planner = (files['agents/planner.md'] ?? '').replace(
      'environment: docker-node',
      'environment: big-env',
    )
    const found = await limits(
      `process:\n  start: plan\n  stages:\n    plan:\n      agent: planner\n      prompt: Write a short plan.\n      env:\n        B: ${quotes(1200 * KB)}\n`,
      {
        'agents/planner.md': planner,
        'environments/big-env.yaml': environment(quotes(1200 * KB)),
      },
    )
    expect(found.map(({ file, path }) => `${file} ${path}`)).toEqual([
      'project.yaml /process/stages/plan',
    ])
  })

  test('counts the harness and the skills of the agent of an agent stage', async () => {
    const files = await fixture('issue-to-pr')
    const planner = (files['agents/planner.md'] ?? '')
      .replace('environment: docker-node', 'environment: big-env')
      .replace('model: claude-sonnet-5-5', `model: ${quotes(700 * KB)}`)
      .replace('---\nYou plan', 'skills: [a]\n---\nYou plan')
    const skill = `skills/${'s'.repeat(200)}`
    const found = await limits(
      `process:\n  start: plan\n  stages:\n    plan:\n      agent: planner\n      prompt: Write a short plan.\n      skills: [${'s'.repeat(200)}]\n`,
      {
        'agents/planner.md': planner,
        'environments/big-env.yaml': environment(quotes(1200 * KB)),
        'skills/a/SKILL.md': '# A\n',
        [`${skill}/SKILL.md`]: '# S\n',
        // 900 files whose paths are 200 characters long.
        ...Object.fromEntries(
          Array.from({ length: 900 }, (_, index) => [
            `${skill}/${String(index).padStart(200, 'f')}`,
            '',
          ]),
        ),
      },
    )
    expect(found.map(({ file, path }) => `${file} ${path}`)).toEqual([
      'project.yaml /process/stages/plan',
    ])
  })

  test('counts each value of with at the most that the event holds in place', async () => {
    // The values of with are worked out at the claim, so each counts as
    // 16 KB: four of them pass the limit next to this environment, and none
    // does not.
    const stage = (variables: string) =>
      `process:\n  start: check\n  stages:\n    check:\n      run: npm test\n      environment: big-env\n${variables}`
    const more = { 'environments/big-env.yaml': environment(quotes(2000 * KB)) }
    expect(
      await limits(
        stage(
          '      with:\n        A1: task.labels[0]\n        A2: task.labels[0]\n        A3: task.labels[0]\n        A4: task.labels[0]\n',
        ),
        more,
      ),
    ).toEqual([expect.objectContaining({ path: '/process/stages/check' })])
    expect(await limits(stage(''), more)).toEqual([])
  })

  test('counts the events of the earlier results of every stage of the process for an agent stage', async () => {
    // The environment leaves 48 KB of one event. A prompt can list 21
    // events for each stage, each a cursor of up to 24 bytes in the event:
    // 504 bytes for each stage, so 100 stages pass the limit and 10 do not.
    // The other stages are gates, which have no output.
    const files = await fixture('issue-to-pr')
    const planner = (files['agents/planner.md'] ?? '').replace(
      'environment: docker-node',
      'environment: big-env',
    )
    const process = (count: number) =>
      `process:\n  start: plan\n  stages:\n    plan:\n      agent: planner\n      prompt: Write a short plan.\n${Array.from(
        { length: count },
        (_, index) =>
          `    a${index}:\n      needs: ${index === 0 ? 'plan' : `a${index - 1}`}\n      approval: { who: approver, timeout: 72h }\n`,
      ).join('')}`
    const more = {
      'agents/planner.md': planner,
      'environments/big-env.yaml': environment(quotes(2000 * KB)),
    }
    expect(await limits(process(99), more)).toEqual([
      expect.objectContaining({ path: '/process/stages/plan' }),
    ])
    expect(await limits(process(9), more)).toEqual([])
  })

  test('counts 100 open tool calls, 50 follow-ups and 50 memories for an agent stage', async () => {
    // At 24 bytes per cursor, the calls take 2,400 bytes, the follow-ups
    // and memories 1,200 each. An agent stage alone, without them, fits
    // with an environment of up to 2,078,565 bytes after the file list.
    const files = await fixture('issue-to-pr')
    const planner = (files['agents/planner.md'] ?? '').replace(
      'environment: docker-node',
      'environment: big-env',
    )
    const process =
      'process:\n  start: plan\n  stages:\n    plan:\n      agent: planner\n      prompt: Write a short plan.\n'
    const withEnvironment = (bytes: number) => ({
      'agents/planner.md': planner,
      'environments/big-env.yaml': environment(quotes(bytes)),
    })
    // 1,467 bytes are left: fewer than the open calls alone take.
    expect(await limits(process, withEnvironment(2_077_098))).toEqual([
      expect.objectContaining({ path: '/process/stages/plan' }),
    ])
    // 2,467 bytes are left: enough for the open calls, and not for the
    // follow-ups with them.
    expect(await limits(process, withEnvironment(2_076_098))).toEqual([
      expect.objectContaining({ path: '/process/stages/plan' }),
    ])
    // 4,467 bytes are left: enough for both, but not the memories too.
    expect(await limits(process, withEnvironment(2_074_098))).toEqual([
      expect.objectContaining({ path: '/process/stages/plan' }),
    ])
    expect(await limits(process, withEnvironment(2_073_098))).toEqual([])
    // An existing v1 agent near the limit keeps its allowance. A new
    // policy reserves the longest decision, `,"delegation":false`.
    const near = withEnvironment(2_073_764)
    expect(await limits(process, near)).toEqual([])
    expect(
      await limits(process, {
        ...near,
        'agents/planner.md': planner.replace(
          'harness:',
          'capabilities: {}\nharness:',
        ),
      }),
    ).toEqual([expect.objectContaining({ path: '/process/stages/plan' })])
  })

  test('counts the events of the newest 100 blocks of the output of each action stage for an agent stage', async () => {
    // A prompt can hold the end of the output of each failed action, at
    // most 100 blocks, each a cursor of up to 24 bytes in the event: 2,400
    // bytes next to the 504 of the results of the stage. An agent stage
    // alone fits with an environment of up to 2,073,765 bytes.
    const files = await fixture('issue-to-pr')
    const planner = (files['agents/planner.md'] ?? '').replace(
      'environment: docker-node',
      'environment: big-env',
    )
    const process = (second: string) =>
      `process:\n  start: plan\n  stages:\n    plan:\n      agent: planner\n      prompt: Write a short plan.\n    check:\n      needs: plan\n${second}`
    const anAction = '      run: npm test\n      environment: docker-node\n'
    const aGate = '      approval: { who: approver, timeout: 72h }\n'
    const withEnvironment = (bytes: number) => ({
      'agents/planner.md': planner,
      'environments/big-env.yaml': environment(quotes(bytes)),
    })
    // 667 bytes are left: enough for the results of a second stage, and
    // not for the blocks of an action with them.
    expect(await limits(process(anAction), withEnvironment(2_073_098))).toEqual(
      [expect.objectContaining({ path: '/process/stages/plan' })],
    )
    expect(await limits(process(aGate), withEnvironment(2_073_098))).toEqual([])
    // 3,667 bytes are left: enough for both.
    expect(await limits(process(anAction), withEnvironment(2_070_098))).toEqual(
      [],
    )
  })

  test('says nothing about the example', async () => {
    expect(
      validateDefinition(await fixture('issue-to-pr')).problems.filter(
        ({ code }) => code === 'limit',
      ),
    ).toEqual([])
  })
})
