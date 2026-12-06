import { JsonPointer } from 'effect'
import {
  type Document,
  isMap,
  isScalar,
  isSeq,
  type LineCounter,
  type Node,
} from 'yaml'
import { splitFrontMatter } from './agent.ts'
import type { DefinitionFiles } from './parse.ts'
import { parseYaml, positionAt } from './yaml.ts'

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
// all the paths that are asked for in it.
export function positionsIn(
  files: DefinitionFiles,
): (file: string, path: string) => Position | undefined {
  const read = new Map<string, ReturnType<typeof yamlOf>>()
  return (file, path) => {
    const text = files[file]
    if (text === undefined) return undefined
    if (!read.has(file)) read.set(file, yamlOf(file, text))
    const yaml = read.get(file)
    return yaml === undefined
      ? start
      : positionIn(yaml.document, yaml.lineCounter, path)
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
  let node: unknown = document.contents
  let at: Node | undefined
  // Down the path for as long as the file holds it.
  for (const segment of segmentsOf(path)) {
    if (isMap(node)) {
      const pair = node.items.find(
        (item) => isScalar(item.key) && String(item.key.value) === segment,
      )
      if (pair === undefined) break
      at = pair.key as Node
      node = pair.value
    } else if (isSeq(node) && /^(0|[1-9][0-9]*)$/u.test(segment)) {
      const item = node.items[Number(segment)]
      if (item === undefined || item === null) break
      at = item as Node
      node = item
    } else break
  }
  // A path that the file holds no key of is the whole file.
  const offset = at?.range?.[0]
  return offset === undefined ? start : positionAt(lineCounter, offset)
}

// The keys of a JSON pointer. The spec writes the whole file as `/`.
function segmentsOf(path: string): ReadonlyArray<string> {
  return path === '/'
    ? []
    : path.slice(1).split('/').map(JsonPointer.unescapeToken)
}
