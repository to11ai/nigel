import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { inventory } from './ci-trials.ts'
import { collect } from './collect-tests.ts'

const reference = '71cc55df865e4534bbe01fec92f8104030fa79e4'
const digest =
  '795abe7f8a66765887d63099b0b3bc2077526c0714fab4ed32403019f3005879'

type Change = {
  from: string
  disposition: 'moved' | 'consolidated' | 'removed'
  to: string
  reason: string
}

export function reconcile(
  original: string[],
  current: string[],
  changes: Change[],
) {
  const {
    missing,
    unexpected: added,
    duplicate,
  } = inventory(new Set(original), current)
  const surviving = new Set(current)
  const repeated = inventory(surviving, original).duplicate
  const lost = new Set(missing)
  const replacements = new Map<string, Change>()
  const invalid = []
  for (const change of changes) {
    const { from, to, reason, disposition } = change
    if (
      !lost.has(from) ||
      !surviving.has(to) ||
      !reason?.trim() ||
      !['moved', 'consolidated', 'removed'].includes(disposition)
    ) {
      invalid.push(change)
      continue
    }
    lost.delete(from)
    replacements.set(from, change)
  }
  const mapping = original
    .filter((id) => !lost.has(id))
    .map(
      (from) =>
        replacements.get(from) ?? {
          from,
          disposition: 'retained',
          to: from,
          reason: 'Same purpose, file and full name.',
        },
    )
  return {
    complete:
      original.length > 0 &&
      !lost.size &&
      !invalid.length &&
      !duplicate.length &&
      !repeated.length,
    missing: [...lost],
    added,
    duplicate,
    repeated,
    invalid,
    mapping,
  }
}

if (import.meta.main) {
  const [path, ledger, extra] = process.argv.slice(2)
  assert(
    path && !extra,
    'Usage: node scripts/test-inventory.ts reference.json [changes.json]',
  )
  const original = JSON.parse(readFileSync(path, 'utf8'))
  assert(
    original.revision === reference &&
      hash('sha256', JSON.stringify(original.cases)) === digest,
    `Expected the complete runtime inventory at ${reference}`,
  )
  const changes = ledger ? JSON.parse(readFileSync(ledger, 'utf8')) : []
  assert(Array.isArray(changes), 'Expected an array of changes')
  const current = await collect()
  const report = reconcile(original.cases, current.cases, changes)
  const complete = report.complete && current.database?.complete === true
  console.log(JSON.stringify({ reference, ...current, ...report, complete }))
  if (!complete) process.exitCode = 1
}
