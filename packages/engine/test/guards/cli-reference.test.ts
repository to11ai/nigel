import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { parse } from '../../src/cli/commands.ts'
import { runCli } from '../../src/cli/run.ts'
import { prose, referenceDrift } from '../helpers/docs.ts'
import { repositoryRoot } from './source.ts'

const page = join(repositoryRoot, 'docs/user/reference/cli.md')
type Help = ReturnType<typeof parse>['help']

async function inventory() {
  const commands: string[][] = [[]]
  const entries: string[] = []
  let globals: string[] = []
  for (const args of commands) {
    const lines: string[] = []
    const status = await runCli([...args, '--help', '--json'], {
      env: {},
      stdout: (line) => lines.push(line),
      stderr: (line) => expect.fail(line),
    })
    expect(status).toBe(0)
    const help: Help = JSON.parse(lines.join('\n'))
    for (const { name } of help.commands) commands.push([...args, name])
    entries.push(help.command, `${help.command}: ${help.usage}`)
    const options = help.options.map(({ name, type, repeatable, aliases }) => {
      const value = type === 'boolean' ? '' : ` <${type}>`
      return [name + value + (repeatable ? '...' : ''), ...aliases].join(', ')
    })
    expect(options).toEqual(expect.arrayContaining(globals))
    for (const option of options) {
      if (!globals.includes(option)) entries.push(`${help.command}: ${option}`)
    }
    if (!args.length) globals = options
  }
  return entries
}

test('CLI entries match every command, signature and option in public help', async () => {
  const expected = await inventory()
  const entries: string[] = []
  let command = ''
  for (const { line } of prose(await readFile(page, 'utf8'))) {
    if (line.startsWith('### ')) {
      command = line.slice(4)
      entries.push(command)
    }
    const usage = /^`(nigel .+)`$/.exec(line)?.[1]
    const option = /^- `(-[^`]+)`: .+/.exec(line)?.[1]
    if (usage || option) entries.push(`${command}: ${usage ?? option}`)
  }
  expect(referenceDrift(expected, entries)).toEqual({
    missing: [],
    stale: [],
    repeated: [],
  })
})

test('the CLI lookup tables cover the exit statuses and command errors', async () => {
  // Why a separate inventory: help does not enumerate failures. Task reasons
  // and individual definition problems are data, not command errors.
  const codes = `
    0 1 2 3 4 5 130 143
    usage declined interrupted failed editor init_failed startup_failed deployment_failed
    read_failed write_failed not_stored invalid_config unavailable incompatible_reply
    unauthorized internal refused capacity_exceeded not_found invalid_input invalid_definition
    invalid_cursor invalid_state task_ended body_too_large masking_unavailable possible_secret
    secret_in_input outcome_unknown creation_conflict creation_input_removed
    result_not_found result_removed file_not_found file_removed file_unavailable file_integrity_error
    not_open digest_missing digest_mismatch subject_removed no_live_run stale_run stale_retry
    stale_inspection unknown_event already_removed
  `
    .trim()
    .split(/\s+/)
  const entries: string[] = []
  for (const { line } of prose(await readFile(page, 'utf8'))) {
    const code = /^\| `([^`]+)` \| .+ \|$/.exec(line)?.[1]
    if (code) entries.push(code)
  }
  expect(referenceDrift(codes, entries)).toEqual({
    missing: [],
    stale: [],
    repeated: [],
  })
})
