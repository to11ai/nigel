import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { jsonLine, plain } from './render.ts'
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

export async function init(dir: string, io: CliIo, json: boolean) {
  const name =
    basename(dirname(resolve(dir)))
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, '-')
      .replace(/^-|-$/gu, '') || 'project'
  const files = starterFiles(name)
  function fail(message: string) {
    if (json) io.stdout(jsonLine({ error: { code: 'init_failed', message } }))
    else io.stderr(`error: ${plain(message)}`)
    return 1
  }
  try {
    await mkdir(dir, { recursive: true })
    if ((await readdir(dir)).length)
      return fail(
        `${dir} is not empty. nigel init writes into a new or an empty folder.`,
      )
    for (const [file, text] of Object.entries(files)) {
      const path = join(dir, file)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, text, { flag: 'wx' })
    }
  } catch {
    return fail(
      `Could not write the starting definition in ${dir}. Check the directory and its permissions.`,
    )
  }
  if (json) io.stdout(jsonLine({ dir, name, files: Object.keys(files) }))
  else {
    for (const file of Object.keys(files))
      io.stdout(`wrote ${plain(join(dir, file))}`)
    io.stdout('next:')
    const path = /^[a-zA-Z0-9_./-]+$/u.test(dir)
      ? dir
      : `'${plain(dir).replaceAll("'", "'\\''")}'`
    const argument = dir.startsWith('-') ? `-- ${path}` : path
    io.stdout(`  nigel test ${argument}`)
    io.stdout('  nigel up                    (in a second terminal)')
    io.stdout(`  nigel apply ${argument}`)
    io.stdout(`  nigel task create --project ${name} --title "A first task"`)
    io.stdout(
      '  nigel task approve <id> approval       (<id>: the id that "task create" printed)',
    )
  }
  return 0
}
