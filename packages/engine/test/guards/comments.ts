import { isCode } from './source.ts'

// One line of a comment, without the marks that begin and end the comment.
export interface Comment {
  readonly line: number
  readonly text: string
}

// The comments of a file. The name of the file says how it writes a
// comment. Nothing for a kind of file that this reader does not know.
//
// No parser is a dependency of the tests, so the reader walks the text. It
// knows the places where the mark of a comment is no comment: a string, a
// template, a pattern and a quoted name.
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
  return text
    .slice(from, to)
    .split('\n')
    .map((line, index) => ({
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

function commentsOfSql(text: string): Comment[] {
  const comments: Comment[] = []
  let at = 0
  while (at < text.length) {
    const char = text[at]
    if (char === "'" || char === '"') {
      // A doubled quote inside a text stands for one quote. It reads as the
      // end of one text and the beginning of the next, which changes nothing
      // here.
      const end = text.indexOf(char, at + 1)
      at = end === -1 ? text.length : end + 1
    } else if (text.startsWith('--', at)) {
      const end = endOfLine(text, at)
      comments.push(...linesBetween(text, at + 2, end))
      at = end
    } else if (text.startsWith('/*', at)) {
      // A comment of several lines can hold another one, and ends with the
      // end of the outer one.
      const from = at + 2
      let depth = 0
      let end = text.length
      while (at < text.length) {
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
      comments.push(...linesBetween(text, from, end))
    } else at += 1
  }
  return comments
}

// The first line of a value of several lines: `key: |` or `key: >`, also as
// an item of a list.
const opensValue =
  /^(\s*)(-\s+)?(?:([^\s#'"][^:#]*):\s+)?[|>][-+0-9]*\s*(?:#.*)?$/

// YAML is read line by line: a comment begins at a `#` that begins the line
// or follows a space, outside a quoted value.
//
// The lines of a value of several lines are text and hold no comment. Why
// `run` is read all the same: it holds the script of a step of a workflow,
// and a shell writes a comment as YAML does.
function commentsOfYaml(text: string): Comment[] {
  const comments: Comment[] = []
  // The value of several lines that is open: the column that its lines lie
  // behind, and whether it is a script.
  let value: { column: number; script: boolean } | undefined
  for (const [index, line] of text.split('\n').entries()) {
    const indent = line.length - line.trimStart().length
    if (value !== undefined && line.trim() !== '' && indent <= value.column) {
      value = undefined
    }
    if (value !== undefined && !value.script) continue
    if (value === undefined) {
      const opened = opensValue.exec(line)
      if (opened !== null) {
        const [, spaces = '', dash = '', key] = opened
        value = {
          column: spaces.length + (key === undefined ? 0 : dash.length),
          script: key === 'run',
        }
      }
    }
    let quote: string | undefined
    for (let at = 0; at < line.length; at++) {
      const char = line[at]
      const before = line[at - 1]
      if (quote !== undefined) {
        if (quote === '"' && char === '\\') at += 1
        else if (quote === "'" && char === "'" && line[at + 1] === "'") at += 1
        else if (char === quote) quote = undefined
      } else if (
        (char === '"' || char === "'") &&
        (before === undefined || /[\s[{,:]/.test(before))
      ) {
        // Why the quote must begin a value: the apostrophe of "it's" begins
        // no quoted value, and would hide a comment behind it.
        quote = char
      } else if (char === '#' && (before === undefined || /\s/.test(before))) {
        const comment = line.slice(at + 1).trim()
        if (comment !== '') comments.push({ line: index + 1, text: comment })
        break
      }
    }
  }
  return comments
}
