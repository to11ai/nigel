import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { Dirent } from 'node:fs'
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { setTimeout } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { Effect } from 'effect'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import * as suite from '../../src/cases/suite.ts'
import { type CliIo, runCli } from '../../src/cli/run.ts'
import { publishedSchemas } from '../../src/definition/json-schema.ts'
import type { ToolEvidence } from '../../src/definition/working-tools.ts'
import * as guard from '../../src/sandbox/process-guard.mjs'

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
    dataDir: () => dir,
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

test('validate reports the project and gates without reading cases', async () => {
  await writeFile(join(dir, 'tests/a.yaml'), 'broken: [')
  const { text, json } = await both(0, ['validate', dir, '-v'])
  expect(text).toContain('editorial')
  expect(text).toContain('2 stages, 0 agents, 0 actions, 2 gates')
  expect(text).toContain('review, skipped')
  expect(json).toMatchObject({
    ok: true,
    project: 'editorial',
    problems: [],
    counts: {
      errors: 0,
      warnings: 0,
      unchecked: 0,
      stages: 2,
      agents: 0,
      actions: 0,
      gates: 2,
    },
    stages: ['review', 'skipped'],
  })
})

test('validate groups findings only at a terminal and keeps strict severities', async () => {
  await mkdir(join(dir, 'environments'))
  await writeFile(
    join(dir, 'environments/paper.yaml'),
    'sandbox: notebook\nimage: node:24',
  )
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
`,
  )
  const args = ['validate', dir]
  const normal = await both(0, args)
  const strict = await both(1, [...args, '--strict'])
  expect(strict.json.problems).toEqual(normal.json.problems)
  expect(strict.json.counts).toMatchObject({
    errors: 0,
    warnings: 2,
    unchecked: 1,
  })
  expect(strict.json.problems).toContainEqual(
    expect.objectContaining({
      level: 'unchecked',
      code: 'command_unchecked',
      file: 'project.yaml',
      path: '/process/stages/write/run',
      line: 7,
      column: 7,
    }),
  )
  expect(normal.text).toMatch(
    /warning: project.yaml:.*Write repeatable: true.*not_run_again/,
  )
  expect(normal.text).toMatch(
    /unchecked: project.yaml:.*command_unchecked, line 7, column 7/,
  )
  expect((await invoke(args, { tty: true, ci: true, columns: 18 })).text).toBe(
    normal.text,
  )
  const terminal = await invoke(args, {
    tty: true,
    noColor: true,
    columns: 120,
  })
  expect(terminal.text.match(/project.yaml/g)).toHaveLength(1)
  expect(terminal.text).toContain('environments/paper.yaml')
  expect(terminal.text).toContain('  │ unchecked: /process/stages/write/run')
})

test('validate identifies a failed secret listing without blaming the definition', async () => {
  const dataDir = () => join(dir, 'data')
  await symlink('data', dataDir())
  const result = await invoke(['validate', dir], { dataDir })
  expect(result).toMatchObject({ code: 1, text: '' })
  expect(result.error).toContain('Cannot list stored secret names')
  expect(result.error).not.toContain('Cannot read definition')
  const json = await invoke(['validate', dir, '--json'], { dataDir })
  expect(json).toMatchObject({ code: 1, error: '' })
  expect(JSON.parse(json.text).error).toContain(
    'Check access to the data folder',
  )
  expect(JSON.stringify([result, json])).not.toContain(dataDir())

  const missing = await invoke(['validate', join(dir, 'missing')], { dataDir })
  expect(missing).toMatchObject({ code: 1, text: '' })
  expect(missing.error).toContain('Cannot read definition')
  expect(missing.error).not.toContain('stored secret names')
})

async function reviewer(policy: string, provider = 'local') {
  await mkdir(join(dir, 'environments'), { recursive: true })
  await writeFile(join(dir, 'environments/paper.yaml'), `sandbox: ${provider}`)
  await mkdir(join(dir, 'agents'), { recursive: true })
  await writeFile(
    join(dir, 'agents/editor.md'),
    `---
harness: { type: notebook, model: private-model, auth: PRESENT }
environment: paper
${policy ? `capabilities: ${policy}` : ''}
---
private-instructions
`,
  )
}

test('validate distinguishes the adapter baseline from an empty or files-only request without proof', async () => {
  for (const [policy, request, files] of [
    ['', 'baseline', undefined],
    ['{}', {}, 'none'],
    ['{ files: read }', { files: 'read' }, 'read'],
  ] as const) {
    await reviewer(policy)
    const result = await both(0, ['validate', dir])
    expect(result.json.capabilities.editor).toMatchObject({
      request,
      defaults: files
        ? { files, shell: false, web: 'none', delegation: 'off' }
        : { delegation: 'auto' },
      delegation: false,
      effective: null,
      enforcement: null,
    })
    expect(result.text).toContain('Effective: not checked')
    if (files === 'read')
      expect(result.text).toContain(
        'Requested operations: file read, file listing, file search',
      )
    expect(result.text).toContain('delegation off')
    expect(JSON.stringify(result)).not.toContain('private-')
  }
})

const proof: ToolEvidence = {
  harness: 'notebook',
  model: 'private-model',
  provider: 'local',
  placement: 'inside',
  environment: 'paper',
  baseline: { files: 'write', shell: true, web: 'none' },
  demonstrated: [
    ['file read', 'file listing', 'file search'],
    ['file write'],
    ['shell'],
  ],
  prevented: ['file write', 'shell', 'web search', 'web fetch'],
  services: [{ name: 'publisher', operations: ['file write'] }],
}

test('validate keeps readable policies without treating a malformed policy as the baseline', async () => {
  await reviewer('{ files: read }')
  await writeFile(
    join(dir, 'agents/broken.md'),
    `---
harness: { type: notebook, model: private-model, auth: PRESENT }
environment: paper
capabilities: { files: invalid }
---
Review.
`,
  )
  const workingTools = new Map([
    ['editor', proof],
    ['broken', proof],
  ])
  for (const options of [{}, { workingTools }]) {
    const result = await invoke(['validate', dir, '--json'], options)
    expect(result.code).toBe(1)
    const { capabilities } = JSON.parse(result.text)
    expect(Object.keys(capabilities)).toEqual(['editor'])
    expect(capabilities.editor.effective).toEqual(
      options.workingTools
        ? ['file read', 'file listing', 'file search']
        : null,
    )
  }
})

test('validate explains alternative routes offline and withholds a refused menu', async () => {
  const start = vi.spyOn(guard, 'startProcess').mockImplementation(() => {
    throw Error('unexpected launch')
  })
  const call = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(Error('unexpected request'))
  const workingTools = new Map([['editor', proof]])
  for (const mode of ['report', 'required']) {
    await reviewer(`{ files: read, shell: true, enforcement: ${mode} }`)
    const args = ['validate', dir]
    const result = await invoke(args, { workingTools })
    const json = await invoke([...args, '--json'], { workingTools })
    expect(result.code).toBe(mode === 'report' ? 0 : 1)
    expect(json.code).toBe(result.code)
    expect(result.text).toContain('file write via shell, service "publisher"')
    expect(result.text).toContain('Choose an environment')
    expect(result.text + json.text).not.toContain('private-')
    const { capabilities, problems } = JSON.parse(json.text)
    expect(problems).toMatchObject([
      {
        code: 'enforcement_gap',
        level: mode === 'report' ? 'warning' : 'error',
      },
    ])
    expect(capabilities.editor.effective).toEqual(
      mode === 'report'
        ? ['file read', 'file listing', 'file search', 'shell']
        : null,
    )
    expect(capabilities.editor.enforcement.enforced).toEqual([])
  }
  expect(start).not.toHaveBeenCalled()
  expect(call).not.toHaveBeenCalled()
})

test('validate shows the qualified baseline, an empty menu and a proven file restriction', async () => {
  const workingTools = new Map([
    ['editor', { ...proof, provider: 'isolated', services: [] }],
  ])
  for (const [policy, operations] of [
    ['', ['file read', 'file listing', 'file search', 'file write', 'shell']],
    ['{}', []],
    [
      '{ files: read, enforcement: required }',
      ['file read', 'file listing', 'file search'],
    ],
  ] as const) {
    await reviewer(policy, 'isolated')
    const args = ['validate', dir]
    const output = await invoke(args, { workingTools })
    expect(output.code).toBe(0)
    expect(output.text).toContain(
      `Effective: ${operations.join(', ') || 'none'}; delegation off`,
    )
    if (policy)
      expect(output.text).toContain(
        'Blocked by isolated in paper (inside): file write',
      )
    const json = await invoke([...args, '--json'], { workingTools })
    expect(JSON.parse(json.text).capabilities.editor).toMatchObject({
      requested: operations,
      effective: operations,
      unavailable: [],
    })
  }
})

test('validate refuses file search bundled with shell and discards mismatched proof', async () => {
  await reviewer('{ files: read }')
  const workingTools = new Map<string, ToolEvidence>([
    [
      'editor',
      {
        ...proof,
        demonstrated: [
          ['file read', 'file listing'],
          ['file search', 'shell'],
        ],
      },
    ],
  ])
  const args = ['validate', dir, '--json']
  const refused = await invoke(args, { workingTools })
  expect(refused.code).toBe(1)
  expect(JSON.parse(refused.text).capabilities.editor).toMatchObject({
    unavailable: ['file search'],
    effective: null,
  })
  expect(refused.text).toContain('operation_unavailable')
  workingTools.set('editor', { ...proof, model: 'other' })
  const mismatch = await invoke(args, { workingTools })
  expect(mismatch.code).toBe(1)
  expect(mismatch.text).toContain('tool_evidence_missing')
  expect(mismatch.text).not.toMatch(/private-|publisher/)
})

test('validate checks only stored names and strict rejects a warning alone', async () => {
  await mkdir(join(dir, 'environments'))
  await writeFile(join(dir, 'environments/paper.yaml'), 'sandbox: notebook')
  await mkdir(join(dir, 'secrets'))
  await mkdir(join(dir, 'agents'))
  await writeFile(join(dir, 'secrets/PRESENT'), 'private-value')
  await symlink('PRESENT', join(dir, 'secrets/ABSENT'))
  const isFile = Dirent.prototype.isFile
  vi.spyOn(Dirent.prototype, 'isFile').mockImplementation(function (
    this: Dirent,
  ) {
    return this.name === 'ABSENT' || isFile.call(this)
  })
  await writeFile(
    join(dir, 'agents/editor.md'),
    `---
harness: { type: notebook, auth: PRESENT }
environment: paper
secrets: [ABSENT]
---
Edit.
`,
  )
  const normal = await both(0, ['validate', dir, '--verbose'])
  expect(normal.text).toContain('Harnesses: notebook')
  expect(JSON.stringify(normal)).not.toContain('private-value')
  expect(normal.json.problems).toEqual([
    expect.objectContaining({
      code: 'secret_not_stored',
      level: 'warning',
      message: expect.stringContaining('ABSENT'),
    }),
  ])
  const strict = await both(1, ['validate', dir, '--strict'])
  expect(strict.json.problems).toEqual(normal.json.problems)
  const args = ['validate', dir, '--strict', '--json']
  const omitted = await invoke(args)
  expect(omitted.code).toBe(0)
  expect(JSON.parse(omitted.text).problems).toEqual([])
  const empty = await invoke(args, { dataDir: () => join(dir, 'empty') })
  expect(empty.code).toBe(1)
  expect(JSON.parse(empty.text).problems).toEqual([
    expect.objectContaining({
      code: 'secret_not_stored',
      path: '/harness/auth',
    }),
    expect.objectContaining({ code: 'secret_not_stored', path: '/secrets/0' }),
  ])
})

test('strict rejects an unchecked command alone and reports repeatability', async () => {
  await mkdir(join(dir, 'environments'))
  await writeFile(join(dir, 'environments/paper.yaml'), 'sandbox: notebook')
  await writeFile(
    join(dir, 'project.yaml'),
    `schema: v1
name: editorial
process:
  start: write
  stages:
    write: {run: write, environment: paper, repeatable: true}
`,
  )
  const normal = await both(0, ['validate', dir, '-v'])
  expect(normal.text).toContain('write: repeatable')
  expect(normal.json.actions).toEqual([{ name: 'write', repeatable: true }])
  const strict = await both(1, ['validate', dir, '--strict'])
  expect(strict.json.counts).toMatchObject({
    errors: 0,
    warnings: 0,
    unchecked: 1,
  })
  expect(strict.json.problems).toEqual(normal.json.problems)
})

test('validate uses the selected directory or its enclosing repository as link root', async () => {
  const child = join(dir, 'child')
  await mkdir(child)
  expect((await both(1, ['validate', child])).text).toContain('project_missing')
  await symlink('../project.yaml', join(child, 'project.yaml'))
  const refused = await both(1, ['validate', child])
  expect(refused.json.problems[0].code).toBe('link_outside')
  expect(refused.json.counts.errors).toBe(1)
  await mkdir(join(dir, '.git'))
  expect((await both(0, ['validate', child, '--strict'])).json.project).toBe(
    'editorial',
  )
})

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

test('a bad final task path prevents even the first task from starting', async () => {
  const run = vi.spyOn(suite, 'runSuite')
  const files = { 'brief.txt': 'Write.', '../escape': 'No.' }
  await writeFile(
    join(dir, 'tests/z.yaml'),
    JSON.stringify({ ...example, task: { ...example.task, files } }),
  )
  const { json } = await both(1)
  expect(run).not.toHaveBeenCalled()
  expect(json).toMatchObject({
    cases: [],
    problems: [
      {
        file: 'tests/z.yaml',
        code: 'file_path',
        path: '/task/files/..~1escape',
      },
    ],
  })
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

async function invoke(args: string[], options: Partial<CliIo> = {}) {
  const out: string[] = []
  const err: string[] = []
  const code = await runCli(args, {
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    ...options,
  })
  return { code, text: out.join('\n'), error: err.join('\n') }
}

async function applyServer(reply: unknown, status = 200) {
  const requests: unknown[] = []
  const server = createServer(async (req, res) => {
    requests.push([
      req.method,
      req.url,
      req.headers.authorization,
      JSON.parse(await text(req)),
    ])
    if (!reply) return res.destroy()
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(reply))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('No port')
  return {
    env: {
      NIGEL_URL: `http://127.0.0.1:${address.port}`,
      NIGEL_TOKEN: 'local-control',
    },
    requests,
    [Symbol.asyncDispose]: () => server[Symbol.asyncDispose](),
  }
}

test.each([false, true])(
  'interrupting apply during local validation sends nothing (json: %s)',
  async (json) => {
    const stop = new AbortController()
    await using api = await applyServer(null)
    const result = await invoke(['apply', dir, ...(json ? ['--json'] : [])], {
      env: api.env,
      signal: stop.signal,
      dataDir: () => {
        stop.abort('SIGINT')
        return dir
      },
    })
    expect(result.code).toBe(130)
    if (json) expect(JSON.parse(result.text).error.code).toBe('interrupted')
    else expect(result.error).toContain('[interrupted]')
    expect(api.requests).toEqual([])
  },
)

test.each([false, true])(
  'interrupting apply reports uncertainty only after dispatch (sent: %s)',
  async (sent) => {
    const stop = new AbortController()
    await using server = createServer()
    let bodies = 0
    server.on('checkContinue', (req, res) => {
      req.on('end', () => {
        bodies++
        stop.abort('SIGINT')
      })
      req.resume()
      if (sent) res.writeContinue()
      else stop.abort('SIGINT')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('No port')
    const result = await invoke(['apply', dir, '--json'], {
      env: {
        NIGEL_URL: `http://127.0.0.1:${address.port}`,
        NIGEL_TOKEN: 'local-control',
      },
      signal: stop.signal,
    })
    expect(bodies).toBe(sent ? 1 : 0)
    expect(result.code).toBe(130)
    expect(JSON.parse(result.text).error.code).toBe(
      sent ? 'outcome_unknown' : 'interrupted',
    )
  },
)

const project = 'prj_01m904g9m0fparxt416r4hcvvb'
test.each([
  [undefined, true, undefined, 'Created editorial'],
  ['editorial', false, undefined, 'Updated editorial'],
  [project, false, 'acme', 'Renamed acme to editorial'],
] as const)(
  'apply reports %s from the committed snapshot without reading cases',
  async (target, created, renamedFrom, outcome) => {
    await writeFile(join(dir, 'tests/a.yaml'), 'broken: [')
    const changed = renamedFrom
      ? ['project.yaml', 'skills/docs/old.md']
      : created
        ? ['project.yaml']
        : []
    const problems = [
      {
        level: 'warning',
        path: '/',
        code: 'tokens_not_enforced',
        message: 'Limit unchecked',
      },
    ]
    const reply = {
      project,
      name: 'editorial',
      created,
      version: created ? 1 : 12,
      changed,
      problems,
    }
    await using api = await applyServer({ ...reply, renamed_from: renamedFrom })
    const args = ['apply', dir, ...(target ? ['--project', target] : [])]
    const result = await invoke(args, {
      env: api.env,
      tty: true,
      ascii: true,
      noColor: true,
    })
    expect(result).toMatchObject({ code: 0, error: '' })
    expect(result.text.split('\n')[0]).toContain(`OK ${outcome}`)
    expect(result.text).toContain(`version ${reply.version}`)
    if (created || renamedFrom) expect(result.text).toContain(project)
    for (const path of changed) expect(result.text).toContain(path)
    if (!changed.length) expect(result.text).toContain('No files changed')
    expect(result.text).toContain('tokens_not_enforced')
    const json = await invoke([...args, '--json'], { env: api.env })
    expect(json).toMatchObject({ code: 0, error: '' })
    expect(JSON.parse(json.text)).toEqual({ ...reply, renamedFrom })
    const request = [
      'POST',
      '/definitions',
      'Bearer local-control',
      {
        project: target,
        files: { 'project.yaml': expect.stringContaining('name: editorial') },
      },
    ]
    expect(api.requests).toEqual([request, request])
  },
)

test('apply checks usage and the local definition before sending anything', async () => {
  await using api = await applyServer(null)
  const env = api.env
  expect((await invoke(['--project', 'apply', dir], { env })).code).toBe(2)
  for (const flags of [
    ['--project'],
    ['--project', ''],
    ['--project', 'one', '--project', 'two'],
    ['--yes'],
  ]) {
    const result = await invoke(['apply', dir, ...flags, '--json'], { env })
    expect(result.code).toBe(2)
    expect(JSON.parse(result.text).error.code).toBe('usage')
  }
  await writeFile(join(dir, 'project.yaml'), 'broken: [')
  const invalid = await invoke(['apply', dir, '--json'], { env })
  expect(invalid.code).toBe(1)
  expect(JSON.parse(invalid.text).problems[0].level).toBe('error')
  expect(api.requests).toEqual([])
})

test('apply retains local warnings and server diagnostics on refusal', async () => {
  await mkdir(join(dir, 'environments'))
  await writeFile(join(dir, 'environments/paper.yaml'), 'sandbox: notebook')
  await mkdir(join(dir, 'agents'))
  await writeFile(
    join(dir, 'agents/editor.md'),
    '---\nharness: { type: notebook, auth: ABSENT }\nenvironment: paper\n---\nEdit.',
  )
  const problem = {
    level: 'error',
    code: 'name_taken',
    message: 'Name in use',
    path: '/name',
  }
  await using api = await applyServer(
    {
      error: {
        code: 'invalid_definition',
        message: 'Invalid definition.',
        problems: [problem],
      },
    },
    422,
  )
  const io = { env: api.env, dataDir: () => dir }
  const result = await invoke(['apply', dir, '--json'], io)
  expect(JSON.parse(result.text).error.problems).toEqual([
    problem,
    expect.objectContaining({ code: 'secret_not_stored' }),
  ])
  const human = await invoke(['apply', dir], io)
  expect(human.error).toContain('name_taken')
  expect(human.error).toContain('secret_not_stored')
})

test.each([200, 422])(
  'apply redacts the configured token throughout a %s reply',
  async (status) => {
    const token = 'local_control'
    const problems = [
      {
        level: status === 200 ? 'warning' : 'error',
        code: 'example',
        file: `${token}.yaml`,
        path: `/${token}`,
        message: `Bearer ${token}`,
        hint: `Check ${token}`,
      },
    ]
    await using api = await applyServer(
      status === 200
        ? {
            project,
            name: token,
            created: false,
            renamed_from: token,
            version: 2,
            changed: [`skills/${token}`],
            problems,
          }
        : {
            error: {
              code: 'invalid_definition',
              message: 'Invalid definition.',
              field: token,
              problems,
            },
          },
      status,
    )
    await writeFile(join(dir, 'token'), `${token}\n`)
    const env = { NIGEL_URL: api.env.NIGEL_URL, NIGEL_DATA: dir }
    const human = await invoke(['apply', dir], { env })
    const json = await invoke(['apply', dir, '--json'], { env })
    expect(human.code).toBe(status === 200 ? 0 : 1)
    expect(json.code).toBe(human.code)
    expect(human.text + human.error + json.text + json.error).not.toContain(
      token,
    )
    const value = JSON.parse(json.text)
    expect((value.error ?? value).problems[0].hint).toBe('Check [redacted]')
    expect(human.text + human.error).toContain('Bearer [redacted]')
  },
)

test('apply identifies unavailable writes without echoing server credentials', async () => {
  await using api = await applyServer(
    { error: { code: 'unavailable', message: 'Bearer local-control' } },
    503,
  )
  const result = await invoke(['apply', dir, '--json'], { env: api.env })
  expect(result.code).toBe(1)
  expect(JSON.parse(result.text).error.code).toBe('unavailable')
  expect(result.text).not.toContain('local-control')
})

test.each([false, true])(
  'apply distinguishes a refusal from a lost reply without resending (json: %s)',
  async (json) => {
    const args = [
      'apply',
      dir,
      '--project',
      project,
      ...(json ? ['--json'] : []),
    ]
    const error = {
      code: 'not_found',
      field: 'project',
      message: 'Project not found.',
    }
    await using refused = await applyServer({ error }, 404)
    const failure = await invoke(args, { env: refused.env })
    expect(failure.code).toBe(1)
    if (json) expect(JSON.parse(failure.text).error).toEqual(error)
    else expect(failure.error).toContain('Project not found.')
    expect(refused.requests).toHaveLength(1)
    await using lost = await applyServer(null)
    const unknown = await invoke(args, { env: lost.env })
    expect(unknown.code).toBe(1)
    expect(json ? unknown.error : unknown.text).toBe('')
    if (json)
      expect(JSON.parse(unknown.text).error.code).toBe('outcome_unknown')
    expect(unknown.text + unknown.error).toMatch(/check.*version.*before/i)
    expect(lost.requests).toHaveLength(1)
  },
)

test('verify explains saved heads offline and rejects malformed evidence before connecting', async () => {
  const args = ['task', 'verify']
  const env = { NIGEL_URL: 'invalid' }
  const help = await invoke([...args, '--help', '--json'], { env })
  expect(help.code).toBe(0)
  expect(JSON.parse(help.text).options).toContainEqual(
    expect.objectContaining({
      name: '--head',
      repeatable: false,
      default: null,
    }),
  )
  const hash = 'a'.repeat(64)
  for (const value of [
    '',
    hash,
    `:${hash}`,
    'a:b:',
    `a:b:${hash.slice(1)}`,
    `a:b:${hash}a`,
    `a:b:z${hash.slice(1)}`,
  ]) {
    const command = [...args, 'api#42', '--head', value]
    const text = await invoke(command, { env })
    expect(text.code).toBe(2)
    expect(text.error).toContain('Usage: nigel task verify')
    expect(text.text).toBe('')
    const json = await invoke([...command, '--json'], { env })
    expect(json.code).toBe(2)
    expect(JSON.parse(json.text).error.code).toBe('usage')
    expect(json.error).toBe('')
  }
})

test('real actions reject gates and incomplete suites before dispatch', async () => {
  const start = vi.spyOn(suite, 'runSuite')
  const args = ['test', dir, '--real-actions']
  const gates = await both(1, args)
  expect(gates.text).toContain('only action stages')
  await mkdir(join(dir, 'environments'))
  await writeFile(join(dir, 'environments/desk.yaml'), 'sandbox: local\n')
  await writeFile(
    join(dir, 'project.yaml'),
    `schema: v1
name: notes
process:
  start: copy
  stages:
    copy: { environment: desk, run: 'exit 1' }
`,
  )
  const task = {
    task: { title: 'Copy' },
    expect: { path: ['copy'], state: 'finished' },
  }
  await writeFile(
    join(dir, 'tests/a.yaml'),
    JSON.stringify({ ...task, stages: { copy: [{ exit_code: 0 }] } }),
  )
  await writeFile(join(dir, 'tests/b.yaml'), JSON.stringify(task))
  expect((await both(1, args)).json.problems).toContainEqual(
    expect.objectContaining({ code: 'case_action', file: 'tests/b.yaml' }),
  )
  expect(start).not.toHaveBeenCalled()
})

test('an incomplete suite quotes the reason without printing a stack trace', async () => {
  const error =
    'Case review cleanup timed out\u001b\n    at cleanup (suite.ts:1:2)'
  vi.spyOn(suite, 'runSuite').mockReturnValue(
    Effect.succeed({ complete: false, cases: [], error }),
  )
  const result = await invoke(['test', dir])
  expect(result.code).toBe(1)
  expect(result.error).toContain('\n  │ Case review cleanup timed out�')
  expect(result.error).not.toContain('at cleanup')
  expect(
    JSON.parse((await invoke(['test', dir, '--json'])).text),
  ).toMatchObject({ code: 'failed', error })
})

test('a late abort cannot replace a suite failure', async () => {
  const stop = new AbortController()
  vi.spyOn(suite, 'runSuite').mockReturnValue(
    Effect.sync(() => {
      const result = {
        complete: false as const,
        cases: [],
        error: 'Cleanup failed',
      }
      stop.abort()
      return result
    }),
  )
  const result = await invoke(['test', dir], { signal: stop.signal })
  expect(result.code).toBe(1)
  expect(result.error).toContain('Cleanup failed')
})

test('bare root, help and version discover only installed commands offline', async () => {
  const root = await invoke([])
  expect(root.code).toBe(0)
  expect(root.text).toContain('nigel test')
  expect(root.text).toContain('task')
  expect(root.text).toContain('validate')
  expect(await invoke(['--help'])).toEqual(root)
  const version = await invoke(['test', '-V'])
  expect(version.code).toBe(0)
  expect(root.text).toContain(version.text)
  expect(JSON.parse((await invoke(['--json', '--version'])).text)).toEqual({
    name: 'nigel',
    version: version.text.split(' ')[1],
  })
  const help = await invoke(['-h', 'test'])
  const data = JSON.parse((await invoke(['test', '--help', '--json'])).text)
  expect(data).toMatchObject({
    command: 'nigel test',
    arguments: [
      { name: 'dir', type: 'directory', default: '.nigel', required: false },
    ],
    requiredTogether: [],
    examples: ['nigel test', 'nigel test ./example'],
  })
  expect(data.options[0]).toMatchObject({
    name: '--help',
    aliases: ['-h'],
    type: 'boolean',
    repeatable: false,
    default: false,
  })
  for (const fact of [
    data.usage,
    ...data.examples,
    '.nigel',
    '-V',
    '--no-color',
    'once',
  ])
    expect(help.text).toContain(fact)
})

test.each([
  [['test', '--jsn'], '--json'],
  [['tes'], 'Did you mean "test"?'],
  [['test', 'one', 'two'], 'Too many'],
  [['-h', 'test', '--help'], 'Repeated'],
  [['--version', '-V'], 'Repeated'],
  [['test', '--quiet'], 'Unknown'],
  [['--no-color', '--no-color'], 'Repeated'],
  [['test', '--json=true'], 'Unknown'],
  [['test', '-v'], 'Unknown'],
  [['validate', '-v', '--verbose'], 'Repeated'],
  [['validate', '--strct'], '--strict'],
] as const)(
  'usage gives local syntax and example for %j',
  async (args, reason) => {
    const result = await invoke([...args])
    expect(result.code).toBe(2)
    expect(result.error).toContain(reason)
    expect(result.error).toContain(
      args.some((a) => a === 'test') ? 'Usage: nigel test' : 'Usage: nigel ',
    )
    expect(result.error).toContain('Example: nigel')
    const json = await invoke([...args, '--json'])
    expect(json).toMatchObject({ code: 2, error: '' })
    expect(JSON.parse(json.text).error).toMatchObject({
      code: 'usage',
      message: expect.stringContaining(reason),
    })
  },
)

test('the executable can show help without a home directory', () => {
  const executable = fileURLToPath(
    new URL('../../bin/nigel.mjs', import.meta.url),
  )
  const preload = `import os from 'node:os'
    import { syncBuiltinESMExports } from 'node:module'
    os.homedir = () => { throw new Error('no home') }
    syncBuiltinESMExports()`
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      `data:text/javascript,${encodeURIComponent(preload)}`,
      executable,
      'validate',
      '--help',
    ],
    {
      env: { PATH: process.env.PATH },
      encoding: 'utf8',
      timeout: 15000,
    },
  )
  expect(result).toMatchObject({
    status: 0,
    stderr: '',
    stdout: expect.stringContaining('Usage: nigel validate'),
  })
}, 20000)

test('the executable ignores broken configuration and never inherits a parent definition', async () => {
  const executable = fileURLToPath(
    new URL('../../bin/nigel.mjs', import.meta.url),
  )
  const cwd = join(dir, 'child')
  await mkdir(cwd)
  await symlink(dir, join(dir, '.nigel'))
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [executable, ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 15000,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        CI: 'true',
        NIGEL_URL: 'invalid',
        NIGEL_DATA: join(dir, 'project.yaml'),
      },
    })
  expect(run('--version')).toMatchObject({ status: 0, stderr: '' })
  const root = run('--json')
  expect(root.status).toBe(0)
  expect(
    JSON.parse(root.stdout).commands.map((c: { name: string }) => c.name),
  ).toEqual(['validate', 'test', 'up', 'apply', 'task'])
  expect(run('test').status).toBe(1)
  expect(run('validate').status).toBe(1)
  await symlink(dir, join(cwd, '.nigel'))
  expect(run('validate', '--json')).toMatchObject({
    status: 0,
    stdout: expect.stringContaining('editorial'),
    stderr: '',
  })
  const local = run('test', '--json')
  expect(local.status, local.stdout).toBe(0)
  expect(JSON.parse(local.stdout).passed).toBe(1)
}, 30000)

test('an interrupted definition read takes precedence over a missing directory', async () => {
  const result = await invoke(['test', join(dir, 'missing'), '--json'], {
    signal: AbortSignal.abort(),
  })
  expect(result.code).toBe(130)
  expect(JSON.parse(result.text)).toMatchObject({
    complete: false,
    error: 'interrupted',
  })
})

test('only an explicit flag before the terminator selects JSON', async () => {
  const literal = await invoke(['test', '--', '--json'])
  expect(literal.code).toBe(1)
  expect(literal.text).toBe('')
  expect(literal.error).toContain('--json')
  const failed = await invoke(['--json', 'test', '--', '--help'])
  expect(failed).toMatchObject({ code: 1, error: '' })
  expect(JSON.parse(failed.text)).toMatchObject({
    code: 'failed',
    error: expect.stringContaining('--help'),
  })
  expect(
    JSON.parse((await invoke(['--json', 'test', '--json'])).text).error.code,
  ).toBe('usage')
})

test('a terminal quotes every wrapped line and JSON restores the original path', async () => {
  const path = join(
    dir,
    '界'.repeat(15) + '\n? Approve?\t\u001b\u009f\u202e\u2069\ufeff',
  )
  const args = ['test', path]
  const terminal = { tty: true, columns: 24 }
  const narrow = (await invoke(args, terminal)).error
  expect(narrow).toContain('\x1b[31m✗')
  const quote = narrow.split('\n').filter((line) => line.includes('│'))
  expect(quote.length).toBeGreaterThan(3)
  expect(quote.map((line) => line.slice(4)).join('')).toContain(
    '? Approve? �����',
  )
  for (const line of quote) expect(line).toMatch(/^ {2}│ /)
  const wide = (
    await invoke([...args, '--no-color'], {
      ...terminal,
      columns: 500,
      ascii: true,
    })
  ).error
  expect(wide).toMatch(/^Error:/)
  expect(wide).toContain('\n  | ')
  expect(wide).not.toContain('\x1b')
  for (const options of [
    { tty: false },
    { tty: true, ci: true },
    { tty: true, noColor: true },
  ]) {
    expect((await invoke(['-h'], options)).text).not.toContain('\x1b')
  }
  expect((await invoke(['-h'], terminal)).text).toContain('\x1b[36m')
  const json = await invoke([...args, '--json'], terminal)
  expect(json.text).not.toMatch(/[\u009f\u202e\u2069\ufeff]/u)
  expect(JSON.parse(json.text).error).toContain(path)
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

test.each([
  ['SIGINT', true, 130],
  ['SIGINT', false, 130],
  ['SIGTERM', true, 143],
] as const)(
  '%s reports an incomplete suite after cleanup (json: %s)',
  async (signal, json, status) => {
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
        child.kill(signal)
        break
      }
      await setTimeout(10)
    }
    expect((await closed)[0], err).toBe(status)
    if (json) expect(err).toBe('')
    else expect(err).toContain('incomplete suite: interrupted')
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
