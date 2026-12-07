import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { describe, expect, test } from 'vitest'
import {
  checkValue,
  compileSchema,
  type DeclaredSchema,
} from '../../src/definition/declared-schema.ts'

// Checking a value against a declared schema: the one function that judges
// a result, at validation and when a run hands one in.

const declared = (schema: unknown): DeclaredSchema => {
  const { schema: compiled, findings } = compileSchema(schema)
  if (compiled === undefined) {
    throw new Error(`the schema does not compile: ${JSON.stringify(findings)}`)
  }
  return compiled
}

const text = (more: Record<string, unknown>) => ({
  type: 'object',
  properties: { x: { type: 'string', ...more } },
})

describe('a value checked against a declared schema', () => {
  test('that fits gives nothing', () => {
    expect(
      checkValue(declared(text({ maxLength: 3 })), { x: 'abc' }),
    ).toBeUndefined()
  })

  test('that does not fit gives the first part that does not fit, with its path and a message', () => {
    expect(
      checkValue(
        declared({
          type: 'object',
          required: ['x'],
          properties: { x: { type: 'integer' } },
        }),
        { x: 'two' },
      ),
    ).toEqual({ path: '/x', message: 'must be integer' })
  })

  test('that misses a required field is refused at the whole value', () => {
    expect(
      checkValue(declared({ type: 'object', required: ['x'] }), {}),
    ).toEqual({ path: '/', message: "must have required property 'x'" })
  })

  test('stops at the first error: a text that is too long and does not fit its pattern gives the length only', () => {
    expect(
      checkValue(declared(text({ maxLength: 3, pattern: '^b+$' })), {
        x: 'aaaa',
      }),
    ).toEqual({ path: '/x', message: 'must NOT have more than 3 characters' })
  })

  test('runs ^(a|aa)+$ next to maxLength 1000 on 1,000 characters that do not fit in milliseconds', () => {
    const schema = declared(text({ maxLength: 1000, pattern: '^(a|aa)+$' }))
    const started = performance.now()
    const mismatch = checkValue(schema, { x: `${'a'.repeat(999)}b` })
    expect(performance.now() - started).toBeLessThan(100)
    expect(mismatch).toMatchObject({ path: '/x' })
    expect(checkValue(schema, { x: 'a'.repeat(1000) })).toBeUndefined()
  })

  test('runs two patterns of one schema each as itself', () => {
    const schema = declared({
      type: 'object',
      properties: {
        a: { type: 'string', maxLength: 10, pattern: '^a+$' },
        b: { type: 'string', maxLength: 10, pattern: '^b+$' },
      },
    })
    expect(checkValue(schema, { a: 'aaa', b: 'aaa' })).toMatchObject({
      path: '/b',
    })
    expect(checkValue(schema, { a: 'aaa', b: 'bbb' })).toBeUndefined()
  })

  test('finds a pattern somewhere in the text, as the dialect has it', () => {
    const schema = declared(text({ maxLength: 10, pattern: 'b+' }))
    expect(checkValue(schema, { x: 'abbc' })).toBeUndefined()
  })

  test('lets every value pass a format', () => {
    expect(
      checkValue(declared(text({ format: 'email' })), { x: 'no address' }),
    ).toBeUndefined()
  })
})

describe('the keywords of the dialect 2020-12', () => {
  // The core vocabulary, each keyword in a schema that the library takes.
  const core: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ['$schema', { $schema: 'https://json-schema.org/draft/2020-12/schema' }],
    ['$id', { $id: 'https://acme.example/schemas/report' }],
    ['$anchor', { $anchor: 'report' }],
    ['$ref', { $defs: { x: { type: 'string' } }, $ref: '#/$defs/x' }],
    ['$dynamicAnchor', { $dynamicAnchor: 'report' }],
    ['$dynamicRef', { $dynamicAnchor: 'report', $dynamicRef: '#report' }],
    [
      '$vocabulary',
      {
        $vocabulary: {
          'https://json-schema.org/draft/2020-12/vocab/core': true,
        },
      },
    ],
    ['$comment', { $comment: 'A report of the plan.' }],
    ['$defs', { $defs: { x: { type: 'string' } } }],
  ]

  test.each(core)('%s of the core vocabulary is taken', (_, keyword) => {
    const { schema, findings } = compileSchema({
      type: 'object',
      ...keyword,
      properties: { x: { type: 'string' } },
    })
    expect(findings).toEqual([])
    expect(schema).toBeDefined()
  })

  test('a reference to an anchor checks the value against the anchored part', () => {
    const schema = declared({
      type: 'object',
      $defs: { plan: { $anchor: 'plan', type: 'string' } },
      properties: { x: { $ref: '#plan' } },
    })
    expect(checkValue(schema, { x: 'a plan' })).toBeUndefined()
    expect(checkValue(schema, { x: 2 })).toMatchObject({ path: '/x' })
  })

  test('an anchor that is no name does not compile', () => {
    const { schema, findings } = compileSchema({
      type: 'object',
      $anchor: '1 plan',
    })
    expect(schema).toBeUndefined()
    expect(findings).toMatchObject([
      { level: 'error', code: 'result_schema', path: ['$anchor'] },
    ])
  })
})

describe('a declared schema that does not compile', () => {
  test('gives no schema to check with, and says why', () => {
    const { schema, findings } = compileSchema({
      type: 'object',
      properties: { x: { type: 'strnig' } },
    })
    expect(schema).toBeUndefined()
    expect(findings).toMatchObject([
      {
        level: 'error',
        code: 'result_schema',
        path: ['properties', 'x', 'type'],
      },
    ])
  })
})

describe('compiling many schemas', () => {
  // A schema with a pattern of its own, as one definition after another
  // brings them to a process that lives long.
  const withPattern = (index: number) =>
    text({ maxLength: 100, pattern: `^a${index}$` })

  test('keeps no more memory after thousands of schemas, each with a pattern of its own', () => {
    setFlagsFromString('--expose-gc')
    const gc = runInNewContext('gc') as () => void
    const heap = () => {
      gc()
      gc()
      return process.memoryUsage().heapUsed
    }
    for (let index = 0; index < 500; index++) compileSchema(withPattern(index))
    const before = heap()
    for (let index = 500; index < 3_500; index++) {
      compileSchema(withPattern(index))
    }
    // Each compile keeps about 12 KB while the library holds it.
    expect((heap() - before) / (1024 * 1024)).toBeLessThan(20)
  })

  test('a schema compiled before thousands of others still checks a value', () => {
    const first = declared(withPattern(0))
    for (let index = 1; index < 2_500; index++)
      compileSchema(withPattern(index))
    expect(checkValue(first, { x: 'a0' })).toBeUndefined()
    expect(checkValue(first, { x: 'a1' })).toMatchObject({ path: '/x' })
    expect(checkValue(declared(withPattern(1)), { x: 'a1' })).toBeUndefined()
  })
})
