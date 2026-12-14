import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Schema, type SchemaAST } from 'effect'
import { type InputType, inputTypeOf } from '../../src/store/input.ts'
import {
  engineRoot,
  filesUnder,
  importsOf,
  isCode,
  type SourceFile,
} from './source.ts'

// What the two guards of typed inputs share: what a way into the engine is,
// which input a function declares, and where an input holds a text without a
// type.

// The folders of the core that hold the ways in, and the core itself. A file
// of `src` outside the core is a caller of the engine.
const waysFolders = ['src/store', 'src/engine', 'src/runs']
const core = ['src/definition', ...waysFolders]

const inside = (path: string, folders: ReadonlyArray<string>) =>
  folders.some((folder) => path.startsWith(`${folder}/`))

/** What a file exports under a name, as the file is loaded. */
export interface Exported {
  /** The file, relative to the engine. */
  readonly path: string
  readonly name: string
  readonly value: unknown
}

/** What a loaded module exports. */
export function exportsOf(
  path: string,
  module: Readonly<Record<string, unknown>>,
): Exported[] {
  return Object.entries(module).map(([name, value]) => ({ path, name, value }))
}

// Why not a class and not a schema: both are functions to `typeof`, and a
// way in is neither. A class is constructed, and a schema is handed on.
const isCalled = (value: unknown) =>
  typeof value === 'function' &&
  !Schema.isSchema(value) &&
  !/^class\b/.test(Function.prototype.toString.call(value))

/** The schema that a function declares as its input, or nothing. */
export function inputOf(value: unknown): Schema.Top | undefined {
  const input =
    typeof value === 'function' ? Reflect.get(value, 'input') : undefined
  return Schema.isSchema(input) ? input : undefined
}

/**
 * The ways in among what the store, the engine and the runs export: a
 * function that a file of `src` outside the core imports, or that no file of
 * `src` imports, so that only a caller which is not built yet can call it.
 * An import of a whole module counts as an import of each of its names.
 */
export function waysInAmong(
  exported: ReadonlyArray<Exported>,
  files: ReadonlyArray<SourceFile>,
): Exported[] {
  const sources = files.map(({ path, text }) => ({
    path,
    imports: importsOf(text),
  }))
  const importers = (way: Exported) =>
    sources.filter(
      (file) =>
        file.path !== way.path &&
        file.imports.some(
          ({ specifier, names }) =>
            specifier.startsWith('.') &&
            join(dirname(file.path), specifier) === way.path &&
            (names === undefined || names.includes(way.name)),
        ),
    )
  return exported.filter((way) => {
    if (!inside(way.path, waysFolders) || !isCalled(way.value)) return false
    const by = importers(way)
    return by.length === 0 || by.some((file) => !inside(file.path, core))
  })
}

/** Loads the code of `src` and gives what it exports, and its files. */
export async function loadSource(): Promise<{
  readonly exported: ReadonlyArray<Exported>
  readonly files: ReadonlyArray<SourceFile>
}> {
  const files = (await filesUnder(['src'])).filter(({ path }) => isCode(path))
  const exported: Exported[] = []
  for (const { path } of files) {
    const module = await import(pathToFileURL(join(engineRoot, path)).href)
    exported.push(...exportsOf(path, module))
  }
  return { exported, files }
}

/** For each file, the reason of each function in it that a guard lists. */
export type Listed = Readonly<Record<string, Readonly<Record<string, string>>>>

const toWrite =
  'declare it with ownerInput, runnerInput or storeInput, or list it in test/guards/ways-in.test.ts with why it takes no text of a caller that reaches the database'

/**
 * What is wrong between the ways in and the list: a way in that neither
 * declares its input nor is listed, one that does both, and an entry of the
 * list that is no way in.
 */
export function waysInProblems(
  ways: ReadonlyArray<Exported>,
  listed: Listed,
): string[] {
  const problems: string[] = []
  for (const way of ways) {
    const declared = inputOf(way.value) !== undefined
    const reason = listed[way.path]?.[way.name]
    if (!declared && reason === undefined) {
      problems.push(
        `${way.path} exports ${way.name}, which is a way into the engine: ${toWrite}`,
      )
    }
    if (declared && reason !== undefined) {
      problems.push(
        `${way.path}: ${way.name} declares its input, so take it off the list`,
      )
    }
  }
  for (const [path, names] of Object.entries(listed)) {
    for (const name of Object.keys(names)) {
      if (!ways.some((way) => way.path === path && way.name === name)) {
        problems.push(
          `${path}: ${name} is listed and is no way in: it is not exported, or a file of the core imports it, so take it off the list`,
        )
      }
    }
  }
  return problems
}

/** An input that a function declares, and where. */
export interface DeclaredInput {
  /** The file and the name, as `<file> <name>`. */
  readonly where: string
  readonly schema: Schema.Top
}

/**
 * The inputs that the exports declare: of an exported function, and of each
 * function in an exported map of functions, as the map of the engine tools
 * is one.
 */
export function declaredInputs(
  exported: ReadonlyArray<Exported>,
): DeclaredInput[] {
  return exported.flatMap(({ path, name, value }) => {
    const members: ReadonlyArray<readonly [string, unknown]> =
      typeof value === 'object' && value !== null && !Schema.isSchema(value)
        ? Object.entries(value).map(
            ([member, held]) => [`${name}.${member}`, held] as const,
          )
        : [[name, value]]
    return members.flatMap(([named, held]) => {
      const schema = inputOf(held)
      return schema === undefined ? [] : [{ where: `${path} ${named}`, schema }]
    })
  })
}

// Whether a check of the node gives it one of the types.
const has = (ast: SchemaAST.AST, types: ReadonlyArray<InputType>) =>
  (ast.checks ?? []).some((check) => {
    const type = inputTypeOf(check.annotations)
    return type !== undefined && types.includes(type)
  })

// The kinds of schema that hold no text.
const textless = new Set([
  'Number',
  'Boolean',
  'Null',
  'Undefined',
  'Void',
  'Never',
  'BigInt',
  'Literal',
  'Enum',
])

/** A place of an input that holds a text without a type. */
export interface Untyped {
  /** The path of the place in the input, with `*` for each item. */
  readonly at: string
  /** What to write there. */
  readonly fix: string
}

/**
 * The places of the schema of an input that hold a text without a type: a
 * text that is no `Text` and no `Name`, a value that is no `StoredJson`, a
 * map that is no `TextMap`, and a kind of schema that the guard cannot read,
 * such as a class or one that changes what it decodes.
 */
export function untypedIn(
  ast: SchemaAST.AST,
  at = '',
  seen: ReadonlySet<SchemaAST.AST> = new Set(),
): Untyped[] {
  if (seen.has(ast)) return []
  const below = new Set([...seen, ast])
  const place = at === '' ? '/' : at
  const unread = (what: string): Untyped[] => [
    {
      at: place,
      fix: `${what}, which the guard cannot read: build the input from Struct, Array, Union, Literals and the types Text, Name, StoredJson and TextMap`,
    },
  ]
  if (ast.encoding !== undefined) {
    return unread('a schema that changes what it decodes')
  }
  switch (ast._tag) {
    case 'String':
    case 'TemplateLiteral':
      return has(ast, ['text', 'task', 'project', 'run', 'content'])
        ? []
        : [{ at: place, fix: 'a plain text: give it the type Text or Name' }]
    case 'Unknown':
    case 'Any':
    case 'ObjectKeyword':
      return has(ast, ['json'])
        ? []
        : [{ at: place, fix: 'a plain value: give it the type StoredJson' }]
    case 'Objects':
      return [
        ...(ast.indexSignatures.length === 0 || has(ast, ['map'])
          ? []
          : [{ at: place, fix: 'a plain map: make it a TextMap' }]),
        ...ast.propertySignatures.flatMap(({ name, type }) =>
          untypedIn(type, `${at}/${String(name)}`, below),
        ),
        ...ast.indexSignatures.flatMap(({ type }) =>
          untypedIn(type, `${at}/*`, below),
        ),
      ]
    case 'Arrays':
      return [...ast.elements, ...ast.rest].flatMap((item) =>
        untypedIn(item, `${at}/*`, below),
      )
    case 'Union':
      return ast.types.flatMap((type) => untypedIn(type, at, below))
    case 'Suspend':
      return untypedIn(ast.thunk(), at, below)
    default:
      return textless.has(ast._tag)
        ? []
        : unread(`a schema of the kind ${ast._tag}`)
  }
}

/**
 * For each declared input, by its `where`, the reason of each place that its
 * way in judges itself, by its path.
 */
export type Judged = Readonly<Record<string, Readonly<Record<string, string>>>>

/**
 * What is wrong in the inputs: each place that holds a text without a type
 * and that `judged` does not list, and each entry of `judged` that is no
 * such place.
 */
export function untypedProblems(
  inputs: ReadonlyArray<DeclaredInput>,
  judged: Judged = {},
): string[] {
  const untyped = inputs.flatMap(({ where, schema }) =>
    untypedIn(schema.ast).map(({ at, fix }) => ({ where, at, fix })),
  )
  return [
    ...untyped
      .filter(({ where, at }) => judged[where]?.[at] === undefined)
      .map(({ where, at, fix }) => `${where} ${at} is ${fix}`),
    ...Object.entries(judged).flatMap(([where, places]) =>
      Object.keys(places)
        .filter(
          (at) => !untyped.some((one) => one.where === where && one.at === at),
        )
        .map(
          (at) =>
            `${where} ${at} is listed as judged by its way in, and it is no place of the input that holds a text without a type, so take it off the list`,
        ),
    ),
  ]
}

/**
 * The imports of a whole module of the store, the engine or the runs by a
 * file of `src`. Why they are refused: the guard cannot tell which names
 * such an import takes, so it would take every function of the module for
 * one that the core imports, and none of them for a way in.
 */
export function wholeImports(files: ReadonlyArray<SourceFile>): string[] {
  return files.flatMap((file) =>
    importsOf(file.text)
      .filter(
        ({ specifier, names }) =>
          names === undefined &&
          specifier.startsWith('.') &&
          inside(join(dirname(file.path), specifier), waysFolders),
      )
      .map(
        ({ line, specifier }) =>
          `${file.path}:${line} imports the whole of ${specifier}: import the names that it uses`,
      ),
  )
}
