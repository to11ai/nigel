import type { BigIntStats } from 'node:fs'
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rmdir,
  stat,
  unlink,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { interrupted, jsonLine, type renderer, summary } from './render.ts'
import type { CliIo } from './run.ts'

function starterFiles(name: string) {
  return {
    'project.yaml': `schema: v1
name: "${name}"
process:
  start: review
  stages:
    review:
      loop:
        max: 3
        stages:
          work:
            agent: worker
            prompt: Do what the task asks. Hand in a short summary of what you did.
            result:
              type: object
              required: [summary]
              properties:
                summary: { type: string }
          approval:
            needs: work
            approval: { who: approver, subject: task.results.work, timeout: 72h }
`,
    'agents/worker.md': `---
# The fake harness needs no model and no login. It hands in a fixed summary.
# For a real agent: harness: { type: claude-code, auth: ANTHROPIC_API_KEY }, after "nigel secret set ANTHROPIC_API_KEY".
harness: { type: fake }
environment: local
---
You work on the tasks of this project. Do what the task asks, and say what you did.
`,
    'environments/local.yaml': 'sandbox: local\n',
    'tests/approved.yaml': `task: { title: A first task }
stages:
  work: [{ summary: Done. }]
gates:
  approval: approve
expect:
  path: [review, work, approval]
  state: finished
`,
    'tests/rejected.yaml': `task: { title: A first task }
stages:
  work: [{ summary: First try. }, { summary: Second try. }]
gates:
  approval: [reject, approve]
expect:
  path: [review, work, approval, work, approval]
  state: finished
`,
    'tests/rejected-three-times.yaml': `task: { title: A first task }
stages:
  work: [{ summary: First try. }, { summary: Second try. }, { summary: Third try. }]
gates:
  approval: [reject, reject, reject]
expect:
  path: [review, work, approval, work, approval, work, approval]
  state: needs_decision
  stage: review
  reason: not_passed
`,
  }
}

function projectName(root: string) {
  return (
    basename(dirname(root))
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, '-')
      .replace(/^-|-$/gu, '') || 'project'
  )
}

async function writeStarter(
  root: string,
  starter: Record<string, string>,
  signal?: AbortSignal,
) {
  const created = new Map<string, BigIntStats>()
  try {
    for (const [file, text] of Object.entries(starter)) {
      signal?.throwIfAborted()
      const path = join(root, file)
      const parent = dirname(path)
      if (parent !== root && !created.has(parent)) {
        await mkdir(parent)
        created.set(parent, await lstat(parent, { bigint: true }))
      }
      await using handle = await open(path, 'wx+')
      let complete = false
      try {
        await handle.writeFile(text, { signal })
        complete = true
      } finally {
        // Why: an in-place edit can precede the first stat after writing.
        // Only claim bytes we wrote, including a prefix on a short write.
        const info = await handle.stat({ bigint: true })
        const expected = Buffer.from(text)
        const actual = Buffer.alloc(expected.length + 1)
        const { bytesRead } = await handle.read(actual, 0, actual.length, 0)
        if (
          BigInt(bytesRead) === info.size &&
          (!complete || bytesRead === expected.length) &&
          actual.subarray(0, bytesRead).equals(expected.subarray(0, bytesRead))
        )
          created.set(path, info)
      }
    }
    signal?.throwIfAborted()
  } catch (error) {
    // Why: another writer may have saved or replaced a file during setup.
    // Remove children first and never recursively delete a shared directory.
    for (const [path, original] of Array.from(created).reverse()) {
      try {
        const now = await lstat(path, { bigint: true })
        if (now.dev !== original.dev || now.ino !== original.ino) continue
        if (original.isDirectory()) await rmdir(path)
        else if (now.ctimeNs === original.ctimeNs) await unlink(path)
      } catch {
        // Keep cleaning up independent entries if one is no longer removable.
      }
    }
    throw error
  }
}

async function dataHint(
  root: string,
  io: CliIo,
  cwd: string,
  out: ReturnType<typeof renderer>,
) {
  const home = io.env?.HOME
  const data =
    io.env?.NIGEL_DATA ?? io.dataDir?.() ?? join(home ?? homedir(), '.nigel')
  if (!data.trim())
    return [
      'NIGEL_DATA is blank. Export a separate, unused data folder in both terminals.',
    ]
  const folder = await stat(resolve(cwd, data), { bigint: true }).catch(
    () => undefined,
  )
  if (!folder) return []
  const starter = await stat(root, { bigint: true })
  if (folder.dev !== starter.dev || folder.ino !== starter.ino) return []

  const collision =
    'The starter occupies the data folder. Set a separate, unused folder in both terminals:'
  const manual = 'Choose an unused path for NIGEL_DATA and export it.'
  if (!home || !isAbsolute(home)) return [collision, manual]
  for (const name of ['.nigel-data', '.nigel-data-2']) {
    try {
      await lstat(join(home, name))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        return [collision, out.command(`export NIGEL_DATA="$HOME/${name}"`)]
    }
  }
  return [collision, manual]
}

export async function init(
  dir: string,
  io: CliIo,
  json: boolean,
  out: ReturnType<typeof renderer>,
) {
  const { signal } = io
  const enterStarter = summary(dir) !== dir
  let hints: string[] = []
  let root: string
  let name: string
  let files: string[]
  function fail(message: string) {
    const code = 'init_failed'
    if (json) io.stdout(jsonLine({ error: { code, message } }))
    else io.stderr(`error: ${summary(message)} [${code}]`)
    return 1
  }
  try {
    signal?.throwIfAborted()
    // Why: recursive mkdir can create a child inside the folder that ..
    // returns to, before we discover that the folder is occupied.
    const parts = dir.split(sep)
    const parent = parts.lastIndexOf('..')
    if (parent >= 0) await stat(parts.slice(0, parent + 1).join(sep))
    await mkdir(dir, { recursive: true })
    root = await realpath(dir)
    const entries = await readdir(root)
    signal?.throwIfAborted()
    if (entries.length)
      return fail(
        `${dir} is not empty. nigel init writes into a new or an empty folder.`,
      )
    name = projectName(root)
    const starter = starterFiles(name)
    files = Object.keys(starter)
    if (!json) hints = await dataHint(root, io, enterStarter ? root : '.', out)
    await writeStarter(root, starter, signal)
  } catch {
    if (signal?.aborted) return interrupted(io, json, 'Init interrupted.')
    return fail(
      `Could not write the starting definition in ${dir}. Check the directory and its permissions.`,
    )
  }
  if (json) io.stdout(jsonLine({ dir, name, files }))
  else {
    for (const file of files)
      io.stdout(`wrote ${summary(dir.replace(/\/+$/u, ''))}/${file}`)
    io.stdout(out.heading('next:'))
    for (const hint of hints) io.stdout(`  ${hint}`)
    let argument = '.'
    if (enterStarter) {
      io.stdout('  Change into the starter folder in both terminals first.')
    } else {
      const path = /^[a-zA-Z0-9_./-]+$/u.test(dir)
        ? dir
        : `'${dir.replaceAll("'", "'\\''")}'`
      argument = dir.startsWith('-') ? `-- ${path}` : path
    }
    io.stdout(
      `  ${out.command('nigel doctor')}                (offline; the starter needs no Claude Code)`,
    )
    io.stdout(`  ${out.command(`nigel test ${argument}`)}`)
    io.stdout(
      `  ${out.command('nigel up')}                    (in a second terminal)`,
    )
    io.stdout(`  ${out.command(`nigel apply ${argument}`)}`)
    io.stdout(
      `  ${out.command(`nigel task create --project ${name} --title "A first task"`)}`,
    )
    io.stdout(
      `  ${out.command('nigel task approve <id> approval')}       (<id>: the id that "task create" printed)`,
    )
  }
  return 0
}
