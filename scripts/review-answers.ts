import { object, review, revision, runReview, text } from './review.ts'

function key(source: string, id: string) {
  return `${source}\0${id}`
}

function index(items: unknown) {
  if (!Array.isArray(items)) return
  const byFinding = new Map<string, Record<string, unknown>>()
  for (const item of items) {
    if (!object(item) || !text(item.source) || !text(item.id)) return
    const name = key(item.source, item.id)
    if (byFinding.has(name)) return
    byFinding.set(name, item)
  }
  return byFinding
}

export function checkAnswers(input: unknown, reviewer?: string) {
  const { build, sources, findings } = review(input)
  if (
    !object(input) ||
    !build ||
    (reviewer !== undefined && !sources.includes(reviewer))
  )
    return
  const { answers, answerHead, replies = [], followUps = [] } = input
  const binding = Object.entries({ ...build, answerHead })
  const matches = (record: Record<string, unknown>) =>
    binding.every(([field, value]) => record[field] === value)
  if (
    !object(answers) ||
    answers.version !== 2 ||
    !revision(answerHead) ||
    !matches(answers)
  )
    return
  const items = index(answers.items)
  const decisions = index(replies)
  const allowed = index(followUps)
  if (!items || items.size !== findings.length || !decisions || !allowed) return
  const pending = new Set<string>()
  const prepared = []
  for (const { source, ...finding } of findings) {
    const id = finding.id
    const name = key(source, id)
    const item = items.get(name)
    if (!item) return
    const { disposition, correction, verification, evidence, reference } = item
    let answer: Record<string, string>
    if (disposition === 'fixed' && text(correction) && text(verification)) {
      answer = { id, disposition, correction, verification }
    } else if (disposition === 'not_applicable' && text(evidence)) {
      const reply = decisions.get(name)
      if (!reply) pending.add(source)
      else if (
        reply.decision !== 'accepted' ||
        !matches(reply) ||
        reply.evidence !== evidence
      )
        return
      decisions.delete(name)
      answer = { id, disposition, evidence }
    } else if (
      disposition === 'follow_up' &&
      text(reference) &&
      (finding.severity === 'medium' || finding.severity === 'low') &&
      allowed.get(name)?.reference === reference
    ) {
      answer = { id, disposition, reference }
    } else return
    if (source === reviewer) prepared.push({ ...finding, answer })
  }
  if (decisions.size) return
  if (reviewer)
    return {
      version: 2,
      ...build,
      answerHead,
      source: reviewer,
      findings: prepared,
    }
  if (pending.size) return { status: 'review', sources: [...pending] }
  return { status: 'complete' }
}

if (import.meta.main)
  runReview(
    (input) =>
      (process.argv.length <= 3 && checkAnswers(input, process.argv[2])) || {
        status: 'ask',
      },
  )
