import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { Effect } from 'effect'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import * as suite from '../../src/cases/suite.ts'
import { runCli } from '../../src/cli/run.ts'
import { publishedSchemas } from '../../src/definition/json-schema.ts'

const valid = new Ajv2020().compile(publishedSchemas.case)

let dir: string
const example = {
  task: { title: 'Review' },
  expect: { path: ['review'], state: 'waiting', stage: 'review' },
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cli-'))
  await mkdir(join(dir, 'tests'))
  await writeFile(
    join(dir, 'project.yaml'),
    `schema: v1
name: editorial
process:
  start: review
  stages:
    review: { signal: {} }
    skipped:
      needs: review
      when: 'false'
      signal: {}
`,
  )
  await writeFile(join(dir, 'tests/a.yaml'), JSON.stringify(example))
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(dir, { recursive: true, force: true })
})

async function both(code: number, args = ['test', dir]) {
  const out: string[] = []
  const err: string[] = []
  const io = {
    stdout: (s: string) => out.push(s),
    stderr: (s: string) => err.push(s),
  }
  expect(await runCli(args, io)).toBe(code)
  const text = out.splice(0).join('\n')
  const errors = err.splice(0)
  expect(await runCli([...args, '--json'], io)).toBe(code)
  expect(out).toHaveLength(1)
  expect(out.join('')).not.toMatch(/[\n\u202e]/u)
  expect(err).toEqual(errors)
  return { text, errors, json: JSON.parse(out.join('')) }
}

test('an unanswered gate passes without a deployment', async () => {
  expect(valid(example)).toBe(true)
  const { text, json } = await both(0)
  expect(text).toBe('pass: a\n1 of 1 passed')
  expect(json).toMatchObject({
    ok: true,
    complete: true,
    problems: [],
    cases: [
      {
        name: 'a',
        actual: example.expect,
        expected: example.expect,
        problems: [],
      },
    ],
  })
}, 30000)

test('the command collects the first output and identifies the unused second map', async () => {
  await mkdir(join(dir, 'environments'))
  await writeFile(join(dir, 'environments/paper.yaml'), 'sandbox: notebook')
  await writeFile(
    join(dir, 'project.yaml'),
    `schema: v1
name: editorial
process:
  start: write
  stages:
    write:
      run: write
      environment: paper
      artifacts: [{ file: draft.md }]
`,
  )
  const script = {
    task: example.task,
    stages: { write: [{ exit_code: 0 }, { exit_code: 0 }] },
    outputs: { write: [{ 'draft.md': 'draft' }, { 'draft.md': 'unused' }] },
    expect: { path: ['write'], state: 'finished' },
  }
  expect(valid(script)).toBe(true)
  expect(valid({ ...script, outputs: { write: [{ 'draft.md': 1 }] } })).toBe(
    false,
  )
  await writeFile(join(dir, 'tests/a.yaml'), JSON.stringify(script))
  const { text, json } = await both(1)
  expect(json.cases[0]).toMatchObject({
    actual: script.expect,
    problems: [
      { kind: 'unused', stage: 'write', entry: 2 },
      { kind: 'unused_output', stage: 'write', entry: 2 },
    ],
  })
  expect(text).toContain('unused output: stage write entry 2')
}, 30000)

test('a stall reports the observed state, stage and last progress event', async () => {
  const actual = { path: ['review'], state: 'open', stage: 'review' } as const
  vi.spyOn(suite, 'runSuite').mockReturnValue(
    Effect.succeed({
      complete: true,
      cases: [
        {
          name: 'a',
          actual,
          expected: { ...example.expect, state: 'waiting' },
          problems: [
            { kind: 'stall', event: 'stage.entered' },
            { kind: 'state' },
          ],
        },
      ],
    }),
  )
  const { text, json } = await both(1)
  expect(json.cases[0].actual).toEqual(actual)
  expect(json.cases[0].problems[0]).toEqual({
    kind: 'stall',
    event: 'stage.entered',
  })
  expect(text).toContain(
    'stall: state open, stage review, last event stage.entered',
  )
})

test('the editor accepts terminal failures and refuses retries', () => {
  const failure = (reason: string) => ({
    task: example.task,
    stages: { write: [reason] },
    expect: {
      path: ['write'],
      state: 'needs_decision',
      stage: 'write',
      reason: `run_failed:${reason}`,
    },
  })
  expect(valid(failure('timeout'))).toBe(true)
  expect(valid(failure('could_not_run'))).toBe(false)
  expect(
    valid({ ...example, expect: failure('reported_could_not_run').expect }),
  ).toBe(false)
})

test('a late invalid case prevents execution and preserves safe diagnostics', async () => {
  expect(valid({ ...example, stagez: {} })).toBe(false)
  expect(
    valid({ ...example, gates: { review: { payload: {}, extra: 1 } } }),
  ).toBe(false)
  expect(valid({ ...example, expect: { state: 'waiting', path: [] } })).toBe(
    false,
  )
  await writeFile(
    join(dir, 'tests/z.yaml'),
    JSON.stringify({ ...example, stagez: {}, 'bad\u202e': true }),
  )
  const { text, json } = await both(1)
  expect(json).toMatchObject({
    ok: false,
    cases: [],
    problems: [
      {
        file: 'tests/z.yaml',
        path: '/stagez',
        line: 1,
        hint: 'Did you mean "stages"?',
      },
      { path: '/bad\u202e' },
    ],
  })
  expect(text).toContain('error: tests/z.yaml:/stagez:')
  expect(text).toContain('Did you mean "stages"?')
  expect(text).toContain('bad�')
  expect(text).toContain(
    ` [${json.problems[0].code}, line 1, column ${json.problems[0].column}]`,
  )
})

test('even a skipped gate rejects unsupported answers before any case runs', async () => {
  const bad = { ...example, gates: { skipped: { payload: {}, retry: true } } }
  expect(valid(bad)).toBe(false)
  await writeFile(join(dir, 'tests/z.yaml'), JSON.stringify(bad))
  const { json, text } = await both(1)
  expect(json.cases).toEqual([])
  expect(text).toContain('tests/z.yaml:/gates/skipped/retry:')
})

test('only the nearest repository can supply linked definition files', async () => {
  const nested = join(dir, 'nested')
  await mkdir(nested)
  await mkdir(join(nested, 'tests'))
  await symlink('../project.yaml', join(nested, 'project.yaml'))
  await writeFile(join(dir, '.git'), '')
  const read = () => both(1, ['test', nested])
  expect((await read()).text).not.toContain('link_outside')
  await mkdir(join(nested, '.git'))
  expect((await read()).text).toContain('[link_outside]')
})

test('usage errors name the command on stderr', async () => {
  for (const args of [
    ['test'],
    ['test', '--unknown'],
    ['test', dir, dir],
    ['other', dir],
  ]) {
    const { errors, json } = await both(2, args)
    expect(errors).toEqual(['usage: nigel test <dir> [--json]'])
    expect(json.error.code).toBe('usage')
  }
})

test('a path ending early reports each difference and leaves the next case visible', async () => {
  await writeFile(join(dir, 'tests/b.yaml'), JSON.stringify(example))
  await writeFile(
    join(dir, 'tests/a.yaml'),
    JSON.stringify({
      ...example,
      gates: { review: [{ payload: {} }, { payload: {} }] },
      expect: {
        path: ['review', 'review'],
        state: 'needs_decision',
        stage: 'review',
        reason: 'not_passed',
      },
    }),
  )
  const { text, json } = await both(1)
  expect(json).toMatchObject({
    ok: false,
    complete: true,
    passed: 1,
    total: 2,
    cases: [
      {
        name: 'a',
        actual: { path: ['review'], state: 'finished' },
        problems: [
          { kind: 'path', position: 2 },
          { kind: 'state' },
          { kind: 'stage' },
          { kind: 'reason' },
          { kind: 'unused', gate: 'review', opening: 2 },
        ],
      },
      { name: 'b', problems: [] },
    ],
  })
  expect(text.split('\n')).toEqual([
    'fail: a',
    '  path differs at entry 2',
    '  expected: [review, review]',
    '  actual: [review]',
    '  state: expected needs_decision, actual finished',
    '  stage: expected review, actual (none)',
    '  reason: expected not_passed, actual (none)',
    '  unused: gate review opening 2',
    'pass: b',
    '1 of 2 passed',
  ])
}, 30000)

test.each([true, false])(
  'Ctrl-C reports an incomplete suite after cleanup (json: %s)',
  async (json) => {
    const temp = join(dir, 'temp')
    await mkdir(temp)
    const child = spawn(
      process.execPath,
      ['bin/nigel.mjs', 'test', dir, ...(json ? ['--json'] : [])],
      {
        cwd: new URL('../../', import.meta.url),
        env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: temp },
        timeout: 15000,
        killSignal: 'SIGKILL',
      },
    )
    let out = ''
    let err = ''
    child.stdout.on('data', (chunk) => {
      out += chunk
    })
    child.stderr.on('data', (chunk) => {
      err += chunk
    })
    const closed = once(child, 'close')
    while (child.exitCode === null && child.signalCode === null) {
      if (
        (await readdir(temp)).some((name) => name.startsWith('nigel-suite-'))
      ) {
        child.kill('SIGINT')
        break
      }
      await setTimeout(10)
    }
    expect((await closed)[0], err).toBe(1)
    expect(err).toBe('error: incomplete suite: interrupted\n')
    if (json)
      expect(JSON.parse(out)).toMatchObject({
        ok: false,
        complete: false,
        error: 'interrupted',
        cases: [],
        total: 1,
        passed: 0,
      })
    else expect(out).toBe('0 of 1 passed\n')
    expect(await readdir(temp)).toEqual([])
  },
  20000,
)
