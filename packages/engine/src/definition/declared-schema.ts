import {
  Ajv2020,
  type ErrorObject,
  type ValidateFunction,
} from 'ajv/dist/2020.js'
import { Result } from 'effect'
import { codeLimits, definitionLimits } from './limits.ts'
import { compilePattern } from './pattern.ts'
import { type Fault, pointer } from './problem.ts'
import { counted, didYouMean, listed, quoted } from './words.ts'

// Declared schemas: the one module that names the schema library, so that
// every check of a value against a declared schema goes through one
// function. In 0.1 a declared schema is the `result` of a stage. The
// library runs every pattern on nigel's pattern engine, it is never asked
// for all errors of a check, so a length is checked before a pattern runs,
// and it does not check formats.

// A declared schema that compiled, ready to check a value with
// `checkValue`. It shows nothing of the library: the code that checks a
// value is held in this module, so only `checkValue` runs it.
export interface DeclaredSchema {
  readonly kind: 'declared schema'
}

const validators = new WeakMap<DeclaredSchema, ValidateFunction>()

// What compiling a schema found, each at its path inside the schema.
export interface SchemaFinding extends Fault {
  readonly level: 'error' | 'warning'
}

export interface CompiledSchema {
  // Nothing when the schema does not compile.
  readonly schema: DeclaredSchema | undefined
  readonly findings: ReadonlyArray<SchemaFinding>
}

// The first part of a value that does not fit its schema: its path, a JSON
// pointer, and a message.
export interface Mismatch {
  readonly path: string
  readonly message: string
}

// The pattern engine, as the schema library takes it. A pattern that the
// engine does not take throws, so the schema does not compile. The library
// reads `code` only when it writes the code of a schema out as text, which
// nigel never asks for; it must not be "new RegExp", or the library would
// make the patterns itself.
const patternEngine = Object.assign(
  (source: string) => {
    const compiled = compilePattern(source)
    if (Result.isFailure(compiled)) throw compiled.failure
    return compiled.success
  },
  { code: 'compilePattern' },
)

// One instance for many schemas. Why: making an instance compiles the
// meta-schemas, which takes several milliseconds. The schema that a compile
// adds to it is removed after each compile, so one definition never sees a
// schema of another. The instance still keeps the code of every schema that
// it compiled, so after a number of them a new instance takes its place. A
// schema compiled before still checks values with the code of its own.
const newLibrary = () =>
  new Ajv2020({
    allErrors: false,
    validateFormats: false,
    addUsedSchema: false,
    strictSchema: true,
    strictNumbers: true,
    strictTypes: false,
    strictTuples: false,
    strictRequired: false,
    logger: false,
    code: { regExp: patternEngine },
    // `$anchor` is a keyword of the core vocabulary. The library resolves a
    // reference to it, and its meta-schema checks its form, but no rule of
    // the library holds it, so strict mode would refuse it as unknown.
  }).addKeyword({ keyword: '$anchor', schemaType: 'string' })
let library = newLibrary()
let compiled = 0

// Compiles a declared schema and checks its limits. It does not throw.
export function compileSchema(schema: unknown): CompiledSchema {
  if (!library.validateSchema(schema as object)) {
    const [error] = library.errors ?? []
    const path = segments(error?.instancePath ?? '')
    // The other faults of the schema are reported as well, but none at,
    // above or below the place that does not compile.
    const beside = findingsIn(schema, []).filter(
      (finding) => !nested(finding.path, path) && !nested(path, finding.path),
    )
    return {
      schema: undefined,
      findings: [
        {
          level: 'error',
          code: 'result_schema',
          path,
          message: `the schema does not compile: ${metaMessage(error)}`,
        },
        ...beside,
      ],
    }
  }
  const findings = findingsIn(schema, [])
  if (findings.some(({ code }) => code === 'result_schema')) {
    return { schema: undefined, findings }
  }
  if (compiled >= codeLimits.schemasPerLibrary) {
    library = newLibrary()
    compiled = 0
  }
  compiled++
  try {
    const declared: DeclaredSchema = Object.freeze({ kind: 'declared schema' })
    validators.set(declared, library.compile(schema as object))
    return { schema: declared, findings }
  } catch (error) {
    return {
      schema: undefined,
      findings: [
        ...findings,
        {
          level: 'error',
          code: 'result_schema',
          path: [],
          message: `the schema does not compile: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
    }
  } finally {
    library.removeSchema()
  }
}

// Checks a value against a declared schema: nothing when it fits, and
// otherwise the first part that does not fit. Every check of a value
// against a declared schema goes through this function.
export function checkValue(
  schema: DeclaredSchema,
  value: unknown,
): Mismatch | undefined {
  const validate = validators.get(schema)
  if (validate === undefined) {
    throw new Error('checkValue takes a schema that compileSchema gave')
  }
  if (validate(value)) return undefined
  const [error] = validate.errors ?? []
  if (error === undefined) {
    return { path: '/', message: 'does not fit the schema' }
  }
  const extra = error.params.additionalProperty
  return {
    path: error.instancePath === '' ? '/' : error.instancePath,
    message:
      typeof extra === 'string'
        ? `${error.message}: ${quoted(extra)}`
        : (error.message ?? 'does not fit the schema'),
  }
}

// The message of the first error of a schema against the meta-schema.
function metaMessage(error: ErrorObject | undefined): string {
  if (error === undefined) return 'it does not fit the meta-schema'
  const allowed = error.params.allowedValues
  const where = error.instancePath === '' ? 'the schema' : error.instancePath
  return Array.isArray(allowed)
    ? `${where} ${error.message}: ${listed(allowed.map(String), 'or')}`
    : `${where} ${error.message}`
}

// The keys of a JSON pointer that the library gives, `` for the whole.
function segments(path: string): ReadonlyArray<string> {
  return path === ''
    ? []
    : path
        .slice(1)
        .split('/')
        .map((key) => key.replaceAll('~1', '/').replaceAll('~0', '~'))
}

// The keywords whose value is one schema, a map of schemas, or a list of
// schemas. The walk follows them to every part of a schema.
const oneSchema = [
  'additionalProperties',
  'propertyNames',
  'items',
  'contains',
  'not',
  'if',
  'then',
  'else',
  'unevaluatedItems',
  'unevaluatedProperties',
  'contentSchema',
]
const mapOfSchemas = [
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'dependentSchemas',
]
const listOfSchemas = ['allOf', 'anyOf', 'oneOf', 'prefixItems']

type SchemaMap = { readonly [key: string]: unknown }

function isMap(value: unknown): value is SchemaMap {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// The keywords that the dialect knows.
const keywords = Object.keys(library.RULES.keywords)

const limit = counted(definitionLimits.patternLength)

// What the walk finds in one part of a schema and in every part inside it:
// a keyword that the dialect does not know, a pattern that the engine does
// not take, a limit that is missing, and each `format`.
function findingsIn(
  schema: unknown,
  path: ReadonlyArray<string>,
): Array<SchemaFinding> {
  if (!isMap(schema)) return []
  const found: Array<SchemaFinding> = []
  const at = (key: string, ...more: Array<string>) => [...path, key, ...more]
  for (const key of Object.keys(schema)) {
    if (keywords.includes(key)) continue
    const hint = didYouMean(key, keywords)
    found.push({
      level: 'error',
      code: 'result_schema',
      path: at(key),
      message: `${quoted(key)} is not a keyword of the dialect 2020-12 of JSON Schema`,
      ...(hint === undefined ? {} : { hint }),
    })
  }
  const { pattern, patternProperties, propertyNames, maxLength } = schema
  if (typeof pattern === 'string') {
    found.push(...patternFindings(pattern, at('pattern')))
    const bounded =
      typeof maxLength === 'number' &&
      maxLength <= definitionLimits.patternLength
    if (!bounded) {
      found.push({
        level: 'error',
        code: 'schema_limit',
        path: typeof maxLength === 'number' ? at('maxLength') : at('pattern'),
        message: `a pattern needs a maxLength of at most ${limit} next to it, so that a text is measured before the pattern reads it`,
        hint: `Add maxLength: ${limit}, or less.`,
      })
    }
  }
  if (isMap(patternProperties)) {
    for (const key of Object.keys(patternProperties)) {
      found.push(...patternFindings(key, at('patternProperties', key)))
    }
    const names = isMap(propertyNames) ? propertyNames.maxLength : undefined
    if (
      !(typeof names === 'number' && names <= definitionLimits.patternLength)
    ) {
      found.push({
        level: 'error',
        code: 'schema_limit',
        path: at('patternProperties'),
        message: `patternProperties needs propertyNames with a maxLength of at most ${limit} next to it, so that a name is measured before a pattern reads it`,
        hint: `Add propertyNames: { maxLength: ${limit} }, or less.`,
      })
    }
  }
  if (schema.uniqueItems === true && typeof schema.maxItems !== 'number') {
    found.push({
      level: 'error',
      code: 'schema_limit',
      path: at('uniqueItems'),
      message:
        'uniqueItems needs a maxItems next to it, so that the items compared with each other are bounded',
      hint: 'Add maxItems, such as maxItems: 100.',
    })
  }
  if (Object.hasOwn(schema, 'format')) {
    found.push({
      level: 'warning',
      code: 'format_not_checked',
      path: at('format'),
      message:
        'a format is a note and is not checked; write a pattern where the value needs a check',
    })
  }
  for (const key of oneSchema) {
    if (Object.hasOwn(schema, key))
      found.push(...findingsIn(schema[key], at(key)))
  }
  for (const key of mapOfSchemas) {
    const map = schema[key]
    if (!Object.hasOwn(schema, key) || !isMap(map)) continue
    for (const [name, inner] of Object.entries(map)) {
      found.push(...findingsIn(inner, at(key, name)))
    }
  }
  for (const key of listOfSchemas) {
    const list = schema[key]
    if (!Object.hasOwn(schema, key) || !Array.isArray(list)) continue
    for (const [index, inner] of list.entries()) {
      found.push(...findingsIn(inner, at(key, String(index))))
    }
  }
  return found
}

function patternFindings(
  source: string,
  path: ReadonlyArray<string>,
): ReadonlyArray<SchemaFinding> {
  const compiled = compilePattern(source)
  if (Result.isSuccess(compiled)) return []
  return [
    {
      level: 'error',
      code: 'result_schema',
      path,
      message: `the pattern ${quoted(source)} is not taken by the pattern engine: ${compiled.failure.message}`,
    },
  ]
}

// What the checks of names and types know about a value, from its schema.
// `unknown`: nothing is known, and every name below it is accepted.
export type ValueShape = (
  | {
      readonly type: 'object'
      // The fields by name. Why a Map: a name such as `__proto__` finds
      // nothing that the map does not hold.
      readonly fields: ReadonlyMap<string, ValueShape>
      // True when it holds other fields as well, of which nothing is known.
      readonly open?: boolean
      // The fields that a valid value may leave out: the declared ones that
      // `required` does not list. Nothing when every field is always there.
      readonly optional?: ReadonlySet<string>
    }
  | { readonly type: 'list'; readonly items: ValueShape }
  | { readonly type: 'text' | 'integer' | 'boolean' }
  | {
      readonly type: 'unknown'
      // True when the value is a number, which is all that is known of it:
      // it may have a fraction, and nothing below it has a name.
      readonly number?: true
    }
) & {
  // True when the value can also be `null`: its `type` lists one type and
  // `"null"`. A value of which nothing else is known can have it as well,
  // such as a number that can be `null`.
  readonly canBeNull?: true
}

// A part of a schema below which names and types are not checked, and the
// keyword that stands in the way: `oneOf`, `anyOf`, `allOf`, `$ref`,
// `additionalProperties`, `patternProperties`, `properties` for an object
// that declares none, `items` for a list that declares none, `prefixItems`
// for a list that declares its first items apart, or `type` for a part that
// declares no single type. `path` names that keyword, or the
// key that the part does not have.
export interface UnknownPart {
  readonly path: ReadonlyArray<string>
  readonly keyword: string
}

export interface DeclaredShape {
  readonly shape: ValueShape
  readonly unknownParts: ReadonlyArray<UnknownPart>
}

// The shape of a value as far as a schema that compiles declares it. An
// object with `properties` gives its fields, a list gives the shape of its
// `items`, and a text, a whole number and true or false give their type.
// Nothing is known about everything else: a number, a schema without one
// `type`, a part under `anyOf`, `oneOf`, `allOf` or `$ref`, an object
// without `properties`, an object that allows other properties, and the
// items of a list with `prefixItems`.
//
// A `type` that lists one type and `"null"`, in either order, is read as
// that type, which can also be `null`. Why this form only: it is how
// authors write a field that may hold no value. A branch `{ type: "null" }`
// under `anyOf` or `oneOf` and a list of two types besides `"null"` stay
// parts of which nothing is known.
export function shapeOf(schema: unknown): DeclaredShape {
  const unknownParts: Array<UnknownPart> = []
  const unknown: ValueShape = { type: 'unknown' }
  const walk = (part: unknown, path: ReadonlyArray<string>): ValueShape => {
    if (!isMap(part)) return unknown
    for (const keyword of ['oneOf', 'anyOf', 'allOf', '$ref']) {
      if (Object.hasOwn(part, keyword)) {
        unknownParts.push({ path: [...path, keyword], keyword })
        return unknown
      }
    }
    const listed: ReadonlyArray<unknown> = Array.isArray(part.type)
      ? part.type
      : [part.type]
    const [one, other, ...more] = listed
    if (more.length === 0 && other !== undefined && one !== other) {
      const type = one === 'null' ? other : other === 'null' ? one : undefined
      if (type !== undefined) {
        return { ...typed(part, type, path), canBeNull: true }
      }
    }
    return typed(part, listed.length === 1 ? one : undefined, path)
  }
  // The shape of a part of this one type.
  const typed = (
    part: SchemaMap,
    type: unknown,
    path: ReadonlyArray<string>,
  ): ValueShape => {
    switch (type) {
      case 'string':
        return { type: 'text' }
      case 'integer':
        return { type: 'integer' }
      case 'boolean':
        return { type: 'boolean' }
      case 'array':
        // `prefixItems` declares the first items apart, so `items` is not
        // the schema of every item.
        if (Object.hasOwn(part, 'prefixItems')) {
          unknownParts.push({
            path: [...path, 'prefixItems'],
            keyword: 'prefixItems',
          })
          return { type: 'list', items: unknown }
        }
        if (!isMap(part.items)) {
          unknownParts.push({ path: [...path, 'items'], keyword: 'items' })
          return { type: 'list', items: unknown }
        }
        return { type: 'list', items: walk(part.items, [...path, 'items']) }
      case 'object': {
        for (const keyword of ['additionalProperties', 'patternProperties']) {
          if (Object.hasOwn(part, keyword) && part[keyword] !== false) {
            if (keyword === 'patternProperties' && !isMap(part[keyword])) {
              continue
            }
            unknownParts.push({ path: [...path, keyword], keyword })
            return unknown
          }
        }
        // An object that allows no other property and names none has no
        // field, as the result of an agent stage without `result`.
        const { properties = part.additionalProperties === false ? {} : 0 } =
          part
        if (!isMap(properties)) {
          unknownParts.push({
            path: [...path, 'properties'],
            keyword: 'properties',
          })
          return unknown
        }
        const fields = new Map(
          Object.entries(properties).map(([name, inner]) => [
            name,
            walk(inner, [...path, 'properties', name]),
          ]),
        )
        const required: ReadonlyArray<unknown> = Array.isArray(part.required)
          ? part.required
          : []
        const optional = new Set(
          [...fields.keys()].filter((name) => !required.includes(name)),
        )
        return optional.size === 0
          ? { type: 'object', fields }
          : { type: 'object', fields, optional }
      }
      case undefined:
        unknownParts.push({ path: [...path, 'type'], keyword: 'type' })
        return unknown
      case 'number':
        return { type: 'unknown', number: true }
      default:
        // `null`: nothing below it has a name.
        return unknown
    }
  }
  const shape = walk(schema, [])
  return { shape, unknownParts }
}

// The JSON pointer of a path inside a schema that stands at `at` in a file.
export function inside(at: string, path: ReadonlyArray<string>): string {
  const below = pointer(path)
  if (below === '/') return at
  return at === '/' ? below : `${at}${below}`
}

// Whether `inner` is `outer` or lies below it.
function nested(
  inner: ReadonlyArray<string>,
  outer: ReadonlyArray<string>,
): boolean {
  return outer.every((segment, index) => inner[index] === segment)
}
