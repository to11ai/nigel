import { describe, expect, test } from 'vitest'
import { validateDefinition } from '../../src/definition/validate.ts'
import { withProcess } from '../helpers/engine.ts'
import { fixture } from '../helpers/fixtures.ts'

// A stage gives its run commands and variables, and `run.spec` records them
// in one event. A definition whose stage gives more than one event holds is
// refused when it is checked, so no task of it waits for a run that can
// never be claimed.

const KB = 1024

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

  test('says nothing about the example', async () => {
    expect(
      validateDefinition(await fixture('issue-to-pr')).problems.filter(
        ({ code }) => code === 'limit',
      ),
    ).toEqual([])
  })
})
