import type { CaseResult } from '../cases/suite.ts'
import type { Problem } from '../definition/problem.ts'

const unsafe =
  /(?![\n\t])[\p{Cc}\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/gu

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

export function renderProblem(p: Problem): string {
  const where =
    p.line === undefined ? '' : `, line ${p.line}, column ${p.column}`
  const hint = p.hint ? ` ${p.hint}` : ''
  return summary(
    `${p.level}: ${p.file ?? ''}:${p.path}: ${p.message}${hint} [${p.code}${where}]`,
  )
}

export function renderCase({
  name,
  expected,
  actual,
  problems,
}: CaseResult): string[] {
  const lines = [`${problems.length ? 'fail' : 'pass'}: ${name}`]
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
