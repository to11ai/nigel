import type { CaseResult } from '../cases/suite.ts'
import type { Problem } from '../definition/problem.ts'
import type { parse } from './commands.ts'

export interface Terminal {
  tty?: boolean
  columns?: number
  ascii?: boolean
  ci?: boolean
  noColor?: boolean
}

export function renderer({ tty, columns = 80, ascii, ci, noColor }: Terminal) {
  const paint = (code: number, text: string) =>
    tty && !noColor && !ci ? `\x1b[${code}m${text}\x1b[0m` : text
  const error = paint(31, ascii ? 'Error:' : '✗')
  const success = paint(32, ascii ? 'OK' : '✓')
  const command = (text: string) => paint(36, text)
  const heading = (text: string) => paint(1, text)
  const dim = (text: string) => paint(2, text)
  const attention = paint(33, '!')
  const masked = (count: number) =>
    `  ${attention} Masked possible secrets: ${count.toLocaleString('en-US')}`

  function quoteAt(text: string, offset: number) {
    const gutter = ascii ? '  | ' : '  │ '
    const below = tty && offset > 0 && offset + gutter.length + 2 > columns
    let result = below ? `\n${gutter}` : gutter
    let used = below ? 0 : offset
    for (const char of summary(text)) {
      // Allow two cells for non-ASCII even when the terminal counts one.
      const width = char > '~' ? 2 : 1
      if (tty && used && used + width > columns - gutter.length) {
        result += `\n${gutter}`
        used = 0
      }
      result += char
      used += width
    }
    return result
  }

  const quote = (text: string) => quoteAt(text, 0)
  return {
    error,
    success,
    attention,
    command,
    heading,
    quote,
    quoteLines: (text: string) => text.split('\n').map(quote).join('\n'),
    quoteAt,
    dim,
    masked,
  }
}

export function renderHelp(
  help: ReturnType<typeof parse>['help'],
  style: ReturnType<typeof renderer>,
) {
  return [
    style.heading(`${help.name} ${help.version}`),
    help.description,
    '',
    `Usage: ${style.command(help.usage)}`,
    ...help.commands.map((c) => `  ${style.command(c.name)}  ${c.description}`),
    ...help.arguments.map(
      (a) =>
        `  ${a.name}  ${a.type} ${a.required ? '(required)' : a.default === null ? '(optional)' : `(default: ${a.default} in the current directory)`}`,
    ),
    '',
    style.heading(
      help.options.some((o) => o.repeatable)
        ? 'Options (once unless marked repeatable, before --)'
        : 'Options (each at most once, before --)',
    ),
    ...help.options.map(
      (o) => `  ${[...o.aliases, o.name].join(', ')}  ${o.description}`,
    ),
    '  Everything after -- is literal.',
    '',
    style.heading('Examples'),
    ...help.examples.map((e) => `  ${style.command(e)}`),
  ].join('\n')
}

const unsafe =
  /(?![\n\t])[\p{Cc}\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/gu

export function plain(text: string): string {
  return text.replace(unsafe, '�')
}

export function jsonLine(value: unknown): string {
  return JSON.stringify(value).replace(
    unsafe,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}

export function summary(text: string): string {
  return plain(text).replace(/[\n\t\u2028\u2029]/gu, ' ')
}

export function renderProblem(p: Problem, grouped = false): string {
  const file = grouped ? '' : `${p.file ?? ''}:`
  const where =
    p.line === undefined ? '' : `, line ${p.line}, column ${p.column}`
  const hint = p.hint ? ` ${p.hint}` : ''
  return summary(
    `${p.level}: ${file}${p.path}: ${p.message}${hint} [${p.code}${where}]`,
  )
}

export function renderCase({
  name,
  expected,
  actual,
  problems,
  actions,
}: CaseResult): string[] {
  const lines = [`${problems.length ? 'fail' : 'pass'}: ${name}`]
  for (const { stage, exit_code } of actions ?? []) {
    const hint =
      exit_code === 127
        ? ' Check that the command exists in the test runtime.'
        : ''
    lines.push(
      `  action ${stage}: ${exit_code === undefined ? 'no exit code' : `exit ${exit_code}`}.${hint}`,
    )
  }
  for (const p of problems) {
    if (p.kind === 'path') {
      lines.push(
        `  path differs at entry ${p.position}`,
        `  expected: [${expected.path.join(', ')}]`,
        `  actual: [${actual.path.join(', ')}]`,
      )
    } else if (p.kind === 'stall') {
      lines.push(
        `  stall: state ${actual.state}, stage ${actual.stage ?? '(none)'}, last event ${p.event}`,
      )
    } else if ('gate' in p) {
      lines.push(`  unused: gate ${p.gate} opening ${p.opening}`)
    } else if (p.kind === 'action_result') {
      lines.push(
        `  The action did not return the expected exit and JSON. Check the expected result for ${p.stage}. [action_result]`,
      )
    } else if (p.kind === 'action_output') {
      lines.push(
        `  Published files differ from the case. Check the paths and UTF-8 bytes in outputs for ${p.stage}. [action_output]`,
      )
    } else if ('entry' in p) {
      const label = p.kind === 'unused_output' ? 'unused output' : p.kind
      lines.push(`  ${label}: stage ${p.stage} entry ${p.entry}`)
    } else {
      lines.push(
        `  ${p.kind}: expected ${expected[p.kind]}, actual ${actual[p.kind] ?? '(none)'}`,
      )
    }
  }
  return lines.map(summary)
}
