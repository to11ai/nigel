import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { publishedSchemas } from '../../src/definition/json-schema.ts'
import { stageKinds } from '../../src/definition/stage.ts'
import { prose, referenceDrift } from '../helpers/docs.ts'
import { repositoryRoot } from './source.ts'

interface Schema {
  properties?: Record<string, Schema>
  anyOf?: Schema[]
  items?: Schema
  additionalProperties?: Schema | false
  enum?: (string | boolean)[]
  pattern?: string
  $ref?: string
}

function inventory() {
  const entries = new Set<string>()
  function visit(node: Schema, path: string) {
    // Why: a reference is not followed here, so its target must be visited below.
    if (node.$ref)
      expect(['#/$defs/Stage', '#/$defs/Artifact']).toContain(node.$ref)
    for (const [name, value] of Object.entries(node.properties ?? {})) {
      const key = `${path}.${name}`
      entries.add(key)
      visit(value, key)
    }
    for (const value of node.enum ?? []) entries.add(`${path}=${value}`)
    // Why the pattern: a failed run names its cause, so the closed set of
    // decision reasons has no enum.
    const reasons = /^\^\(\?:([a-z_|]+)\|run_failed:/.exec(
      node.pattern ?? '',
    )?.[1]
    if (reasons)
      for (const reason of [...reasons.split('|'), 'run_failed:<reason>'])
        entries.add(`${path}=${reason}`)
    for (const option of node.anyOf ?? []) visit(option, path)
    if (node.items) visit(node.items, path)
    if (node.additionalProperties) visit(node.additionalProperties, path)
  }

  for (const [file, schema] of Object.entries(publishedSchemas))
    visit(schema, file)
  // Why visit the two named unions separately: a loop refers to Stage again,
  // and a key such as timeout belongs to only one kind at stage level.
  const definitions = publishedSchemas.project.$defs as Record<string, Schema>
  for (const [name, schema] of Object.entries(definitions)) {
    if (name !== 'Stage') visit(schema, name.toLowerCase())
    else {
      for (const stage of schema.anyOf ?? []) {
        const kind = stageKinds.find((k) => stage.properties?.[k])
        visit(stage, `stage.${kind}`)
      }
    }
  }
  return [...entries]
}

test('the definition tables match v1 keys by file and stage kind, including nested keys and choices', async () => {
  const page = await readFile(
    join(repositoryRoot, 'docs/user/reference/definitions.md'),
    'utf8',
  )
  const entries: string[] = []
  let scope = ''
  for (const { line } of prose(page)) {
    const header = /^\| (\w+) key \|/.exec(line)?.[1]
    if (header) scope = header.toLowerCase()
    if (!line.startsWith('| ') || header || line.startsWith('| ---')) continue
    const [name, on, description] = line.slice(2, -2).split(' | ')
    const key = /^`([^`]+)`$/.exec(name ?? '')?.[1]
    expect(key, line).toBeDefined()
    const kinds = on === 'all' ? stageKinds : (on ?? '').split(', ')
    const places = scope === 'stage' ? kinds.map((k) => `stage.${k}`) : [scope]
    const choices = /(?:Choices|Failure names): ([^.]+)\./.exec(
      description ?? on ?? '',
    )?.[1]
    for (const place of places) {
      entries.push(`${place}.${key}`)
      for (const [, value] of choices?.matchAll(/`([^`]+)`/g) ?? [])
        entries.push(`${place}.${key}=${value}`)
    }
  }
  expect(referenceDrift(inventory(), entries)).toEqual({
    missing: [],
    stale: [],
    repeated: [],
  })
})
