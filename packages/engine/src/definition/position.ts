import {
  type Document,
  isMap,
  isScalar,
  isSeq,
  type LineCounter,
  type Node,
  type Pair,
  type YAMLMap,
} from 'yaml'
import { splitFrontMatter } from './agent.ts'
import type { DefinitionFiles } from './parse.ts'
import { segmentsOf } from './problem.ts'
import { type ParsedYaml, parseYaml, positionAt } from './yaml.ts'

// A place in a file: its line and its column, both counted from 1.
export interface Position {
  readonly line: number
  readonly column: number
}

// The position of a path, a JSON pointer, in one file of a definition: the
// key that the path names, or the nearest key above it that the file holds.
// A file that the map does not hold gives nothing.
export function positionOf(
  files: DefinitionFiles,
  file: string,
  path: string,
): Position | undefined {
  return positionsIn(files)(file, path)
}

// Finds positions in the files of a definition, and reads each file once for
// all the paths that are asked for in it. A file whose YAML `parsed` holds is
// not read again.
export function positionsIn(
  files: DefinitionFiles,
  parsed: ReadonlyMap<string, ParsedYaml> = new Map(),
): (file: string, path: string) => Position | undefined {
  const yamlIn = yamlsIn(files, parsed)
  return (file, path) => {
    const yaml = yamlIn(file)
    if (yaml === 'none') return undefined
    return yaml === undefined
      ? start
      : positionIn(yaml.document, yaml.lineCounter, path)
  }
}

// Finds the names that the files of a definition hold at a path: the keys
// of a map, or the indexes of a list, in the order of the file. A path
// that the file does not hold, or that holds neither, has none. They are
// the places below the path that `positionsIn` finds a key of.
export function keysIn(
  files: DefinitionFiles,
  parsed: ReadonlyMap<string, ParsedYaml> = new Map(),
): (file: string, path: string) => ReadonlyArray<string> {
  const yamlIn = yamlsIn(files, parsed)
  return (file, path) => {
    const yaml = yamlIn(file)
    if (yaml === 'none' || yaml === undefined) return []
    const node = nodeAt(yaml.document, path)
    if (isMap(node)) return [...keysOf(node).keys()]
    if (isSeq(node)) {
      return node.items.flatMap((item, index) =>
        item === undefined || item === null ? [] : [String(index)],
      )
    }
    return []
  }
}

// The YAML of each file, read once. `none` for a file that is not there.
function yamlsIn(
  files: DefinitionFiles,
  parsed: ReadonlyMap<string, ParsedYaml>,
): (file: string) => ParsedYaml | undefined | 'none' {
  const read = new Map<string, ParsedYaml | undefined>(parsed)
  return (file) => {
    // Why own: a name such as `toString` is a property of every object.
    const text = Object.hasOwn(files, file) ? files[file] : undefined
    if (text === undefined) return 'none'
    if (!read.has(file)) read.set(file, yamlOf(file, text))
    return read.get(file)
  }
}

const start: Position = { line: 1, column: 1 }

// The YAML of a file. The YAML of an agent file is its front matter, which
// starts at the top of the file, so its lines are the lines of the file.
function yamlOf(file: string, text: string) {
  const yaml = file.endsWith('.md') ? splitFrontMatter(text)?.frontMatter : text
  return yaml === undefined ? undefined : parseYaml(yaml)
}

function positionIn(
  document: Document.Parsed,
  lineCounter: LineCounter,
  path: string,
): Position {
  // A path that the file holds no key of is the whole file.
  const offset = walk(document, path).at?.range?.[0]
  return offset === undefined ? start : positionAt(lineCounter, offset)
}

// The value at a path, when the file holds the whole path.
function nodeAt(document: Document.Parsed, path: string): unknown {
  const { node, whole } = walk(document, path)
  return whole ? node : undefined
}

// Down the path for as long as the file holds it: the last key or item
// found, its value, and whether the whole path was found.
function walk(
  document: Document.Parsed,
  path: string,
): {
  readonly at: Node | undefined
  readonly node: unknown
  readonly whole: boolean
} {
  let node: unknown = document.contents
  let at: Node | undefined
  for (const segment of segmentsOf(path)) {
    if (isMap(node)) {
      const pair = keysOf(node).get(segment)
      if (pair === undefined) return { at, node, whole: false }
      at = pair.key as Node
      node = pair.value
    } else if (isSeq(node) && /^(0|[1-9][0-9]*)$/u.test(segment)) {
      const item = node.items[Number(segment)]
      if (item === undefined || item === null) return { at, node, whole: false }
      at = item as Node
      node = item
    } else return { at, node, whole: false }
  }
  return { at, node, whole: true }
}

// The entries of a map by their keys, made once for each map.
// Why: a file can hold tens of thousands of keys and as many problems, and
// scanning the map for each of them takes minutes.
const keyIndexes = new WeakMap<YAMLMap, Map<string, Pair>>()

function keysOf(map: YAMLMap): Map<string, Pair> {
  let index = keyIndexes.get(map)
  if (index === undefined) {
    index = new Map()
    for (const item of map.items) {
      const key = isScalar(item.key) ? String(item.key.value) : undefined
      // The first entry wins, as a scan from the top would find it.
      if (key !== undefined && !index.has(key)) index.set(key, item)
    }
    keyIndexes.set(map, index)
  }
  return index
}
