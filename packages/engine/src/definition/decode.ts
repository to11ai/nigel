import { Effect, Result, Schema, SchemaAST, SchemaIssue } from 'effect'
import { pointer } from './problem.ts'
import { ResultSchemas } from './result.ts'

// Reads the value of a file with the schema of its file type, key by key.
// Each key of a map is read with the schema of that key, so a key that does
// not fit costs that key only, and the other keys are read with their
// defaults. Why not one decode of the whole value: a decode that fails gives
// no value at all, and every check after it would have nothing to read.

// A place in a value: the keys down to it, as in the path of a problem.
export type Path = ReadonlyArray<string>

export interface DecodedKeyByKey {
  // What was read. It is nothing when the value as a whole was not read.
  readonly value: unknown
  // What did not fit, each issue from the top of the value.
  readonly issues: ReadonlyArray<SchemaIssue.Issue>
  // The places that were not read. Nothing below such a place was read.
  readonly unread: ReadonlyArray<Path>
}

// Every fault of a value, and a key that its place does not have is a fault.
// A fault keeps the value that did not fit, so that its message can name
// what was written and a list under `on` is told apart from other values
// (later.ts).
const options = {
  errors: 'all',
  onExcessProperty: 'error',
  reportInput: true,
} as const

// `skipped` names the places, as JSON pointers, that are not read because
// of a fault that was found before, such as a YAML tag. They give no further
// problem. A value that is read as a whole, such as a schema of a result, is
// not read when such a place lies inside it, because it would hold the
// value as YAML read it.
export function decodeKeyByKey(
  schema: Schema.Top,
  input: unknown,
  schemas: ResultSchemas['Service'],
  skippedPlaces: ReadonlySet<string>,
): DecodedKeyByKey {
  const issues: Array<SchemaIssue.Issue> = []
  const unread: Array<Path> = []

  const skipped = (path: Path) => skippedPlaces.has(pointer(path))
  // Every place that holds a skipped place below it, found once. Why: asking
  // each place for every skipped place takes time that grows with their
  // product, and a file can hold tens of thousands of both.
  const holders = new Set<string>()
  for (const place of skippedPlaces) {
    if (place === '/') continue
    let at = place
    while (at !== '/') {
      at = at.slice(0, at.lastIndexOf('/')) || '/'
      if (holders.has(at)) break
      holders.add(at)
    }
  }
  const skippedInside = (path: Path) => holders.has(pointer(path))

  const notRead = (path: Path, issue?: SchemaIssue.Issue) => {
    if (issue !== undefined) issues.push(new SchemaIssue.Pointer(path, issue))
    unread.push(path)
  }

  // Decodes with a schema as a whole: the value, or nothing when it does not
  // fit. The caller says which place is then not read.
  const decode = (ast: SchemaAST.AST, value: unknown, path: Path) => {
    const decoded = Schema.decodeUnknownEffect(schemaOf(ast))(
      value,
      options,
    ).pipe(
      Effect.provide(ResultSchemas.layer(schemas)),
      Effect.result,
      Effect.runSync,
    )
    if (Result.isSuccess(decoded)) return Result.succeed(decoded.success)
    issues.push(new SchemaIssue.Pointer(path, decoded.failure.issue))
    return Result.failVoid
  }

  const read = (ast: SchemaAST.AST, value: unknown, path: Path): unknown => {
    const inner = innerOf(ast, value)
    if (inner === undefined) {
      if (skippedInside(path)) {
        unread.push(path)
        return undefined
      }
      const decoded = decode(ast, value, path)
      if (Result.isSuccess(decoded)) return decoded.success
      unread.push(path)
      return undefined
    }
    switch (inner._tag) {
      case 'Objects':
        return readMap(inner, value as YamlMap, path)
      case 'Arrays': {
        const [items = ast] = inner.rest
        return (value as ReadonlyArray<unknown>).map((item, index) => {
          const at = [...path, String(index)]
          // An item that is not read keeps its place, so that the index of
          // every other item is the one of the file.
          return skipped(at) ? undefined : read(items, item, at)
        })
      }
      case 'Union':
        return readKinds(inner, value as YamlMap, path)
    }
  }

  // `keys` are the keys that are read. A key that the map does not take is
  // reported when `excess` holds, and it is not read.
  const readMap = (
    map: SchemaAST.Objects,
    value: YamlMap,
    path: Path,
    keys: ReadonlyArray<SchemaAST.PropertySignature> = map.propertySignatures,
    excess = true,
  ): YamlMap => {
    const entries: Array<readonly [string, unknown]> = []
    const named = new Set(keys.map(({ name }) => String(name)))
    const index = map.indexSignatures[0]
    for (const key of Object.keys(value)) {
      const at = [...path, key]
      if (named.has(key) || skipped(at)) continue
      if (index !== undefined) {
        const item = read(index.type, value[key], at)
        if (item !== undefined) entries.push([key, item])
      } else {
        notRead(
          at,
          excess ? new SchemaIssue.UnexpectedKey(map, value[key]) : undefined,
        )
      }
    }
    for (const signature of keys) {
      const key = String(signature.name)
      const at = [...path, key]
      if (skipped(at)) continue
      const present = Object.hasOwn(value, key)
      if (present && innerOf(signature.type, value[key]) !== undefined) {
        entries.push([key, read(signature.type, value[key], at)])
        continue
      }
      if (present && skippedInside(at)) {
        unread.push(at)
        continue
      }
      // A key that is read as a whole is read in a map of this key alone,
      // so that it gets its default, and a missing key names its place.
      const decoded = decode(
        oneKey(map, signature),
        present ? { [key]: value[key] } : {},
        path,
      )
      if (Result.isFailure(decoded)) {
        unread.push(at)
      } else if (Object.hasOwn(decoded.success as YamlMap, key)) {
        entries.push([key, (decoded.success as YamlMap)[key]])
      }
    }
    // Why fromEntries: it makes each name a key of its own, also `__proto__`.
    return Object.fromEntries(entries)
  }

  // A map whose kind one of its keys names: a stage or an artifact. The
  // kind is chosen as the schema chooses it. A map without a kind that can
  // be read is still read with the keys that every kind has.
  const readKinds = (
    kinds: SchemaAST.Union<SchemaAST.Objects>,
    value: YamlMap,
    path: Path,
  ): YamlMap => {
    const { kind: written, ...rest } = value
    const chosen = decode(chooseKind(kinds), rest, path)
    const kind = Result.isSuccess(chosen)
      ? (chosen.success as YamlMap).kind
      : undefined
    const member = kinds.types.find((type) => kindOf(type) === kind)
    if (member !== undefined) {
      // `kind` is the parsed form's key, and no author writes it.
      if (Object.hasOwn(value, 'kind')) {
        notRead(
          [...path, 'kind'],
          new SchemaIssue.UnexpectedKey(member, written),
        )
      }
      return readMap(member, { ...rest, kind }, path)
    }
    // The kind is not read, and neither is a key that only a kind has.
    unread.push([...path, 'kind'])
    const [first] = kinds.types
    return first === undefined
      ? {}
      : readMap(first, rest, path, sharedKeys(kinds), false)
  }

  if (skipped([])) return { value: undefined, issues, unread: [[]] }
  const value = read(schema.ast, input, [])
  return { value, issues, unread }
}

type YamlMap = { readonly [key: string]: unknown }

function isMap(value: unknown): value is YamlMap {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// The node through which a value is read part by part: a map, a list, or a
// map whose kind one of its keys names. Nothing for a value that is read as
// a whole, and for a value of another shape, which its schema then refuses.
// The default of a key is the last link of its encoding, and it does nothing
// to a value that is there, so it is passed over.
function innerOf(
  ast: SchemaAST.AST,
  value: unknown,
):
  | SchemaAST.Objects
  | SchemaAST.Arrays
  | SchemaAST.Union<SchemaAST.Objects>
  | undefined {
  const links = ast.encoding ?? []
  const last = links.at(-1)
  // The default of a key is a last link whose encoded side is optional and
  // whose decoded side is not. Why the decoded side: `optionalKey` makes
  // both sides optional, and its last link is a transformation of its own.
  const own =
    last !== undefined &&
    SchemaAST.isOptional(last.to) &&
    !SchemaAST.isOptional(ast)
      ? links.slice(0, -1)
      : links
  if (SchemaAST.isSuspend(ast) && own.length === 0) {
    return innerOf(ast.thunk(), value)
  }
  if (ast.checks !== undefined) return undefined
  if (SchemaAST.isObjects(ast) && own.length === 0) {
    const [index, ...more] = ast.indexSignatures
    const byText =
      index === undefined ||
      (more.length === 0 &&
        SchemaAST.isString(index.parameter) &&
        index.parameter.checks === undefined)
    return byText && isMap(value) ? ast : undefined
  }
  if (SchemaAST.isArrays(ast) && own.length === 0) {
    return ast.elements.length === 0 &&
      ast.rest.length === 1 &&
      Array.isArray(value)
      ? ast
      : undefined
  }
  const [link, ...more] = own
  if (
    SchemaAST.isUnion(ast) &&
    link !== undefined &&
    more.length === 0 &&
    SchemaAST.isObjects(link.to) &&
    ast.types.every(
      (type) => SchemaAST.isObjects(type) && kindOf(type) !== undefined,
    )
  ) {
    return isMap(value)
      ? (ast as SchemaAST.Union<SchemaAST.Objects>)
      : undefined
  }
  return undefined
}

// The kind that a member of a union of kinds carries in its key `kind`.
function kindOf(map: SchemaAST.AST): string | undefined {
  if (!SchemaAST.isObjects(map)) return undefined
  const kind = map.propertySignatures.find(({ name }) => name === 'kind')
  return kind !== undefined && SchemaAST.isLiteral(kind.type)
    ? String(kind.type.literal)
    : undefined
}

// The keys that every kind has, such as `needs` of a stage, with the schema
// of the first kind.
function sharedKeys(
  kinds: SchemaAST.Union<SchemaAST.Objects>,
): ReadonlyArray<SchemaAST.PropertySignature> {
  const [first, ...others] = kinds.types
  return (first?.propertySignatures ?? []).filter(
    ({ name }) =>
      name !== 'kind' &&
      others.every((other) =>
        other.propertySignatures.some((signature) => signature.name === name),
      ),
  )
}

const schemas = new WeakMap<SchemaAST.AST, Schema.Top>()

function schemaOf(
  ast: SchemaAST.AST,
): Schema.Codec<unknown, unknown, ResultSchemas> {
  let schema = schemas.get(ast)
  if (schema === undefined) {
    schema = Schema.make<Schema.Top>(ast)
    schemas.set(ast, schema)
  }
  return schema as Schema.Codec<unknown, unknown, ResultSchemas>
}

// A map of one key of a map, with the words of that map.
const oneKeys = new WeakMap<
  SchemaAST.Objects,
  Map<SchemaAST.PropertySignature, SchemaAST.Objects>
>()

function oneKey(
  map: SchemaAST.Objects,
  signature: SchemaAST.PropertySignature,
): SchemaAST.Objects {
  let byKey = oneKeys.get(map)
  if (byKey === undefined) {
    byKey = new Map()
    oneKeys.set(map, byKey)
  }
  let one = byKey.get(signature)
  if (one === undefined) {
    one = new SchemaAST.Objects([signature], [], map.annotations)
    byKey.set(signature, one)
  }
  return one
}

// The map with its kind chosen by the schema of a union of kinds, and its
// keys not read yet: the link of the union, to a map of any values.
const choosers = new WeakMap<SchemaAST.AST, SchemaAST.AST>()

function chooseKind(kinds: SchemaAST.Union<SchemaAST.Objects>): SchemaAST.AST {
  let chooser = choosers.get(kinds)
  if (chooser === undefined) {
    const { indexSignatures } = Schema.Record(Schema.String, Schema.Unknown).ast
    chooser = new SchemaAST.Objects(
      [],
      indexSignatures,
      undefined,
      undefined,
      kinds.encoding,
    )
    choosers.set(kinds, chooser)
  }
  return chooser
}
