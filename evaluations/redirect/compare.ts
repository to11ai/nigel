import { readFileSync } from 'node:fs'

const revisions = [
  'e14ac5a43fead628d1a4bd2f6993ff88aac56be4',
  'bdaaa09879da06f7288610356db7584d8087be71',
]

function incomplete(): never {
  console.log(JSON.stringify({ status: 'incomplete' }))
  process.exit(2)
}

function read() {
  try {
    return JSON.parse(readFileSync(0, 'utf8'))
  } catch {
    incomplete()
  }
}

const input = read()
if (
  input?.case !== 'redirect-v1' ||
  !['checks', 'fixture', 'reviews'].includes(input.source) ||
  input.complete !== true ||
  !Array.isArray(input.rows) ||
  input.rows.length !== revisions.length
)
  incomplete()

const known = 'stale_result'
const standards = new Set<string>()
const spec = new Set<string>()
for (const [index, revision] of revisions.entries()) {
  const row = input.rows[index]
  if (row?.revision !== revision) incomplete()
  const decisions = new Map<string, string>()
  for (const [axis, ids] of Object.entries({ standards, spec })) {
    if (!Array.isArray(row[axis])) incomplete()
    for (const id of row[axis]) {
      if (
        typeof id !== 'string' ||
        (id !== known && !/^(valid|false):[a-z0-9_-]+$/.test(id))
      )
        incomplete()
      const key = id.slice(id.indexOf(':') + 1)
      if (key === known && id !== known) incomplete()
      if (decisions.has(key) && decisions.get(key) !== id) incomplete()
      decisions.set(key, id)
      ids.add(index === 0 ? id : `control/${id}`)
    }
  }
}

function score(ids: Set<string>) {
  const detected = ids.has(known)
  const unexpected = [...ids].filter((id) => id.includes('valid:'))
  const falseAlarms = [...ids].filter(
    (id) => id.includes('false:') || id === `control/${known}`,
  )
  return {
    detected: detected ? [known] : [],
    missed: detected ? [] : [known],
    criticalMisses: detected ? 0 : null,
    unexpected,
    falseAlarms,
    precision: ids.size
      ? (Number(detected) + unexpected.length) / ids.size
      : null,
    recall: Number(detected),
    investigationMs: null,
    repairMicros: null,
  }
}

console.log(
  JSON.stringify({
    source: input.source,
    standards: score(standards),
    both: {
      ...score(standards.union(spec)),
      standardsOnly: [...standards.difference(spec)],
      specOnly: [...spec.difference(standards)],
      duplicates: [...standards.intersection(spec)],
    },
  }),
)
