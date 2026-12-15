import { describe, expect, test } from 'vitest'
import { publishedSchemas } from '../../src/definition/json-schema.ts'
import { stageKinds } from '../../src/definition/stage.ts'

// The JSON Schemas that an editor reads are committed under schemas/v1. Run
// the tests in update mode (`pnpm --filter @nigel/engine test -u`) to write
// them again from the code.
const names = ['project', 'agent', 'environment', 'signal', 'case'] as const

describe('the published JSON Schemas', () => {
  test.each(names)(
    'the committed %s schema is the one the code generates',
    async (name) => {
      await expect(
        `${JSON.stringify(publishedSchemas[name], null, 2)}\n`,
      ).toMatchFileSnapshot(`../../schemas/v1/${name}.json`)
    },
  )

  test.each(names)(
    'the %s schema names the dialect 2020-12 and has no $id',
    (name) => {
      const schema = publishedSchemas[name]
      expect(schema.$schema).toBe(
        'https://json-schema.org/draft/2020-12/schema',
      )
      expect(schema).not.toHaveProperty('$id')
    },
  )

  test.each(names)(
    'the %s schema refuses unknown keys in every map with named keys',
    (name) => {
      const open = mapsIn(publishedSchemas[name])
        .filter(({ schema }) => schema.additionalProperties !== false)
        .map(({ at }) => at)
      expect(open).toEqual([])
    },
  )

  test.each(names)('every key of the %s schema has a description', (name) => {
    const bare = mapsIn(publishedSchemas[name]).flatMap(({ at, schema }) =>
      Object.entries(schema.properties as object)
        .filter(([, key]) => typeof key?.description !== 'string')
        .map(([key]) => `${at}/properties/${key}`),
    )
    expect(bare).toEqual([])
  })

  test('the key schema of the project schema takes v1 and tells the author to write it', () => {
    expect(
      schemaAt(publishedSchemas.project, '/properties/schema'),
    ).toMatchObject({
      enum: ['v1'],
      description: 'The version of the definition language. Write v1.',
    })
  })

  test.each([
    ['project', '/properties/budget/properties/duration'],
    ['project', '/properties/retention/properties/stream'],
    ['agent', '/properties/budget/properties/duration'],
    ['environment', '/properties/warm'],
  ] as const)(
    'a duration in the %s schema at %s keeps its pattern',
    (name, at) => {
      const { pattern } = schemaAt(publishedSchemas[name], at)
      expect(typeof pattern).toBe('string')
      const duration = new RegExp(pattern as string, 'u')
      expect(
        ['45m', '14d', '250ms'].filter((text) => duration.test(text)),
      ).toEqual(['45m', '14d', '250ms'])
      expect(
        ['soon', '0m', '45', '1.5h'].filter((text) => duration.test(text)),
      ).toEqual([])
    },
  )

  test('a stage of the project schema is one of the five kinds, each with its keys', () => {
    const project = publishedSchemas.project
    const stage = resolved(
      project,
      schemaAt(
        project,
        '/properties/process/properties/stages/additionalProperties',
      ),
    )
    const common = ['description', 'needs', 'when']
    const outcome = ['passes', 'stops']
    const variables = ['with', 'env', 'files', 'artifacts']
    expect(kindsOf(project, stage, stageKinds)).toEqual({
      agent: [
        ...common,
        'agent',
        'prompt',
        'result',
        'skills',
        'reads',
        ...variables,
        ...outcome,
      ].sort(),
      run: [
        ...common,
        'run',
        'environment',
        'timeout',
        'repeatable',
        'secrets',
        'could_not_run',
        'result',
        ...variables,
        ...outcome,
      ].sort(),
      approval: [...common, 'approval', ...outcome].sort(),
      signal: [...common, 'signal', ...outcome].sort(),
      loop: [...common, 'loop'].sort(),
    })
  })

  test('a stage inside a loop is one of the same five kinds', () => {
    const project = publishedSchemas.project
    const stage = resolved(
      project,
      schemaAt(
        project,
        '/properties/process/properties/stages/additionalProperties',
      ),
    )
    const loop = memberWith(project, stage, 'loop')
    const inner = resolved(
      project,
      schemaAt(
        resolved(project, schemaAt(loop, '/properties/loop')),
        '/properties/stages/additionalProperties',
      ),
    )
    expect(kindsOf(project, inner, stageKinds)).toEqual(
      kindsOf(project, stage, stageKinds),
    )
  })

  test('an artifact of an agent stage is a link, a document or a file, each with its keys', () => {
    const project = publishedSchemas.project
    const stage = resolved(
      project,
      schemaAt(
        project,
        '/properties/process/properties/stages/additionalProperties',
      ),
    )
    const artifacts = schemaAt(
      memberWith(project, stage, 'agent'),
      '/properties/artifacts/items',
    )
    expect(
      kindsOf(project, resolved(project, artifacts), [
        'url',
        'document',
        'file',
      ]),
    ).toEqual({
      url: ['title', 'url'],
      document: ['document', 'title'],
      file: ['file', 'title'],
    })
  })
})

type JsonObject = { readonly [keyword: string]: unknown }

// A schema with its `$ref` into `$defs` followed.
function resolved(root: object, schema: JsonObject): JsonObject {
  const ref = schema.$ref
  if (typeof ref !== 'string') return schema
  return resolved(root, schemaAt(root, ref.slice(1)))
}

// The members of a union by the kind key that each holds, with the keys of
// each member.
function kindsOf(
  root: object,
  union: JsonObject,
  kindKeys: ReadonlyArray<string>,
): Record<string, ReadonlyArray<string>> {
  const members = (union.anyOf as ReadonlyArray<JsonObject>).map((member) =>
    resolved(root, member),
  )
  return Object.fromEntries(
    members.map((member) => {
      const keys = Object.keys(member.properties as object)
      return [
        kindKeys.filter((key) => keys.includes(key)).join(' '),
        keys.sort(),
      ]
    }),
  )
}

function memberWith(root: object, union: JsonObject, key: string): JsonObject {
  const member = (union.anyOf as ReadonlyArray<JsonObject>)
    .map((inner) => resolved(root, inner))
    .find((inner) => Object.hasOwn(inner.properties as object, key))
  if (member === undefined) throw new Error(`no member has the key ${key}`)
  return member
}

// The schema at a JSON pointer inside a published schema.
function schemaAt(
  schema: object,
  at: string,
): { readonly [keyword: string]: unknown } {
  return at
    .split('/')
    .slice(1)
    .reduce(
      (inner: Record<string, unknown>, token) =>
        inner[token] as Record<string, unknown>,
      schema as Record<string, unknown>,
    )
}

interface Found {
  // Where the schema lies in the published file, as a JSON pointer.
  readonly at: string
  readonly schema: { readonly [keyword: string]: unknown }
}

// Every schema inside a JSON Schema that names the keys of a map.
function mapsIn(schema: unknown, at = ''): ReadonlyArray<Found> {
  if (typeof schema !== 'object' || schema === null) return []
  const inner = Object.entries(schema).flatMap(([keyword, value]) =>
    mapsIn(value, `${at}/${keyword}`),
  )
  return 'properties' in schema ? [{ at, schema }, ...inner] : inner
}
