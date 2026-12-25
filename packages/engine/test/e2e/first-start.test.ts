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

async function firstStart() {
  const guide = await readFile(
    join(repositoryRoot, 'docs/user/first-task.md'),
    'utf8',
  )
  const commands = Array.from(
    guide.matchAll(/^```sh\r?\n[\s\S]*?^```$/gm),
    ([block]) => block.split(/\r?\n/).slice(1, -1),
  ).flat()
  // Why match arguments: exercise the published sequence without running
  // a shell from Markdown. The test supplies consent and the reviewed digest.
  function step(...args: string[]) {
    const words = args.map((arg) => (arg.includes(' ') ? `"${arg}"` : arg))
    expect(commands.shift()).toBe(`nigel ${words.join(' ')}`)
    return args
  }
  await using root = await mkdtempDisposable(
    join(await realpath(tmpdir()), 'first-'),
  )
  const project = 'notices'
  const home = join(root.path, project)
  await mkdir(home)
  await install(home)
  const engine = await realpath(join(home, 'node_modules/@nigel/engine'))
  const bin = 'node_modules/.bin'
  const folder = 'data'
  const env = {
    HOME: home,
    PATH: `${home}/${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
    NIGEL_DATA: join(home, folder),
  }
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
  const init = run(step('init'))
  expect(init.status, init.stderr).toBe(0)
  const { dir, name, files } = JSON.parse(init.stdout)
  expect(dir).toBe('.nigel')
  // Hide only this process's platform package, leaving the shared installation intact.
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
  await expect(readdir(env.NIGEL_DATA)).rejects.toMatchObject({
    code: 'ENOENT',
  })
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
  async function contents() {
    const root = join(home, dir)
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
  const before = await contents()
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
  expect(await contents()).toEqual(before)
}
