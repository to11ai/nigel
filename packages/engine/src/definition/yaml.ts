import { JsonPointer, Result } from 'effect'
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
import type { Problem } from './problem.ts'

// Reads one YAML text of a definition, or of anything else that must hold
// plain data. It gives the value of the text, or the problems that make the
// text something other than plain data, for the file that the caller names.
export function readYaml(
  file: string,
  text: string,
): Result.Result<unknown, ReadonlyArray<Problem>> {
  const { document, lineCounter } = parseYaml(text)
  const syntax = document.errors.filter(
    (error) => error.code !== 'DUPLICATE_KEY',
  )
  // Why only the first: later errors of a broken text mostly follow from it.
  const faults =
    syntax[0] === undefined
      ? [
          ...document.warnings.flatMap(syntaxFault),
          ...faultsIn(document.contents, []),
        ]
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
  const document = parseDocument(text.replace(/^\uFEFF/u, ''), {
    schema: 'core',
    version: '1.2',
    lineCounter,
  })
  return { document, lineCounter }
}

interface Fault {
  readonly path: ReadonlyArray<string>
  readonly code: string
  readonly message: string
  readonly hint?: string
  // Where the fault stands in the text. Without it, the fault is about the
  // whole text, at line 1 and column 1.
  readonly offset?: number
}

const start = { line: 1, column: 1 } as const

// An error or a warning of the YAML library. A tag is found by walking the
// document, which also finds a tag that the library knows and is silent about.
function syntaxFault(error: YAMLError): ReadonlyArray<Fault> {
  if (error.code === 'TAG_RESOLVE_FAILED') return []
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
): ReadonlyArray<Fault> {
  if (node === null) return []
  // Why: a value that is written once and repeated elsewhere is no longer
  // plain data, and a change to it changes every place that repeats it.
  if (isAlias(node)) {
    return [
      {
        path,
        code: 'yaml_alias',
        message: `an alias repeats the value of "&${node.source}"; each value is written out where it is used`,
        hint: 'Put a shared schema into a file under schemas/ and name it in result.',
        offset,
      },
    ]
  }
  const own: ReadonlyArray<Fault> =
    node.tag === undefined
      ? []
      : [{ path, code: 'yaml_tag', message: tagMessage, offset }]
  if (isMap(node)) {
    return [
      ...own,
      ...node.items.flatMap((pair, index) => {
        const key = String(scalarValue(pair.key))
        const at = [...path, key]
        const keyOffset = (pair.key as Node | null)?.range?.[0]
        const twice = node.items
          .slice(0, index)
          .some((earlier) => String(scalarValue(earlier.key)) === key)
        return [
          ...(twice
            ? [
                {
                  path: at,
                  code: 'yaml_duplicate_key',
                  message: `"${key}" comes twice in this map; a key stands once`,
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

// A JSON pointer. The spec writes the whole file as `/`.
function pointer(path: ReadonlyArray<string>): string {
  return `/${path.map(JsonPointer.escapeToken).join('/')}`
}
