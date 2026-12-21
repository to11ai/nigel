import { readFileSync } from 'node:fs'
import { relative, sep } from 'node:path'

type Family = {
  tier: 'mandatory' | 'affected' | 'scheduled'
  reason: string
  fault: string
  cases: readonly string[]
}

export type DatabaseCase = { file: string; name: string; projectName: string }

export function reconcile(collection: DatabaseCase[], families: Family[]) {
  const counts = { mandatory: 0, affected: 0, scheduled: 0 }
  const reviewed = new Map<string, Family['tier']>()
  const overlaps = new Set<string>()
  for (const family of families) {
    if (
      !Object.hasOwn(counts, family.tier) ||
      !family.reason.trim() ||
      !family.fault.trim() ||
      !Array.isArray(family.cases) ||
      !family.cases.length
    )
      throw Error('Invalid database family')
    for (const id of family.cases) {
      if (reviewed.has(id)) overlaps.add(id)
      reviewed.set(id, family.tier)
    }
  }
  const seen = new Map<string, number>()
  for (const { file, name, projectName } of collection) {
    const path = relative('packages/engine/test', file).split(sep).join('/')
    if (
      projectName !== 'database' ||
      typeof name !== 'string' ||
      !name ||
      !path.endsWith('.test.ts') ||
      path.startsWith('..') ||
      path.includes(' > ')
    )
      throw Error('Invalid database case')
    const id = `${path} > ${name}`
    seen.set(id, (seen.get(id) ?? 0) + 1)
  }
  const added: string[] = []
  const duplicates: string[] = []
  for (const [id, n] of seen) {
    const tier = reviewed.get(id)
    if (!tier) added.push(id)
    if (n > 1) duplicates.push(id)
    if (!tier || n > 1 || overlaps.has(id)) counts.mandatory += n
    else counts[tier]++
  }
  const missing = [...reviewed.keys()].filter((id) => !seen.has(id))
  const complete =
    seen.size > 0 &&
    !added.length &&
    !missing.length &&
    !overlaps.size &&
    !duplicates.length
  return {
    complete,
    counts,
    added: added.sort(),
    missing: missing.sort(),
    overlaps: [...overlaps].sort(),
    duplicates: duplicates.sort(),
  }
}

// Why whole files: the affected graph follows file imports. A mixed file
// must keep its mandatory cases even without a known path to the edit.
export function databaseTiers(collection: DatabaseCase[]) {
  const files = new Map<string, Family['tier']>()
  let families: Family[]
  let review: ReturnType<typeof reconcile>
  try {
    families = JSON.parse(
      readFileSync('scripts/database-inventory.json', 'utf8'),
    )
    review = reconcile(collection, families)
  } catch {
    return { files, review: null }
  }
  if (review.complete) {
    for (const { tier, cases } of families) {
      for (const id of cases) {
        const file = `test/${id.split(' > ')[0]}`
        const prior = files.get(file)
        files.set(file, prior && prior !== tier ? 'mandatory' : tier)
      }
    }
  }
  return { files, review }
}

if (import.meta.main) {
  const families = JSON.parse(
    readFileSync(new URL('./database-inventory.json', import.meta.url), 'utf8'),
  )
  const report = reconcile(JSON.parse(readFileSync(0, 'utf8')), families)
  console.log(JSON.stringify(report))
  if (!report.complete) process.exitCode = 1
}
