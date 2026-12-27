import { spawnSync } from 'node:child_process'
import {
  mkdir,
  mkdtempDisposable,
  readdir,
  readFile,
  realpath,
  stat,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { expect, test } from 'vitest'
import { repositoryRoot } from '../guards/source.ts'
import { install, launch } from './foreground.ts'

test(
  'installed init and up finish a first task without edits or a login',
  { tags: ['cli-journey'] },
  firstStart,
)

async function quickStart(page: string) {
  const guide = await readFile(join(repositoryRoot, 'docs/user', page), 'utf8')
  const commands = Array.from(
    guide.matchAll(/^```sh\r?\n[\s\S]*?^```$/gm),
    ([block]) => block.split(/\r?\n/).slice(1, -1),
  ).flat()
  // Why match arguments: exercise the published sequence without passing
  // the commands from Markdown to a shell.
  function step(...args: string[]) {
    const words = args.map((arg) => (arg.includes(' ') ? `"${arg}"` : arg))
    expect(commands.shift()).toBe(`nigel ${words.join(' ')}`)
    return args
  }
  return { guide, commands, step }
}

async function installed(home: string, folder: string) {
  await install(home)
  const bin = 'node_modules/.bin'
  const env = {
    HOME: home,
    PATH: `${home}/${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
    NIGEL_DATA: join(home, folder),
  }
  function run(args: string[], options = {}, json = true) {
    return /* external deadline: kill a stalled installed command */ spawnSync(
      'nigel',
      json ? [...args, '--json'] : args,
      {
        cwd: home,
        env: { ...env, ...options },
        timeout: 15000,
        killSignal: 'SIGKILL',
        encoding: 'utf8',
      },
    )
  }
  return { run, env, bin }
}

// Hide the platform package only from a child started with this hook, leaving
// the shared installation intact.
const hook = `import {registerHooks} from 'node:module'; import {pathToFileURL} from 'node:url';
  registerHooks({resolve(name, context, next) {
    if (process.env.INCOMPLETE && name.startsWith('@embedded-postgres/'))
      return {url:pathToFileURL('dist/index.js').href,shortCircuit:true}
    if (name.startsWith('@embedded-postgres/')) throw new Error('private driver detail')
    return next(name, context)
  }})`
const unavailable = {
  NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(hook)}`,
}

async function contents(root: string) {
  const entries = await readdir(root, {
    recursive: true,
    withFileTypes: true,
  })
  return Promise.all(
    entries
      .filter((e) => !e.isDirectory())
      .map(async (e) => {
        const path = join(e.parentPath, e.name)
        return [path.slice(root.length + 1), await readFile(path, 'utf8')]
      }),
  )
}

async function firstStart() {
  const { commands, step } = await quickStart('first-task.md')
  await using root = await mkdtempDisposable(
    join(await realpath(tmpdir()), 'first-'),
  )
  const project = 'notices'
  const home = join(root.path, project)
  await mkdir(home)
  const folder = 'data'
  const { run, bin, env } = await installed(home, folder)
  const engine = await realpath(join(home, 'node_modules/@nigel/engine'))
  const enter = `cd "$HOME/${project}"`
  const environment = [
    `export PATH="$PWD/${bin}:$PATH"`,
    `export NIGEL_DATA="$PWD/${folder}"`,
  ]
  const setup = [
    `mkdir -m 700 "$HOME/${project}"`,
    enter,
    'pnpm init --bare',
    'git clone --depth 1 https://github.com/to11ai/nigel.git',
    'pnpm --dir nigel install --frozen-lockfile --prod',
    `pnpm --offline --ignore-workspace --ignore-scripts add link:./nigel/${relative(repositoryRoot, engine)}`,
    ...environment,
  ]
  expect(commands.splice(0, setup.length)).toEqual(setup)
  const client = [enter, ...environment]
  expect(
    commands.splice(commands.indexOf('nigel up') + 1, client.length),
  ).toEqual(client)
  const init = run(step('init'))
  expect(init.status, init.stderr).toBe(0)
  const { dir, name, files } = JSON.parse(init.stdout)
  expect(dir).toBe('.nigel')
  // Why fail first: the outage after the first task must give this exact error.
  const failed = run(['up', '--trusted-local'], unavailable)
  expect(failed.status).toBe(1)
  expect(JSON.parse(failed.stdout).error.message).toContain(
    '@embedded-postgres/',
  )
  const definition = join(home, dir)
  const before = await contents(definition)
  expect(before.map(([path]) => path).sort()).toEqual(files.sort())
  const valid = run(step('validate'))
  expect(valid.status, valid.stdout).toBe(0)
  expect(JSON.parse(valid.stdout)).toMatchObject({
    project: name,
    problems: [],
  })
  const cases = run(step('test'))
  expect(cases.status, cases.stdout).toBe(0)
  expect(JSON.parse(cases.stdout).cases).toHaveLength(3)
  step('up')
  await using up = await launch(home, { grantConsent: true })
  const data = env.NIGEL_DATA
  expect(await up.snapshot()).toMatchObject({ status: 'ready', data })
  up.command(step('apply'))
  const create = step(
    'task',
    'create',
    '--project',
    name,
    '--title',
    'A first task',
  )
  const { id } = JSON.parse(up.command(create))
  const ref = `${name}#1`
  const waiting = up.command(step('task', 'wait', ref, '--timeout', '10s'), 4)
  expect(JSON.parse(waiting)).toMatchObject({
    state: 'waiting',
    head: { task: id },
  })
  const gate = JSON.parse(
    up.command(step('task', 'approval', 'show', ref, 'approval')),
  )
  expect(gate.subject).toEqual({ summary: 'The fake harness did no work.' })
  up.command([
    ...step('task', 'approve', ref, 'approval'),
    '--digest',
    gate.digest,
  ])
  expect(JSON.parse(up.command(step('task', 'wait', ref))).state).toBe(
    'finished',
  )
  expect(up.task('result', 'show', ref, 'work').value).toEqual(gate.subject)
  const history = up.command(step('task', 'tail', ref, '--from-start'))
  expect(commands).toEqual([])
  const events = history
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter(({ type }) => type.startsWith('gate.') || type === 'task.finished')
  expect(events).toMatchObject([
    { type: 'gate.opened', payload: { gate: 'approval' } },
    {
      type: 'gate.answered',
      payload: { state: 'approved', digest: gate.digest },
    },
    { type: 'task.finished' },
  ])
  await up.checkFold()
  up.child.kill('SIGTERM')
  expect(await up.exit()).toEqual([0, null])
  async function credentials() {
    expect((await stat(data)).mode & 0o777).toBe(0o700)
    return Promise.all(
      ['token', 'db.json'].map(async (name) => {
        const file = join(data, name)
        expect((await stat(file)).mode & 0o777).toBe(0o600)
        return readFile(file, 'utf8')
      }),
    )
  }
  const saved = await credentials()
  const outage = run(['up', '--trusted-local'], unavailable)
  expect(outage.status).toBe(1)
  expect(outage.stderr).toBe('')
  expect(outage.stdout === failed.stdout).toBe(true)
  await using restart = await launch(home, { grantConsent: true })
  const snapshot = await restart.snapshot()
  expect(snapshot).toMatchObject({ status: 'ready', data })
  expect(restart.history(id)).toBe(history)
  const current = await credentials()
  expect(current.every((value, i) => value === saved[i])).toBe(true)
  expect(/[a-f0-9]{64}/.test(JSON.stringify(snapshot))).toBe(false)
  const health = await fetch(`${snapshot.url}/health`, {
    signal:
      /* external deadline: abort a stalled health check */ AbortSignal.timeout(
        15000,
      ),
  })
  expect(health.status).toBe(401)
  expect(await contents(definition)).toEqual(before)
}

test('installed doctor, up and init explain failures without creating data', {
  tags: ['cli-journey'],
}, async () => {
  await using root = await mkdtempDisposable(
    join(await realpath(tmpdir()), 'failed-'),
  )
  const home = root.path
  const { run, env } = await installed(home, 'data')
  const init = run(['init'])
  expect(init.status, init.stderr).toBe(0)
  const definition = join(home, JSON.parse(init.stdout).dir)
  const before = await contents(definition)
  const missing = run(['doctor'], unavailable)
  expect(missing.stderr).toBe('')
  expect(missing.status).toBe(1)
  const database = JSON.parse(missing.stdout).checks[1]
  expect(database).toMatchObject({
    name: 'database',
    ok: false,
    message: expect.stringContaining('@embedded-postgres/'),
  })
  const failed = run(['up', '--trusted-local'], unavailable)
  expect(failed.status).toBe(1)
  expect(failed.stderr).toBe('')
  expect(failed.stdout.trim().split('\n')).toHaveLength(1)
  const failure = JSON.parse(failed.stdout)
  expect(failure).toEqual({
    error: {
      code: 'startup_failed',
      message: expect.stringMatching(
        /@embedded-postgres\/.*nigel doctor.*nigel up/,
      ),
    },
  })
  expect(failed.stdout).not.toContain('private driver detail')
  expect(failure.error.message).toContain(database.message)
  expect(failure.error.message).toContain(env.NIGEL_DATA)
  const redirected = run(['up', '--trusted-local'], unavailable, false)
  expect(redirected.status).toBe(1)
  expect(redirected.stdout).toBe('')
  expect(redirected.stderr).toContain(failure.error.message)
  expect(redirected.stderr).not.toContain('private driver detail')
  // A platform entry point alone does not mean the binaries are present.
  await mkdir(join(home, 'dist'))
  await writeFile(join(home, 'dist/index.js'), '')
  const incomplete = run(['doctor'], { ...unavailable, INCOMPLETE: '1' })
  expect(JSON.parse(incomplete.stdout).checks[1]).toEqual(database)
  // Both packages resolve, but loading the installation can still fail.
  const broken = `import {registerHooks} from 'node:module';
    registerHooks({load(url, context, next) {
      if (url.includes(process.env.BROKEN)) throw new Error('private driver detail')
      return next(url, context)
    }})`
  for (const path of [
    '/embedded-postgres/dist/binary.js',
    '/@embedded-postgres/',
  ]) {
    const result = run(['up', '--trusted-local'], {
      NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(broken)}`,
      BROKEN: path,
    })
    expect(result.status).toBe(1)
    expect(result.stderr === '').toBe(true)
    expect(result.stdout === failed.stdout).toBe(true)
  }
  const doctor = run(['doctor'])
  const report = JSON.parse(doctor.stdout)
  expect(report.checks).toMatchObject([
    { ok: true },
    { ok: true },
    { ok: true },
    { ok: true },
    { name: 'harness claude-code' },
  ])
  expect(doctor.status).toBe(report.checks[4].ok ? 0 : 1)
  expect(report.checks[2].message).toContain(env.NIGEL_DATA)
  const consent = run(['up', '--data', 'chosen'])
  expect(consent.status).toBe(1)
  expect(consent.stderr).toBe('')
  const { error } = JSON.parse(consent.stdout)
  expect(error.code).toBe('startup_failed')
  expect(error.message).toMatch(/--trusted-local.*OS user/)
  expect(error.message).toContain(join(home, 'chosen'))
  await expect(readdir(join(home, 'chosen'))).rejects.toMatchObject({
    code: 'ENOENT',
  })
  const occupied = join(home, 'occupied')
  await mkdir(occupied)
  await writeFile(join(occupied, '.keep'), 'original')
  const refused = run(['init', 'occupied/missing/..'])
  expect(refused.status).toBe(1)
  expect(refused.stderr).toBe('')
  expect(JSON.parse(refused.stdout).error.code).toBe('init_failed')
  expect(await readdir(occupied)).toEqual(['.keep'])
  expect(await readFile(join(occupied, '.keep'), 'utf8')).toBe('original')
  await expect(readdir(env.NIGEL_DATA)).rejects.toMatchObject({
    code: 'ENOENT',
  })
  expect(await contents(definition)).toEqual(before)
})

test('the installed command quick start produces the notice without an agent', {
  tags: ['cli-journey'],
}, async () => {
  const { guide, commands, step } = await quickStart('run-a-command.md')
  const setup = [
    'cd "$HOME/notices"',
    'export PATH="$PWD/node_modules/.bin:$PATH"',
    'export NIGEL_DATA="$PWD/print-data"',
  ]
  expect(commands.splice(0, setup.length)).toEqual(setup)
  expect(commands.shift()).toBe(
    'mkdir -m 700 print && mkdir print/environments &&',
  )
  expect(commands.shift()).toBe(
    `  printf '%s\\n' 'sandbox: local' > print/environments/local.yaml`,
  )
  // Why pin the whole definition: the local runner must never run arbitrary
  // commands from a documentation edit.
  const project = `schema: v1
name: print
process:
  start: draft
  stages:
    draft:
      environment: local
      run: |
        printf '%s\\n' 'Our office opens at nine.' > notice.txt
      repeatable: true
      artifacts: [{ file: notice.txt }]
`
  expect(guide.match(/^```yaml\n[\s\S]*?^```$/gm)).toEqual([
    `\`\`\`yaml\n${project}\`\`\``,
  ])
  await using home = await mkdtempDisposable(
    join(await realpath(tmpdir()), 'print-'),
  )
  const { run } = await installed(home.path, 'print-data')
  const dir = join(home.path, 'print')
  await mkdir(join(dir, 'environments'), { recursive: true })
  await writeFile(join(dir, 'environments/local.yaml'), 'sandbox: local\n')
  await writeFile(join(dir, 'project.yaml'), project)
  const validate = run(step('validate', 'print'))
  expect(validate.status, validate.stdout).toBe(0)
  expect(JSON.parse(validate.stdout)).toMatchObject({
    counts: { agents: 0, actions: 1 },
    problems: [{ code: 'command_unchecked' }],
  })
  step('up')
  await using up = await launch(home.path, {
    folder: 'print-data',
    grantConsent: true,
  })
  expect(await up.snapshot()).toMatchObject({ status: 'ready' })
  expect(commands.splice(0, setup.length)).toEqual(setup)
  up.command(step('apply', 'print'))
  up.command(
    step('task', 'create', '--project', 'print', '--title', 'Draft a notice'),
  )
  const wait = step('task', 'wait', 'print#1', '--timeout', '10s')
  expect(JSON.parse(up.command(wait)).state).toBe('finished')
  up.command(
    step('task', 'download', 'print#1', 'notice.txt', '-o', 'notice.txt'),
  )
  expect(commands).toEqual(['cat notice.txt'])
  expect(await readFile(join(home.path, 'notice.txt'), 'utf8')).toBe(
    'Our office opens at nine.\n',
  )
  await up.checkFold()
})

test('the installed Claude Code quick start checks the worker and review cases offline', {
  tags: ['cli-journey'],
}, async () => {
  const { guide, commands, step } = await quickStart('use-claude-code.md')
  const setup = [
    'cd "$HOME/notices"',
    'export PATH="$PWD/node_modules/.bin:$PATH"',
    'export NIGEL_DATA="$PWD/claude-data"',
  ]
  expect(commands.splice(0, setup.length)).toEqual(setup)
  expect(commands.shift()).toBe('unset ANTHROPIC_API_KEY')
  await using root = await mkdtempDisposable(
    join(await realpath(tmpdir()), 'agent-'),
  )
  const home = join(root.path, 'notices')
  await mkdir(home)
  const { run, env } = await installed(home, 'claude-data')
  const doctor = run(step('doctor'))
  expect(doctor.status, doctor.stdout).toBe(0)
  expect(JSON.parse(doctor.stdout).checks.at(-1)).toMatchObject({
    name: 'harness claude-code',
    ok: true,
  })
  const init = run(step('init', 'claude'))
  expect(init.status, init.stdout).toBe(0)
  expect(JSON.parse(init.stdout).name).toBe('notices')
  const worker = join(home, 'claude/agents/worker.md')
  const replacement = /^```yaml\r?\n(.+)\r?\n```$/m.exec(guide)?.[1]
  expect(replacement).toBe(
    'harness: { type: claude-code, auth: ANTHROPIC_API_KEY }',
  )
  const starter = await readFile(worker, 'utf8')
  await writeFile(
    worker,
    starter.replace('harness: { type: fake }', String(replacement)),
  )
  const missing = run(step('validate', 'claude', '--strict'))
  expect(missing.status, missing.stdout).toBe(1)
  expect(JSON.parse(missing.stdout)).toMatchObject({
    harnesses: ['claude-code'],
    problems: [{ code: 'secret_not_stored', path: '/harness/auth' }],
  })
  const cases = run(step('test', 'claude'))
  expect(cases.status, cases.stdout).toBe(0)
  expect(JSON.parse(cases.stdout).passed).toBe(3)
  // Why stop before startup: only the name check needs a stored value.
  // Never give a model session even a dummy credential.
  const key = 'ANTHROPIC_API_KEY'
  expect(commands.splice(0, setup.length)).toEqual(setup)
  expect(commands.shift()).toBe(`unset ${key}`)
  // Why compare first: Bash runs this line from the guide.
  const entry = commands.shift()
  expect(entry).toBe(
    `(key=; while [ -z "\${key//[[:space:]]}" ]; do printf 'API key: ' >&2; IFS= read -rs key || exit; done; printf %s "$key" | nigel secret set ${key})`,
  )
  const stored =
    /* external deadline: kill a stalled installed command */ spawnSync(
      'bash',
      ['-c', String(entry)],
      {
        cwd: home,
        env,
        input: '\n \noffline-placeholder\n',
        timeout: 15000,
        killSignal: 'SIGKILL',
        encoding: 'utf8',
      },
    )
  expect(stored.status, stored.stderr).toBe(0)
  expect(stored.stdout + stored.stderr).not.toContain('offline-placeholder')
  const secret = join(env.NIGEL_DATA, 'secrets', key)
  expect(await readFile(secret, 'utf8')).toBe('offline-placeholder')
  const valid = run(step('validate', 'claude', '--strict'))
  expect(valid.status, valid.stdout).toBe(0)
  expect(JSON.parse(valid.stdout).problems).toEqual([])
  step('up')
  expect(commands.splice(0, setup.length)).toEqual(setup)
  step('apply', 'claude')
  step(
    'task',
    'create',
    '--project',
    'notices',
    '--title',
    'Draft a one-sentence notice that we open at nine. Put it in summary.',
  )
  step('task', 'wait', 'notices#1', '--timeout', '1m')
  step('task', 'approval', 'show', 'notices#1', 'approval')
  step('task', 'approve', 'notices#1', 'approval')
  step('task', 'wait', 'notices#1')
  step('task', 'result', 'show', 'notices#1', 'work')
  step('task', 'tail', 'notices#1', '--from-start')
  expect(commands.splice(0, setup.length)).toEqual(setup)
  expect(commands.shift()).toBe(`unset ${key}`)
  expect(run(step('secret', 'remove', key)).status).toBe(0)
  const left = run(step('secret', 'list'))
  expect(JSON.parse(left.stdout)).toEqual({ secrets: [] })
  expect(commands).toEqual([])
})
