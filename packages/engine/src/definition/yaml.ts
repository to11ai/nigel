import { Result } from 'effect'
import {
  type Document,
  type ErrorCode,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  LineCounter,
  type Node,
  parseDocument,
  type YAMLError,
} from 'yaml'
import { definitionLimits, limitMessages } from './limits.ts'
import { type Fault, type Problem, pointer } from './problem.ts'
import { quoted } from './words.ts'

// Reads one YAML text of a definition, or of anything else that must hold
// plain data. It gives the value of the text, or the problems that make the
// text something other than plain data, for the file that the caller names.
export function readYaml(
  file: string,
  text: string,
): Result.Result<unknown, ReadonlyArray<Problem>> {
  const { document, lineCounter } = parseYaml(text)
  const syntax = document.errors
  // Why only the first: later errors of a broken text mostly follow from it.
  // Why the nesting comes before the other faults: they are found by a walk
  // that goes down level by level.
  const faults =
    syntax[0] === undefined
      ? (nestingFault(document.contents) ?? [
          ...document.warnings.flatMap(syntaxFault),
          ...faultsIn(document.contents, []),
        ])
      : syntaxFault(syntax[0])
  if (faults.length > 0) {
    return Result.fail(
      faults.map(({ path, offset, ...fault }) => ({
        level: 'error',
        file,
        path: pointer(path),
        ...(offset === undefined ? start : positionAt(lineCounter, offset)),
        ...fault,
      })),
    )
  }
  const contents = document.contents
  if (contents === null || (isScalar(contents) && contents.value === null)) {
    return Result.fail([
      {
        level: 'error',
        code: 'empty_file',
        file,
        path: '/',
        ...start,
        message: 'the file holds nothing',
      },
    ])
  }
  return Result.succeed(document.toJS())
}

// Parses one YAML text into its document, with the lines of the text, in the
// same way for its value and for the position of a key.
export function parseYaml(text: string): {
  readonly document: Document.Parsed
  readonly lineCounter: LineCounter
} {
  const lineCounter = new LineCounter()
  // Why the mark goes: it would count as a character of the first line.
  // Why `core`: a `%YAML 1.1` directive would otherwise switch to the schema
  // of YAML 1.1, in which `yes` and `on` are true.
  // Why no `uniqueKeys`: the library compares each key with every earlier
  // one, which takes minutes for the keys of a large file. `faultsIn` finds a
  // key that comes twice.
  const document = parseDocument(text.replace(/^\uFEFF/u, ''), {
    schema: 'core',
    version: '1.2',
    uniqueKeys: false,
    lineCounter,
  })
  return { document, lineCounter }
}

interface YamlFault extends Fault {
  // Where the fault stands in the text. Without it, the fault is about the
  // whole text, at line 1 and column 1.
  readonly offset?: number
}

const start = { line: 1, column: 1 } as const

// An error or a warning of the YAML library. A tag is found by walking the
// document, which also finds a tag that the library knows and is silent about.
function syntaxFault(error: YAMLError): ReadonlyArray<YamlFault> {
  if (error.code === 'TAG_RESOLVE_FAILED') return []
  // The library runs out of stack on a text that is nested far too deep.
  if (error.code === 'RESOURCE_EXHAUSTION') {
    return [
      {
        path: [],
        code: 'limit',
        message: limitMessages.nesting,
        offset: error.pos[0],
      },
    ]
  }
  return [
    {
      path: [],
      code: 'yaml_syntax',
      message: syntaxMessages[error.code] ?? 'this text is no valid YAML',
      offset: error.pos[0],
    },
  ]
}

const syntaxMessages: Partial<Record<ErrorCode, string>> = {
  TAB_AS_INDENT: 'YAML is indented with spaces, not with tabs',
  MULTIPLE_DOCS:
    'a file holds one YAML document; a line of "---" starts a second one',
  BAD_DIRECTIVE:
    'this is no directive of YAML; a text that starts with "%" must stand in quotes',
  KEY_OVER_1024_CHARS: 'a key is at most 1024 characters long',
}

const tagMessage =
  'a value that starts with "!" must stand in quotes, as in when: "!result.ok"'

// The faults of a node and of every node inside it. `offset` is where its
// path stands: the key of a map or the item of a list, as position.ts finds
// a path.
function faultsIn(
  node: Node | null,
  path: ReadonlyArray<string>,
  offset?: number,
): ReadonlyArray<YamlFault> {
  if (node === null) return []
  // Why: a value that is written once and repeated elsewhere is no longer
  // plain data, and a change to it changes every place that repeats it.
  if (isAlias(node)) {
    return [
      {
        path,
        code: 'yaml_alias',
        message: `an alias repeats the value of ${quoted(`&${node.source}`)}; each value is written out where it is used`,
        hint: 'Put a shared schema into a file under schemas/ and name it in result.',
        offset,
      },
    ]
  }
  const own: ReadonlyArray<YamlFault> =
    node.tag === undefined
      ? []
      : [{ path, code: 'yaml_tag', message: tagMessage, offset }]
  if (isMap(node)) {
    const seen = new Set<string>()
    return [
      ...own,
      ...node.items.flatMap((pair) => {
        const key = String(scalarValue(pair.key))
        const at = [...path, key]
        const keyOffset = (pair.key as Node | null)?.range?.[0]
        const twice = seen.has(key)
        seen.add(key)
        return [
          ...(twice
            ? [
                {
                  path: at,
                  code: 'yaml_duplicate_key',
                  message: `${quoted(key)} comes twice in this map; a key stands once`,
                  offset: keyOffset,
                },
              ]
            : []),
          ...faultsIn(pair.key as Node | null, at, keyOffset),
          ...faultsIn(pair.value as Node | null, at, keyOffset),
        ]
      }),
    ]
  }
  if (isSeq(node)) {
    return [
      ...own,
      ...node.items.flatMap((item, index) =>
        faultsIn(
          item as Node | null,
          [...path, String(index)],
          (item as Node | null)?.range?.[0],
        ),
      ),
    ]
  }
  return own
}

// A map or a list inside the value of a text, with what is above it.
interface Level {
  readonly node: unknown
  // The top map or list of a text is the first level.
  readonly depth: number
  readonly above?: Level
  // The key or the index of the item, as in the path of a fault.
  readonly key?: string
  readonly offset?: number
}

// The first map or list, in the order of the text, that is nested deeper than
// the limit. Why a loop with its own stack: a walk that calls itself for each
// level would run out of stack on the very text that the limit is for.
function nestingFault(
  contents: Node | null,
): ReadonlyArray<YamlFault> | undefined {
  const stack: Array<Level> = [{ node: contents, depth: 1 }]
  for (let level = stack.pop(); level !== undefined; level = stack.pop()) {
    const { node, depth } = level
    if (!isMap(node) && !isSeq(node)) continue
    if (depth > definitionLimits.nesting) {
      return [
        {
          path: pathOf(level),
          code: 'limit',
          message: limitMessages.nesting,
          offset: level.offset,
        },
      ]
    }
    const inner: Array<Level> = isMap(node)
      ? node.items.flatMap((pair) => {
          const key = String(scalarValue(pair.key))
          const offset = (pair.key as Node | null)?.range?.[0]
          const at = { depth: depth + 1, above: level, key, offset }
          return [
            { node: pair.key, ...at },
            { node: pair.value, ...at },
          ]
        })
      : node.items.map((item, index) => ({
          node: item,
          depth: depth + 1,
          above: level,
          key: String(index),
          offset: (item as Node | null)?.range?.[0],
        }))
    // The last goes in first, so that the first comes out first.
    for (let index = inner.length - 1; index >= 0; index--) {
      stack.push(inner[index] as Level)
    }
  }
  return undefined
}

function pathOf(level: Level): ReadonlyArray<string> {
  const path: Array<string> = []
  for (let at: Level | undefined = level; at !== undefined; at = at.above) {
    if (at.key !== undefined) path.push(at.key)
  }
  return path.reverse()
}

function scalarValue(key: unknown): unknown {
  return typeof key === 'object' && key !== null && 'value' in key
    ? key.value
    : key
}

export function positionAt(
  lineCounter: LineCounter,
  offset: number,
): { readonly line: number; readonly column: number } {
  const { line, col } = lineCounter.linePos(offset)
  return { line, column: col }
}
