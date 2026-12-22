import { describe, expect, test } from 'vitest'
import type { Problem } from '../../src/definition/problem.ts'
import { validateDefinition } from '../../src/definition/validate.ts'
import { changed } from '../helpers/changed.ts'
import { fixture } from '../helpers/fixtures.ts'

// What 0.1 accepts and does not act on, where a secret or an image deserves
// a second look, and the commands that were read and not checked.

// Each problem that is no error as its level, code, file and path, sorted.
function notes(problems: ReadonlyArray<Problem>) {
  return problems
    .filter(({ level }) => level !== 'error')
    .map(({ level, code, file, path }) => `${level} ${code} ${file} ${path}`)
    .sort()
}

// The problems of one code.
function withCode(problems: ReadonlyArray<Problem>, code: string) {
  return problems.filter((problem) => problem.code === code)
}

const stages = '/process/stages'
const check = `${stages}/build/loop/stages/check`

describe('the example issue-to-pr', () => {
  test('is valid and gets exactly its warnings and the commands not checked', async () => {
    const validated = validateDefinition(await fixture('issue-to-pr'))
    expect(validated.ok).toBe(true)
    expect(notes(validated.problems)).toEqual([
      'unchecked command_unchecked environments/docker-node.yaml /setup',
      'unchecked command_unchecked environments/docker-node.yaml /start',
      `unchecked command_unchecked project.yaml ${check}/run`,
      'warning boards_ignored project.yaml /boards',
      `warning gate_on_by_hand project.yaml ${stages}/merged/signal/on`,
      'warning image_tag environments/docker-node.yaml /image',
      `warning not_run_again project.yaml ${check}/repeatable`,
      'warning setup_secret environments/docker-node.yaml /secrets',
      'warning signals_ignored signals/labeled-issue.yaml /',
      'warning tokens_not_enforced agents/builder.md /budget/tokens',
      'warning tokens_not_enforced agents/planner.md /budget/tokens',
      'warning tokens_not_enforced project.yaml /budget/tokens',
    ])
  })

  test('says nothing about stored secrets when no names are passed', async () => {
    const validated = validateDefinition(await fixture('issue-to-pr'))
    expect(withCode(validated.problems, 'secret_not_stored')).toEqual([])
  })
})

describe('a token budget', () => {
  test('is tokens_not_enforced at its place, in project.yaml and in an agent file', async () => {
    const validated = validateDefinition(await fixture('issue-to-pr'))
    expect(withCode(validated.problems, 'tokens_not_enforced')).toEqual([
      {
        level: 'warning',
        code: 'tokens_not_enforced',
        file: 'project.yaml',
        path: '/budget/tokens',
        line: 4,
        column: 11,
        message: 'token budgets are not enforced in 0.1',
        hint: 'budget.duration is enforced.',
      },
      expect.objectContaining({ file: 'agents/builder.md', line: 4 }),
      expect.objectContaining({ file: 'agents/planner.md', line: 4 }),
    ])
  })
})

describe('a permission rule', () => {
  test('with decision ask is ask_is_deny at its decision', async () => {
    const validated = validateDefinition(
      await changed('agents/planner.md', 'decision: deny', 'decision: ask'),
    )
    expect(withCode(validated.problems, 'ask_is_deny')).toEqual([
      {
        level: 'warning',
        code: 'ask_is_deny',
        file: 'agents/planner.md',
        path: '/permissions/0/decision',
        line: 6,
        column: 50,
        message: '"ask" is treated as "deny" in 0.1',
      },
    ])
    expect(validated.ok).toBe(true)
  })
})

describe('boards', () => {
  test('that are an empty list get no boards_ignored', async () => {
    const validated = validateDefinition(
      await changed(
        'project.yaml',
        'boards:\n  - connector: slack\n    channel: C0123456789\n',
        'boards: []\n',
      ),
    )
    expect(withCode(validated.problems, 'boards_ignored')).toEqual([])
  })

  test('none of which was read get no boards_ignored, only their fault', async () => {
    const validated = validateDefinition(
      await changed(
        'project.yaml',
        'boards:\n  - connector: slack\n    channel: C0123456789\n',
        'boards:\n  - 3\n',
      ),
    )
    expect(validated.problems).toContainEqual(
      expect.objectContaining({ level: 'error', path: '/boards/0' }),
    )
    expect(withCode(validated.problems, 'boards_ignored')).toEqual([])
  })
})

describe('an agent file', () => {
  const withoutAuth = [
    'harness: { type: claude-code, model: claude-sonnet-5-5, auth: ANTHROPIC_API_KEY }',
    'harness: { type: claude-code, model: claude-sonnet-5-5 }',
  ] as const

  test('without harness.auth is no_model_credential', async () => {
    const validated = validateDefinition(
      await changed('agents/builder.md', ...withoutAuth),
    )
    expect(withCode(validated.problems, 'no_model_credential')).toEqual([
      {
        level: 'warning',
        code: 'no_model_credential',
        file: 'agents/builder.md',
        path: '/harness/auth',
        line: 2,
        column: 1,
        message: 'the harness gets no model credential',
        hint: 'Name the secret that holds the credential in harness.auth.',
      },
    ])
  })

  test('without harness.auth whose harness is fake gets no no_model_credential', async () => {
    const validated = validateDefinition(
      await changed(
        'agents/builder.md',
        withoutAuth[0],
        'harness: { type: fake }',
      ),
    )
    expect(withCode(validated.problems, 'no_model_credential')).toEqual([])
  })
})

describe('an action stage', () => {
  test('without repeatable: true is not_run_again, and its message names repeatable: true', async () => {
    const validated = validateDefinition(await fixture('issue-to-pr'))
    const [problem, ...more] = withCode(validated.problems, 'not_run_again')
    expect(more).toEqual([])
    expect(problem).toMatchObject({ level: 'warning', line: 41, column: 11 })
    expect(problem?.message).toContain('repeatable: true')
  })

  test('with repeatable: true gets no not_run_again', async () => {
    const validated = validateDefinition(
      await changed(
        'project.yaml',
        '            run: npm test\n',
        '            run: npm test\n            repeatable: true\n',
      ),
    )
    expect(withCode(validated.problems, 'not_run_again')).toEqual([])
    expect(withCode(validated.problems, 'command_unchecked')).toHaveLength(3)
  })
})

describe('an environment', () => {
  const setup =
    '  - git clone "https://x-access-token:$GITHUB_TOKEN@github.com/acme/api.git" .\n  - npm ci\n'

  test('with secrets and setup commands is setup_secret, which names the secrets', async () => {
    const validated = validateDefinition(
      await changed(
        'environments/docker-node.yaml',
        'secrets: [GITHUB_TOKEN]',
        'secrets: [GITHUB_TOKEN, NPM_TOKEN]',
      ),
    )
    expect(withCode(validated.problems, 'setup_secret')).toEqual([
      {
        level: 'warning',
        code: 'setup_secret',
        file: 'environments/docker-node.yaml',
        path: '/secrets',
        line: 3,
        column: 1,
        message:
          'the setup commands get the secrets "GITHUB_TOKEN" and "NPM_TOKEN", and every run of this environment can read the values',
      },
    ])
  })

  test('with secrets and no setup commands gets no setup_secret, and its setup no command_unchecked', async () => {
    const validated = validateDefinition(
      await changed('environments/docker-node.yaml', `setup:\n${setup}`, ''),
    )
    expect(withCode(validated.problems, 'setup_secret')).toEqual([])
    expect(
      withCode(validated.problems, 'command_unchecked').map(
        ({ file, path }) => `${file} ${path}`,
      ),
    ).toEqual([
      `project.yaml ${check}/run`,
      'environments/docker-node.yaml /start',
    ])
  })

  test('whose setup and start commands were none of them read get no setup_secret and no command_unchecked', async () => {
    const files = await changed(
      'environments/docker-node.yaml',
      `setup:\n${setup}`,
      'setup:\n  - 3\n',
    )
    const environment = files['environments/docker-node.yaml'] ?? ''
    files['environments/docker-node.yaml'] = environment.replace(
      /start:\n(?: {2}- .*\n)+/u,
      'start:\n  - 4\n',
    )
    const validated = validateDefinition(files)
    expect(
      validated.problems
        .filter(({ level }) => level === 'error')
        .map(({ path }) => path),
    ).toEqual(['/setup/0', '/start/0'])
    expect(withCode(validated.problems, 'setup_secret')).toEqual([])
    expect(
      withCode(validated.problems, 'command_unchecked').map(
        ({ file, path }) => `${file} ${path}`,
      ),
    ).toEqual([`project.yaml ${check}/run`])
  })

  test('whose image is named by a tag is image_tag with the name', async () => {
    const validated = validateDefinition(await fixture('issue-to-pr'))
    expect(withCode(validated.problems, 'image_tag')).toMatchObject([
      {
        level: 'warning',
        file: 'environments/docker-node.yaml',
        path: '/image',
        line: 2,
        column: 1,
        message: 'the image "node:24" is named by a tag and not by a digest',
      },
    ])
  })

  test('whose image is named by a digest gets no image_tag', async () => {
    const validated = validateDefinition(
      await changed(
        'environments/docker-node.yaml',
        'image: node:24',
        `image: node:24@sha256:${'0a'.repeat(32)}`,
      ),
    )
    expect(withCode(validated.problems, 'image_tag')).toEqual([])
  })
})

describe('the names of the stored secrets', () => {
  // The example with a secret of the action stage `check` and one more of
  // the agent `builder`.
  const named = () =>
    changed(
      'project.yaml',
      '            run: npm test\n',
      '            run: npm test\n            secrets: [NPM_TOKEN]\n',
    ).then((files) => ({
      ...files,
      'agents/builder.md': (files['agents/builder.md'] ?? '').replace(
        'environment: docker-node\n',
        'environment: docker-node\nsecrets: [SENTRY_TOKEN]\n',
      ),
    }))

  test('give each place that names another secret secret_not_stored with the name', async () => {
    const validated = validateDefinition(await named(), {
      storedSecrets: ['NPM_TOKEN'],
    })
    const missing = withCode(validated.problems, 'secret_not_stored')
    expect(
      missing.map(({ level, file, path }) => `${level} ${file} ${path}`).sort(),
    ).toEqual([
      'warning agents/builder.md /harness/auth',
      'warning agents/builder.md /secrets/0',
      'warning agents/planner.md /harness/auth',
      'warning environments/docker-node.yaml /secrets/0',
    ])
    expect(
      missing.find(
        ({ file, path }) =>
          file === 'agents/builder.md' && path === '/secrets/0',
      )?.message,
    ).toBe('the deployment has not stored the secret "SENTRY_TOKEN"')
    expect(validated.ok).toBe(true)
  })

  test('give an action stage that names another secret secret_not_stored', async () => {
    const validated = validateDefinition(await named(), {
      storedSecrets: ['ANTHROPIC_API_KEY', 'GITHUB_TOKEN', 'SENTRY_TOKEN'],
    })
    expect(withCode(validated.problems, 'secret_not_stored')).toEqual([
      {
        level: 'warning',
        code: 'secret_not_stored',
        file: 'project.yaml',
        path: `${check}/secrets/0`,
        line: 44,
        column: 23,
        message: 'the deployment has not stored the secret "NPM_TOKEN"',
      },
    ])
  })
})

describe('a possible secret in env', () => {
  test('warns once at each variable, never copies its value and leaves with alone', async () => {
    const file = 'environments/docker-node.yaml'
    const validated = validateDefinition(
      await changed(
        'project.yaml',
        '            environment: docker-node\n',
        `            environment: docker-node
            env:
              GH: ' ghp_synthetic-action'
              CACHE_KEY: synthetic-cache
              TOKEN_URL: https://example.test
              EMPTY_SECRET: '  '
            with: { PLAN_TOKEN: task.results.plan.plan }
`,
        {
          [file]: `${(await fixture('issue-to-pr'))[file]}env:
  service_token: ghp_synthetic-overlap
  API_KEY: synthetic-name
`,
        },
      ),
    )
    expect(validated.ok).toBe(true)
    const found = withCode(validated.problems, 'secret_in_env')
    expect(found).toHaveLength(3)
    for (const [source, path, line, column, name] of [
      [file, '/env/service_token', 11, 3, 'service_token'],
      [file, '/env/API_KEY', 12, 3, 'API_KEY'],
      ['project.yaml', `${check}/env/GH`, 46, 15, 'GH'],
    ] as const) {
      expect(found).toContainEqual({
        level: 'warning',
        code: 'secret_in_env',
        file: source,
        path,
        line,
        column,
        message: `"${name}" may hold a secret. Name it under secrets: instead of putting its value in env.`,
      })
    }
    expect(JSON.stringify(validated.problems)).not.toContain('synthetic')
  })

  test('recognizes credential names and prefixes in an agent stage', async () => {
    const validated = validateDefinition(
      await changed(
        'project.yaml',
        '            agent: builder\n',
        `            agent: builder
            env:
              PASSWORD: synthetic
              app_Secret: synthetic
              SSH_PRIVATE_KEY: synthetic
              PAT: github_pat_synthetic
              AI: sk-synthetic
              BOT: xoxb-synthetic
              AWS: AKIAsynthetic
              PEM: |
                -----BEGIN RSA PRIVATE KEY-----
                synthetic
              PUBLIC: '-----BEGIN PUBLIC KEY-----'
              NOTOKEN: prefix-ghp_synthetic
              REGION: akiasynthetic
`,
      ),
    )
    expect(validated.ok).toBe(true)
    const found = withCode(validated.problems, 'secret_in_env')
    expect(found.map(({ path }) => path).sort()).toEqual(
      [
        'AI',
        'AWS',
        'BOT',
        'PASSWORD',
        'PAT',
        'PEM',
        'SSH_PRIVATE_KEY',
        'app_Secret',
      ].map((name) => `${stages}/build/loop/stages/implement/env/${name}`),
    )
  })
})

describe('a variable whose name starts with NIGEL_', () => {
  test('is nigel_variable in an environment and in with and env of a stage, and the definition stays valid', async () => {
    const validated = validateDefinition(
      await changed(
        'project.yaml',
        '            environment: docker-node\n',
        '            environment: docker-node\n            env: { NIGEL_STAGE: mine, LANG: en }\n            with: { NIGEL_PLAN: task.results.plan.plan }\n',
        {
          'environments/docker-node.yaml': `${(await fixture('issue-to-pr'))['environments/docker-node.yaml']}env:\n  NIGEL_TASK_ID: x\n  REGION: eu\n`,
        },
      ),
    )
    expect(validated.ok).toBe(true)
    const found = withCode(validated.problems, 'nigel_variable')
    expect(
      found.map(({ level, file, path }) => `${level} ${file} ${path}`).sort(),
    ).toEqual([
      'warning environments/docker-node.yaml /env/NIGEL_TASK_ID',
      `warning project.yaml ${check}/env/NIGEL_STAGE`,
      `warning project.yaml ${check}/with/NIGEL_PLAN`,
    ])
    expect(found[0]?.message).toContain('NIGEL_')
  })
})
