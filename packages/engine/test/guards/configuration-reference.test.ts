import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { parseAst } from 'vitest/node'
import type { parse } from '../../src/cli/commands.ts'
import { runCli } from '../../src/cli/run.ts'
import { defaults } from '../../src/store/defaults.ts'
import { prose } from '../helpers/docs.ts'
import { filesUnder, isCode, repositoryRoot } from './source.ts'

const page = join(repositoryRoot, 'docs/user/reference/configuration.md')
type Node = NonNullable<ReturnType<typeof parseAst>['body'][number]['parent']>

function key(node: Node): string {
  if (node.type === 'Identifier') return node.name
  if (node.type === 'Literal') return String(node.value)
  if (node.type === 'MemberExpression') return key(node.property)
  return ''
}

// Why read syntax: help doesn't list environment variables and diagnostics
// can still mention a name after the CLI stops reading it. Names set by a
// harness, passed on by the runner or read through a library aren't checked.
function environmentNames(text: string, names: Set<string>) {
  const environment = (node: Node) =>
    key(node) === 'env' ||
    (node.type === 'Identifier' && node.name === 'environment')
  function visit(node: Node) {
    if (node.type === 'Property' && /^(?:NIGEL_|TMPDIR$)/.test(key(node.key)))
      names.add(key(node.key))
    if (node.type === 'MemberExpression' && environment(node.object)) {
      const name = key(node.property)
      if (
        /^[A-Z][A-Z_0-9]*$/.test(name) &&
        (!node.computed || node.property.type === 'Literal')
      )
        names.add(name)
    }
    if (
      node.type === 'VariableDeclarator' &&
      node.init &&
      environment(node.init) &&
      node.id.type === 'ObjectPattern'
    ) {
      for (const field of node.id.properties)
        if (field.type === 'Property') names.add(key(field.key))
    }
    if (
      node.type === 'ForOfStatement' &&
      node.right.type === 'ArrayExpression' &&
      /\benv(?:\?\.)?\[/.test(text.slice(node.body.start, node.body.end))
    ) {
      for (const item of node.right.elements)
        if (item?.type === 'Literal') names.add(key(item))
    }
    for (const child of Object.values(node).flat()) {
      if (child && typeof child === 'object' && 'type' in child) visit(child)
    }
  }
  visit(parseAst(text, { lang: 'ts' }))
}

function* rows(text: string) {
  for (const { line } of prose(text)) {
    if (!line.includes('|')) continue
    const cells = line
      .trim()
      .replace(/^\||\|$/g, '')
      .split('|')
      .map((cell) => cell.trim())
    const [name, value] = cells
    if (!name || /^(?:---|Variable|Option|Protection|Work|Scope)$/.test(name))
      continue
    expect([2, 3], line).toContain(cells.length)
    expect(cells.at(-1), line).toBeTruthy()
    yield {
      name: name.replace(/^\[(.+)\]\(.+\)$/, '$1').replaceAll('`', ''),
      setting: cells.length === 3 ? value?.replaceAll('`', '') : undefined,
    }
  }
}

test('configuration covers the variables that the CLI, server and runner name directly', async () => {
  const inputs = new Set<string>()
  for (const { path, text } of await filesUnder([
    'bin',
    'src/cli',
    'src/local',
    'src/runner',
    'src/definition',
  ]))
    if (isCode(path) && /\benv(?:ironment)?\b|NIGEL_|TMPDIR/.test(text))
      environmentNames(text, inputs)
  const entries: string[] = []
  for (const { name, setting } of rows(await readFile(page, 'utf8')))
    if (setting === undefined) entries.push(name)
  expect(entries.sort()).toEqual([...inputs].sort())
})

test('local settings and limits agree with startup help and the enforced units', async () => {
  async function options(args: string[]) {
    const lines: string[] = []
    const status = await runCli([...args, '--help', '--json'], {
      env: {},
      stdout: (line) => lines.push(line),
      stderr: (line) => expect.fail(line),
    })
    expect(status).toBe(0)
    const help: ReturnType<typeof parse>['help'] = JSON.parse(lines.join(''))
    return help.options
  }
  const globals = new Set((await options([])).map(({ name }) => name))
  const expected = (await options(['up']))
    .filter(({ name }) => !globals.has(name))
    .map(({ name, default: value }) => `${name}: ${value ?? 'unset'}`)
  const { runner, tools, run, local, definition, engine } = defaults
  expected.push(
    `Masking minimum: ${runner.maskedChars} Unicode code points`,
    `Setup or start command: ${runner.setupMs / 60000} min`,
    `Action: ${definition.actionTimeout / 60000} min`,
    `Agent: ${run.agentTimeMs / 3600000} h`,
    `Agent startup: ${runner.startMs / 60000} min`,
    `First sign of work from an agent: ${runner.firstEventMs / 60000} min`,
    `Silence from a working agent: ${runner.silenceFailureMs / 60000} min`,
    `Work after a valid result: ${runner.afterResultMs / 60000} min`,
    `Entries of one stage per task: ${engine.stageEntries}`,
    `Result file of an action: ${run.resultBytes / 1024} KiB`,
    `Idle session waiting for answers: ${local.warmMs / 3600000} h`,
    `One file: ${tools.fileBytes / 1024 ** 2} MiB`,
    `All files of a task: ${tools.taskFileBytes / 1024 ** 3} GiB`,
    `Paths per task: ${tools.paths}`,
    `One path: ${tools.pathBytes} UTF-8 bytes`,
  )
  const entries: string[] = []
  for (const { name, setting } of rows(await readFile(page, 'utf8')))
    if (setting !== undefined) entries.push(`${name}: ${setting}`)
  expect(entries.sort()).toEqual(expected.sort())
})
