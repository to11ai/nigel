import { describe, expect, test } from 'vitest'
import { validateDefinition } from '../../src/definition/validate.ts'
import { withProcess } from '../helpers/engine.ts'
import { fixture } from '../helpers/fixtures.ts'

// No text and no name of a definition holds a zero character or half of a
// character pair, and no file holds either. The thread and the
// snapshot of a definition cannot hold either, so a definition with one is
// refused when it is checked, and not when a task of it runs.

// The example with another process and more files.
async function example(
  process: string,
  more: Record<string, string> = {},
): Promise<Record<string, string>> {
  return { ...withProcess(await fixture('issue-to-pr'), process), ...more }
}

// The problems of this rule that validating the files gives.
function unrecordable(files: Record<string, string>) {
  return validateDefinition(files).problems.filter(
    ({ code }) => code === 'unrecordable_text',
  )
}

const zero = 'holds a zero character, which nigel cannot store'
const half = 'holds half of a character pair, which nigel cannot store'

const action = (more = '') => `process:
  start: check
  stages:
    check:
      run: npm test
      environment: odd-env
${more}`

describe('a text or a name of a definition', () => {
  test('is refused in an environment, at each key that holds it', async () => {
    const files = await example(action(), {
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
    expect(
      unrecordable(files).map(({ level, file, path, message }) => ({
        level,
        file,
        path,
        message,
      })),
    ).toEqual(
      [
        ['/sandbox', `the text ${zero}`],
        ['/image', `the text ${half}`],
        ['/secrets/1', `the text ${zero}`],
        ['/setup/1', `the text ${zero}`],
        ['/start/0', `the text ${half}`],
        ['/env/A', `the text ${zero}`],
        // The path holds U+FFFD in the place of the half.
        ['/env/B\ufffd', `the name ${half}`],
      ].map(([path, message]) => ({ level: 'error', file, path, message })),
    )
  })

  test('stands at the key of a name with half of a character pair, not at a key that the printable path also names', async () => {
    const files = await example(action(), {
      'environments/odd-env.yaml': `sandbox: docker
env:
  "B\\ufffd": fine
  "B\\ud800": fine
`,
    })
    expect(unrecordable(files)).toEqual([
      expect.objectContaining({
        file: 'environments/odd-env.yaml',
        path: '/env/B\ufffd',
        line: 4,
        column: 3,
      }),
    ])
  })

  test('is refused in an action stage', async () => {
    const files = await example(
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
      unrecordable(files).map(({ file, path, message }) => [
        file,
        path,
        message,
      ]),
    ).toEqual([
      ['project.yaml', `${stage}/run`, `the text ${zero}`],
      ['project.yaml', `${stage}/secrets/0`, `the text ${half}`],
      ['project.yaml', `${stage}/env/A\u0000`, `the name ${zero}`],
      ['project.yaml', `${stage}/env/B`, `the text ${half}`],
    ])
  })

  test('is refused in a text that no run is given: a description, a prompt, a condition and the title of an artifact', async () => {
    const files = await example(
      `process:
  start: plan
  stages:
    plan:
      description: "a\\0"
      agent: planner
      prompt: "Write\\ud800 a plan."
      when: "'a\\0' != 'b'"
      artifacts:
        - title: "a\\0"
          url: "'https://example.com/x'"
`,
    )
    const stage = '/process/stages/plan'
    expect(
      unrecordable(files).map(({ path, message }) => [path, message]),
    ).toEqual([
      [`${stage}/description`, `the text ${zero}`],
      [`${stage}/prompt`, `the text ${half}`],
      [`${stage}/when`, `the text ${zero}`],
      [`${stage}/artifacts/0/title`, `the text ${zero}`],
    ])
  })

  test('is refused in the front matter of an agent and inside a loop', async () => {
    const base = await example(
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
    const files = {
      ...base,
      'agents/planner.md': (base['agents/planner.md'] ?? '').replace(
        'environment: docker-node',
        'environment: "docker\\0node"',
      ),
    }
    expect(
      unrecordable(files).map(({ file, path }) => `${file} ${path}`),
    ).toEqual([
      'project.yaml /process/stages/planning/loop/stages/plan/env/A',
      'agents/planner.md /environment',
    ])
  })

  test('costs the value of its key alone, and nothing else is said about that key', async () => {
    const files = await example(
      `process:
  start: check
  stages:
    check:
      run: "npm test \\0"
      environment: docker-node
      timeout: soon
`,
    )
    expect(
      validateDefinition(files)
        .problems.filter(({ level }) => level === 'error')
        .map(({ code, path }) => `${code} ${path}`),
    ).toEqual([
      'unrecordable_text /process/stages/check/run',
      'schema /process/stages/check/timeout',
    ])
  })

  test('is accepted with a whole character pair and with another control character', async () => {
    const files = await example(
      action(`      env:
        A: "\\ud83d\\ude00"
        B: "\\a\\e\\t"
`),
      {
        'environments/odd-env.yaml':
          'sandbox: docker\nsetup:\n  - "echo \\ud83d\\ude00 \\a"\n',
      },
    )
    expect(unrecordable(files)).toEqual([])
  })
})

describe('a file of a definition', () => {
  test('with a zero character is refused once, at the character, and is not read', async () => {
    const files = await example(action(), {
      'environments/odd-env.yaml':
        'sandbox: docker\nsetup:\n  - "echo a\u0000b"\n  - "c\u0000"\n',
    })
    expect(
      validateDefinition(files)
        .problems.filter(({ file }) => file === 'environments/odd-env.yaml')
        .map(({ level, code, path, line, column, message }) => ({
          level,
          code,
          path,
          line,
          column,
          message,
        })),
    ).toEqual([
      {
        level: 'error',
        code: 'unrecordable_text',
        path: '/',
        line: 3,
        column: 12,
        message: `the file ${zero}`,
      },
      expect.objectContaining({ level: 'unchecked', code: 'file_unchecked' }),
    ])
  })

  test('is refused in the instructions of an agent, in a skill and in a file that nothing reads', async () => {
    const base = await example(action(), {
      'environments/odd-env.yaml': 'sandbox: docker\n',
    })
    const files = {
      ...base,
      'agents/planner.md': `${base['agents/planner.md']}\nMore\u0000 text.\n`,
      'skills/brand-voice/logo.png': '\u0089PNG\u0000',
      'notes.txt': 'a\u0000',
    }
    expect(
      unrecordable(files)
        .map(({ file, path }) => `${file} ${path}`)
        .sort(),
    ).toEqual([
      'agents/planner.md /',
      'notes.txt /',
      'skills/brand-voice/logo.png /',
    ])
  })

  test('with half of a character pair in its text, which only a caller can hand in, is refused at it', async () => {
    const base = await example(action(), {
      'environments/odd-env.yaml': 'sandbox: docker\n',
    })
    const files = {
      ...base,
      // A whole pair stands before the half.
      'agents/planner.md': `${base['agents/planner.md']}\u{1F600} More\ud800 text.\n`,
    }
    const text = files['agents/planner.md']
    expect(unrecordable(files)).toEqual([
      {
        level: 'error',
        code: 'unrecordable_text',
        file: 'agents/planner.md',
        path: '/',
        line: text.split('\n').length - 1,
        column: 8,
        message: `the file ${half}`,
      },
    ])
  })

  test('says nothing about the example', async () => {
    expect(unrecordable(await fixture('issue-to-pr'))).toEqual([])
  })
})
