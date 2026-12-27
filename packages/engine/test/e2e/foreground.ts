import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { on, once } from 'node:events'
import { watch } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Effect } from 'effect'
import { expect } from 'vitest'
import { foldTask } from '../../src/engine/fold.ts'
import { withFolder } from '../../src/local/folder.ts'
import { freePort } from '../../src/local/postgres.ts'
import { Database } from '../../src/store/database.ts'
import { driftOf } from '../helpers/fold.ts'

export async function install(home: string) {
  const engine = fileURLToPath(new URL('../../', import.meta.url))
  const { packageManager } = JSON.parse(
    await readFile(join(engine, '../../package.json'), 'utf8'),
  )
  await writeFile(
    join(home, 'package.json'),
    JSON.stringify({ private: true, packageManager }),
  )
  /* external deadline: stop a stalled offline install */ execFileSync(
    'pnpm',
    [
      '--offline',
      '--ignore-workspace',
      '--ignore-scripts',
      'add',
      `link:${engine}`,
    ],
    { cwd: home, timeout: 15000, killSignal: 'SIGKILL' },
  )
}

export async function notes(home: string, detached = false) {
  const definition = join(home, 'notes')
  const child = join(import.meta.dirname, 'detached.mjs')
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
  await mkdir(join(definition, 'environments'), { recursive: true })
  await writeFile(
    join(definition, 'environments/desk.yaml'),
    'sandbox: local\n',
  )
  await writeFile(
    join(definition, 'project.yaml'),
    `schema: v1
name: notes
process:
  start: draft
  stages:
    draft:
      environment: desk
      run: echo draft
      repeatable: true
    review:
      needs: draft
      approval: { who: approver, timeout: 1h }
    publish:
      needs: review
      environment: desk
      run: |
        echo receipt > evidence
        pwd >> ${quote(join(home, 'published'))}
        exec ${quote(process.execPath)} ${quote(child)} ${quote(home)} ${detached ? 'detach' : 'foreground'}
      repeatable: false
`,
  )
}

// Why watch the directory first: the child may rename a file into place
// before the first read or while that read is in flight.
export async function fileReceipt(
  path: string,
  reached: (text: string | undefined) => boolean,
  timeout = 10000,
) {
  const signal =
    /* external deadline: stop waiting for a child file change */ AbortSignal.timeout(
      timeout,
    )
  const watcher = watch(dirname(path))
  const changes = on(watcher, 'change', { signal })
  try {
    while (true) {
      const value = await readFile(path, 'utf8').catch((error) => {
        if (error.code !== 'ENOENT') throw error
        return undefined
      })
      if (reached(value)) return value
      await changes.next()
    }
  } finally {
    await changes.return?.()
    watcher.close()
  }
}

// If restart fails before it can reclaim PostgreSQL, the killed controller
// cannot stop it. Match both the private directory and detached group.
async function stopOrphan(data: string, group: number) {
  const pg = join(data, 'pg')
  const record = join(pg, 'postmaster.pid')
  const pid = await readFile(record, 'utf8')
    .then((text) => Number(text.split('\n')[0]))
    .catch((error) => {
      if (error.code !== 'ENOENT') throw error
    })
  if (!pid || !Number.isSafeInteger(pid) || pid <= 1) return
  const ps = /* external deadline: bound process group inspection */ spawnSync(
    '/bin/ps',
    ['-ww', '-p', String(pid), '-o', 'pgid=,command='],
    { encoding: 'utf8', timeout: 10000, killSignal: 'SIGKILL' },
  )
  if (ps.error) throw ps.error
  if (
    Number(ps.stdout.trim().split(/\s/)[0]) !== group ||
    !ps.stdout.includes(`/postgres -D ${pg} -p `)
  )
    return
  process.kill(pid, 'SIGINT')
  await fileReceipt(record, (value) => value === undefined)
}

export async function launch(
  home: string,
  {
    folder = 'data',
    grantConsent,
    exclude,
    preload,
  }: {
    folder?: string
    grantConsent?: boolean
    exclude?: number
    preload?: URL
  } = {},
) {
  const port = await freePort(0, exclude)
  const env = {
    HOME: home,
    PATH: `${home}/node_modules/.bin:${dirname(process.execPath)}:/usr/bin:/bin`,
    NIGEL_DATA: join(home, folder),
    NIGEL_URL: `http://127.0.0.1:${port}`,
  }
  const args = ['up', '--port', String(port), '--json']
  if (grantConsent) args.push('--trusted-local')
  const child = spawn('nigel', args, {
    cwd: home,
    env: preload ? { ...env, NODE_OPTIONS: `--import=${preload.href}` } : env,
    detached: true,
  })
  await once(child, 'spawn')
  const closed = once(child, 'close')
  child.stderr.resume()
  const startup = Promise.withResolvers<void>()
  child.stdout.once('end', startup.resolve)
  let output = ''
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    output += chunk
    if (output.includes('\n')) startup.resolve()
  })
  function command(args: string[], status = 0, timeout = 15000) {
    const result =
      /* external deadline: kill a stalled installed command */ spawnSync(
        'nigel',
        [...args, '--json'],
        {
          cwd: home,
          env,
          timeout,
          killSignal: 'SIGKILL',
          encoding: 'utf8',
        },
      )
    if (result.error) throw result.error
    expect(
      result.status,
      `${args.join(' ')}: ${result.stdout}${result.stderr}`,
    ).toBe(status)
    return result.stdout
  }
  const task = (...args: string[]) => JSON.parse(command(['task', ...args]))
  return {
    port,
    child,
    command,
    async exit() {
      const force =
        /* external deadline: kill a controller stuck shutting down */ setTimeout(
          () => child.kill('SIGKILL'),
          15000,
        )
      try {
        return await closed
      } finally {
        clearTimeout(force)
      }
    },
    async checkFold(id?: string) {
      const { database } = JSON.parse(output)
      const { app } = JSON.parse(
        await readFile(join(env.NIGEL_DATA, 'db.json'), 'utf8'),
      )
      const connect = Database.connect(
        `postgres://${app.user}:${app.password}@127.0.0.1:${database.port}/postgres`,
      )
      const check = Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const db = yield* connect
            expect(yield* driftOf(db)).toEqual([])
            if (id) return yield* foldTask(db, id)
          }),
        ),
      )
      // Why race: an aborted check would still wait for the pool to close.
      const stalled = Promise.withResolvers<never>()
      const deadline =
        /* external deadline: fail a stalled fold check */ setTimeout(
          () => stalled.reject(new Error('The fold check did not finish')),
          15000,
        )
      try {
        return await Promise.race([check, stalled.promise])
      } finally {
        clearTimeout(deadline)
      }
    },
    task,
    history: (id: string) => command(['task', 'tail', id, '-n', '100']),
    draft() {
      command(['apply', 'notes'])
      const { id } = task('create', '--project', 'notes', '--title', 'Publish')
      expect(JSON.parse(command(['task', 'wait', id], 4))).toMatchObject({
        state: 'waiting',
        waitsFor: { gates: ['review'] },
      })
      return id
    },
    async snapshot() {
      const deadline =
        /* external deadline: fail a stalled startup */ setTimeout(
          () => startup.reject(new Error('No startup snapshot')),
          15000,
        )
      try {
        await startup.promise
      } finally {
        clearTimeout(deadline)
      }
      expect(output.includes('\n')).toBe(true)
      return JSON.parse(output)
    },
    async [Symbol.asyncDispose]() {
      const stopping = child.exitCode === null && child.signalCode === null
      if (stopping) child.kill('SIGTERM')
      const result = await this.exit()
      const group = child.pid
      if (child.signalCode && group)
        await withFolder(env.NIGEL_DATA, () =>
          stopOrphan(env.NIGEL_DATA, group),
        )
      if (stopping) expect(result).toEqual([0, null])
    },
  }
}
