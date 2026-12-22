import { accessSync, constants, statSync } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { Effect } from 'effect'
import { claudeInstallationProblem } from '../harness/claude-code.ts'
import { defaultPath } from '../local/environment.ts'
import { interrupted, jsonLine, summary } from './render.ts'
import type { CliIo } from './run.ts'

export interface MachineFacts {
  node: string
  root: boolean
  databaseUrls: boolean
  platform: string
  embeddedPostgres: boolean
  dataDir: {
    path: string
    state:
      | 'absent'
      | 'private'
      | 'open'
      | 'not_yours'
      | 'no_folder'
      | 'link'
      | 'unreadable'
  }
  sh: boolean
  claudeProblem: string | undefined
}

async function dataState(
  path: string,
): Promise<MachineFacts['dataDir']['state']> {
  if (!path.trim()) return 'unreadable'
  try {
    const info = await lstat(path)
    if (info.isSymbolicLink()) return 'link'
    if (!info.isDirectory()) return 'no_folder'
    if (info.uid !== process.getuid?.()) return 'not_yours'
    if ((info.mode & 0o700) !== 0o700) return 'unreadable'
    return info.mode & 0o077 ? 'open' : 'private'
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? 'absent'
      : 'unreadable'
  }
}

function installed(platform: string) {
  try {
    const postgres = createRequire(import.meta.resolve('embedded-postgres'))
    postgres.resolve(`@embedded-postgres/${platform}`)
    return true
  } catch {
    return false
  }
}

async function readMachine(io: CliIo): Promise<MachineFacts> {
  const env = io.env ?? {}
  const data = env.NIGEL_DATA ?? io.dataDir?.() ?? join(homedir(), '.nigel')
  const path = data.trim() ? resolve(data) : data
  const platform = `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`
  const sh = (env.PATH ?? defaultPath).split(delimiter).some((dir) => {
    if (!isAbsolute(dir)) return false
    // Why: normalizing .. can skip a file or follow a different link than the runner.
    const shell = `${dir}/sh`
    try {
      accessSync(shell, constants.X_OK)
      return statSync(shell).isFile()
    } catch {
      return false
    }
  })
  return {
    node: process.versions.node,
    root: process.getuid?.() === 0 || process.geteuid?.() === 0,
    databaseUrls:
      env.NIGEL_DATABASE_URL !== undefined ||
      env.NIGEL_DATABASE_OWNER_URL !== undefined,
    platform,
    embeddedPostgres: installed(platform),
    dataDir: { path, state: await dataState(path) },
    sh,
    claudeProblem: await Effect.runPromise(claudeInstallationProblem()),
  }
}

function checkMachine(facts: MachineFacts) {
  const [major, minor] = facts.node.split('.')
  const node =
    Number(major) > 24 || (Number(major) === 24 && Number(minor) >= 12)
  const { path, state } = facts.dataDir
  const data = {
    absent: `the data folder ${path} (nigel up creates it)`,
    private: `the data folder ${path}`,
    open: `a data folder that only you can enter. Others can enter ${path}. nigel up sets its mode at the next start.`,
    not_yours: `a data folder that belongs to you. ${path} belongs to another user.`,
    no_folder: `a folder at ${path}. A file is in its place.`,
    link: `a folder at ${path}. A link is in its place.`,
    unreadable: `an accessible data folder. Check NIGEL_DATA and permissions for ${path}.`,
  }
  return [
    {
      name: 'node',
      ok: node,
      message: node
        ? `Node.js ${facts.node}`
        : `Node.js 24.12 or later. This is ${facts.node}.`,
    },
    {
      name: 'database',
      ok: !facts.databaseUrls && !facts.root && facts.embeddedPostgres,
      message: facts.databaseUrls
        ? 'Unset NIGEL_DATABASE_URL and NIGEL_DATABASE_OWNER_URL. nigel up uses embedded Postgres.'
        : facts.root
          ? 'a user that is not root. nigel up does not run as root, because Postgres does not.'
          : facts.embeddedPostgres
            ? `the embedded Postgres for ${facts.platform}`
            : `a Postgres for ${facts.platform}. Install the optional embedded Postgres package.`,
    },
    {
      name: 'data',
      ok: state === 'private' || state === 'absent',
      message: data[state],
    },
    {
      name: 'sh',
      ok: facts.sh,
      message: facts.sh
        ? 'sh'
        : 'sh on PATH. The commands of a definition run through it.',
    },
    {
      name: 'harness claude-code',
      ok: facts.claudeProblem === undefined,
      message: facts.claudeProblem ?? 'the harness claude-code',
    },
  ]
}

export async function doctor(io: CliIo, json: boolean) {
  if (io.signal?.aborted) return interrupted(io, json, 'Doctor interrupted.')
  const checks = checkMachine(await (io.machine?.() ?? readMachine(io)))
  if (io.signal?.aborted) return interrupted(io, json, 'Doctor interrupted.')
  const missing = checks.filter((c) => !c.ok).length
  const not_checked =
    'the model credential of an agent. nigel doctor sends no model request.'
  if (json) io.stdout(jsonLine({ ok: !missing, checks, not_checked }))
  else {
    for (const check of checks)
      io.stdout(`${check.ok ? 'ok' : 'missing'}: ${summary(check.message)}`)
    io.stdout(`not checked: ${not_checked}`)
    io.stdout(missing ? `${missing} missing` : 'nothing is missing')
  }
  return missing ? 1 : 0
}
