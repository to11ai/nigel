import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import agent from '../../schemas/v1/agent.json' with { type: 'json' }
import { Actor, Trust } from '../../src/store/event.ts'
import { eventTypes } from '../../src/store/event-types.ts'
import { prose, referenceDrift } from '../helpers/docs.ts'
import { repositoryRoot } from './source.ts'

const page = join(repositoryRoot, 'docs/user/reference/events.md')

test('the event tables cover each published type, class and payload version', async () => {
  const expected = Object.entries(eventTypes).map(
    ([type, schema]) => `${schema.class}: ${type}.v${schema.v}`,
  )
  const entries: string[] = []
  let group = ''
  for (const { line } of prose(await readFile(page, 'utf8'))) {
    if (line.startsWith('## ')) {
      group =
        /^## (Process|Stream) events$/.exec(line)?.[1]?.toLowerCase() ?? ''
    }
    const row = /^\| `([^`]+)` \| (\d+) \| .+ \|$/.exec(line)
    if (row) entries.push(`${group}: ${row[1]}.v${row[2]}`)
  }
  expect(referenceDrift(expected, entries)).toEqual({
    missing: [],
    stale: [],
    repeated: [],
  })
})

test('the permissions tables distinguish recognised actors, rules and recorded decisions', async () => {
  const permission = eventTypes['permission.decided'].payload.fields
  const rules = agent.properties.permissions.items.properties
  const fields = {
    'actor.kind': Actor.fields.kind.literals,
    trust: Trust.literals,
    role: eventTypes['gate.opened'].payload.fields.role.literals,
    reason: eventTypes['gate.refused'].payload.fields.reason.literals,
    kind: permission.kind.literals,
    decision: permission.decision.literals,
    'permissions.decision': rules.decision.enum,
  }
  const expected = Object.entries(fields).flatMap(([field, values]) =>
    values.map((value) => `${field}: ${value}`),
  )
  const entries: string[] = []
  for (const { line } of prose(await readFile(page, 'utf8'))) {
    const row = /^\| `([^`]+)` \| (`[^|]+`) \| .+ \|$/.exec(line)
    if (!row) continue
    for (const [, value] of row[2]?.matchAll(/`([^`]+)`/g) ?? []) {
      entries.push(`${row[1]}: ${value}`)
    }
  }
  expect(referenceDrift(expected, entries)).toEqual({
    missing: [],
    stale: [],
    repeated: [],
  })
})
