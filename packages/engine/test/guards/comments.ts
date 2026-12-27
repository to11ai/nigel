import { Parser } from 'yaml'
import { isCode } from './source.ts'

// One line of a comment, without the marks that begin and end the comment.
export interface Comment {
  readonly line: number
  readonly text: string
  readonly trailing?: boolean
  readonly block?: { lastLine: number; after: string }
}

// The comments of a file. The name of the file says how it writes a
// comment. Nothing for a kind of file that this reader does not know.
//
// No parser of TypeScript or of SQL is a dependency, so the reader walks
// their text. It knows the places where the mark of a comment is no comment:
// a string, a template, a pattern and a quoted name. YAML is read by the
// YAML library.
export function commentsOf(path: string, text: string): Comment[] | undefined {
  if (isCode(path)) return commentsOfCode(text)
  if (/\.sql$/.test(path)) return commentsOfSql(text)
  if (/\.ya?ml$/.test(path)) return commentsOfYaml(text)
  return undefined
}

// The lines of the comment that stands between two places of a text. A line
// of a comment of several lines loses the `*` that begins it, and a line
// without text is left out.
function linesBetween(text: string, from: number, to: number): Comment[] {
  const first = text.slice(0, from).split('\n').length
  const lines = text.slice(from, to).split('\n')
  const start = from - (text[from - 1] === '#' ? 1 : 2)
  const trailing = /\S/.test(
    text.slice(text.lastIndexOf('\n', start) + 1, start),
  )
  const block =
    text.slice(from - 2, from) === '/*'
      ? {
          lastLine: first + lines.length - 1,
          after: text.slice(to + 2, endOfLine(text, to)),
        }
      : undefined
  return lines
    .map((line, index) => ({
      block,
      ...(trailing && { trailing }),
      line: first + index,
      text: line
        .trim()
        .replace(/^\*+(?:\s+|$)/, '')
        .trim(),
    }))
    .filter((comment) => comment.text !== '')
}

function endOfLine(text: string, at: number): number {
  const end = text.indexOf('\n', at)
  return end === -1 ? text.length : end
}

// The words after which a `/` begins a pattern. After every other word it
// divides.
const beforePattern = new Set([
  'await',
  'case',
  'delete',
  'do',
  'else',
  'in',
  'instanceof',
  'new',
  'of',
  'return',
  'throw',
  'typeof',
  'void',
  'yield',
])

function commentsOfCode(text: string): Comment[] {
  const comments: Comment[] = []
  let at = 0
  // Whether the last thing read is a value. A `/` after a value divides, and
  // every other `/` begins a pattern.
  let afterValue = false

  // A string ends at its quote, and at the end of its line when the quote
  // is missing.
  const string = (quote: string): void => {
    at += 1
    while (at < text.length && text[at] !== quote && text[at] !== '\n') {
      at += text[at] === '\\' ? 2 : 1
    }
    if (text[at] === quote) at += 1
  }

  // A template holds code between `${` and `}`, and that code can hold a
  // comment and another template.
  const template = (): void => {
    at += 1
    while (at < text.length && text[at] !== '`') {
      if (text[at] === '\\') at += 2
      else if (text.startsWith('${', at)) {
        at += 2
        code(true)
      } else at += 1
    }
    at += 1
  }

  // Moves behind a pattern. Says no and moves nowhere when the line ends
  // before the pattern does: the `/` was no pattern then.
  const pattern = (): boolean => {
    let inClass = false
    for (let end = at + 1; end < text.length && text[end] !== '\n'; end++) {
      const char = text[end]
      if (char === '\\') end += 1
      else if (char === '[') inClass = true
      else if (char === ']') inClass = false
      else if (char === '/' && !inClass) {
        at = end + 1
        return true
      }
    }
    return false
  }

  // Reads code to the end of the text. Inside a template it reads to the
  // `}` that ends the code of the template.
  const code = (inTemplate: boolean): void => {
    let depth = 0
    while (at < text.length) {
      const char = text[at] ?? ''
      if (char === '"' || char === "'") {
        string(char)
        afterValue = true
      } else if (char === '`') {
        template()
        afterValue = true
      } else if (text.startsWith('//', at)) {
        const end = endOfLine(text, at)
        comments.push(...linesBetween(text, at + 2, end))
        at = end
      } else if (text.startsWith('/*', at)) {
        const close = text.indexOf('*/', at + 2)
        const end = close === -1 ? text.length : close
        comments.push(...linesBetween(text, at + 2, end))
        at = end + 2
      } else if (char === '/' && !afterValue && pattern()) {
        afterValue = true
      } else if (/[\w$]/.test(char)) {
        const word = /[\w$]+/y
        word.lastIndex = at
        const found = word.exec(text)?.[0] ?? char
        afterValue = !beforePattern.has(found)
        at += found.length
      } else if (inTemplate && char === '}' && depth === 0) {
        at += 1
        return
      } else {
        if (char === '{') depth += 1
        if (char === '}') depth -= 1
        if (!/\s/.test(char)) afterValue = char === ')' || char === ']'
        at += 1
      }
    }
  }

  code(false)
  return comments
}

// The mark that opens and closes a text in dollar quotes: `$$` or `$name$`.
// A `$` and a number is a parameter, and a `$` inside a name belongs to it.
const dollarQuote = /(?<![\w$])\$(?:[A-Za-z_]\w*)?\$/y

function commentsOfSql(text: string): Comment[] {
  const comments: Comment[] = []

  // Reads the text between two places.
  const scan = (from: number, to: number): void => {
    let at = from
    // The last word read, in lower case. A comment and white space keep it,
    // and every other character forgets it.
    let word = ''
    while (at < to) {
      const char = text[at]
      dollarQuote.lastIndex = at
      const dollar = char === '$' ? dollarQuote.exec(text)?.[0] : undefined
      if (char === "'" || char === '"') {
        // A doubled quote inside a text stands for one quote. It reads as the
        // end of one text and the beginning of the next, which changes
        // nothing here. In an escape string, `E'...'`, a `\` takes the next
        // character as it is.
        const escapes =
          char === "'" &&
          /[eE]/.test(text[at - 1] ?? '') &&
          !/[\w$]/.test(text[at - 2] ?? '')
        at += 1
        while (at < to && text[at] !== char) {
          at += escapes && text[at] === '\\' ? 2 : 1
        }
        at = Math.min(at + 1, to)
        word = ''
      } else if (dollar !== undefined) {
        // Dollar quotes hold a text, or after `as` or `do` the body of a
        // function or a block, which is SQL with comments. Why the body is
        // read on its own: the read of the body ends at the mark that
        // closes it, whatever the body holds.
        const close = text.indexOf(dollar, at + dollar.length)
        const end = close === -1 || close >= to ? to : close
        if (word === 'as' || word === 'do') scan(at + dollar.length, end)
        at = Math.min(end + dollar.length, to)
        word = ''
      } else if (text.startsWith('--', at)) {
        const end = Math.min(endOfLine(text, at), to)
        comments.push(...linesBetween(text, at + 2, end))
        at = end
      } else if (text.startsWith('/*', at)) {
        // A comment of several lines can hold another one, and ends with the
        // end of the outer one.
        const begin = at + 2
        let depth = 0
        let end = to
        while (at < to) {
          if (text.startsWith('/*', at)) {
            depth += 1
            at += 2
          } else if (text.startsWith('*/', at)) {
            depth -= 1
            at += 2
            if (depth === 0) {
              end = at - 2
              break
            }
          } else at += 1
        }
        comments.push(...linesBetween(text, begin, end))
      } else if (/[A-Za-z_]/.test(char ?? '')) {
        const found = /[\w$]+/y
        found.lastIndex = at
        const read = found.exec(text)?.[0] ?? ''
        word = read.toLowerCase()
        at += read.length
      } else {
        if (!/\s/.test(char ?? '')) word = ''
        at += 1
      }
    }
  }

  scan(0, text.length)
  return comments
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// The mark that opens a heredoc: `-` in group 1 when tabs may stand before
// the word that ends it, and that word in group 2, 3 or 4. An unquoted word
// runs up to a space or an operator. A `<<` before a number shifts it, and
// `<<<` passes a word.
const heredoc =
  /<<(-?)\s*(?:'([^']*)'|"([^"]*)"|\\?([A-Za-z_][^\s;|&()<>'"\\]*))/y

// The comments of a script, by the index of their line. A comment begins at
// a `#` that begins a word, outside a quoted text: at the start of a line,
// after a space, or after an operator such as `;`, `|` or `)`. A shell
// begins a quoted text at every quote, also inside a word, and the text can
// go on over several lines. A `\` takes the next character as it is. The
// lines of a heredoc, up to the line of its word, are text. Between `((` and
// `))` a `<<` shifts and opens no heredoc.
function commentsOfScript(lines: string[]): Array<[number, string]> {
  const comments: Array<[number, string]> = []
  let quote: string | undefined
  let arithmetic = 0
  // The command substitutions, `$(`, that are open.
  let substitutions = 0
  // The heredocs that are open, each with its word, whether tabs may stand
  // before the word (`<<-`), and how deep in `$(` and `((` its `<<` stood.
  const heredocs: Array<{
    readonly word: string
    readonly tabs: boolean
    readonly depth: number
  }> = []
  // Whether a word began before a `\` that ended the line before. The shell
  // joins the two lines there.
  let carried: boolean | undefined
  for (const [index, line] of lines.entries()) {
    // The body of a heredoc begins after the command that opens it, which a
    // `\` at the end of a line, a quote that is still open, or a `$(` or
    // `((` opened after its `<<` carries on to the next. A heredoc inside a
    // `$(` begins on the next line, as the shell reads it, also while a
    // heredoc outside that `$(` waits for its command to end.
    const open =
      carried === undefined && quote === undefined
        ? heredocs.findIndex(
            (pending) => substitutions + arithmetic <= pending.depth,
          )
        : -1
    const pending = heredocs[open]
    if (pending !== undefined) {
      if ((pending.tabs ? line.replace(/^\t+/, '') : line) === pending.word) {
        heredocs.splice(open, 1)
      }
      continue
    }
    // Whether a word begins here: at the start of the line, and after a
    // space or an operator that no `\` takes as it is.
    let boundary = carried ?? true
    carried = undefined
    for (let at = 0; at < line.length; at++) {
      const char = line[at] ?? ''
      const before = line[at - 1]
      heredoc.lastIndex = at
      const opened =
        quote === undefined &&
        arithmetic === 0 &&
        char === '<' &&
        before !== '<' &&
        line[at + 2] !== '<'
          ? heredoc.exec(line)
          : null
      const wasBoundary = boundary
      boundary = false
      if (quote !== undefined) {
        if (quote === '"' && char === '\\') at += 1
        else if (char === quote) quote = undefined
      } else if (char === '\\') {
        if (at === line.length - 1) carried = wasBoundary
        at += 1
      } else if (char === '"' || char === "'") quote = char
      else if (line.startsWith('((', at)) {
        arithmetic += 1
        at += 1
        boundary = true
      } else if (arithmetic > 0 && line.startsWith('))', at)) {
        arithmetic -= 1
        at += 1
        boundary = true
      } else if (char === '$' && line[at + 1] === '(' && line[at + 2] !== '(') {
        substitutions += 1
        at += 1
        boundary = true
      } else if (char === ')' && substitutions > 0) {
        substitutions -= 1
        boundary = true
      } else if (opened !== null) {
        heredocs.push({
          word: opened[2] ?? opened[3] ?? opened[4] ?? '',
          tabs: opened[1] === '-',
          depth: substitutions + arithmetic,
        })
        at += opened[0].length - 1
      } else if (char === '#' && wasBoundary) {
        const comment = line.slice(at + 1).trim()
        if (comment !== '') comments.push([index, comment])
        break
      } else boundary = /[\s;|&()<>]/.test(char)
    }
  }
  return comments
}

// The YAML library reads the file into its tokens, and a comment is a token
// of its own. Why the library: a value of several lines, a quoted value and
// a map in braces each hold a `#` that is no comment, and the library
// knows where each of them ends.
//
// A value of several lines is text and holds no comment. Why `run` is read
// all the same: it holds the script of a step of a workflow, and a shell
// writes a comment as YAML does.
function commentsOfYaml(text: string): Comment[] {
  const comments: Comment[] = []

  const script = (scalar: Record<string, unknown>): void => {
    if (typeof scalar.source !== 'string' || !Array.isArray(scalar.props)) {
      return
    }
    // The script begins behind the line that opens the value.
    let start = 0
    for (const part of scalar.props) {
      if (
        isRecord(part) &&
        typeof part.offset === 'number' &&
        typeof part.source === 'string'
      ) {
        start = Math.max(start, part.offset + part.source.length)
      }
    }
    const first = text.slice(0, start).split('\n').length
    // The lines without the indentation of the value, which the first line
    // with text sets. Why: the shell never sees it, so it is no space
    // between words, and it does not stand before the word that ends a
    // heredoc.
    const lines = scalar.source.split('\n')
    const indent = /^ */.exec(lines.find((line) => line.trim() !== '') ?? '')
    const width = indent?.[0].length ?? 0
    for (const [index, comment] of commentsOfScript(
      lines.map((line) => line.replace(new RegExp(`^ {0,${width}}`), '')),
    )) {
      comments.push({ line: first + index, text: comment })
    }
  }

  const walk = (token: unknown): void => {
    if (Array.isArray(token)) {
      for (const part of token) walk(part)
      return
    }
    if (!isRecord(token)) return
    const { type, offset, source, key, value } = token
    if (
      type === 'comment' &&
      typeof offset === 'number' &&
      typeof source === 'string'
    ) {
      comments.push(...linesBetween(text, offset + 1, offset + source.length))
      return
    }
    if (
      isRecord(key) &&
      typeof key.source === 'string' &&
      // The key as written, also in quotes.
      key.source.replace(/^(['"])(.*)\1$/su, '$2') === 'run' &&
      isRecord(value) &&
      value.type === 'block-scalar'
    ) {
      script(value)
    }
    for (const part of Object.values(token)) walk(part)
  }

  for (const token of new Parser().parse(text)) walk(token)
  return comments.sort((a, b) => a.line - b.line)
}
