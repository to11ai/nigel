import { specialistSources, text } from './review.ts'

// Derive the same checklist from the stage inputs at review and publication.
export function checklistFor(
  reviews: string[],
  outstanding: number,
  evaluateSkills: boolean,
  inputs: NodeJS.ProcessEnv = process.env,
) {
  const {
    TREE: tree,
    CHECK: check,
    PLAN,
    EVALUATION: status,
    EVALUATION_REASON: reason,
    EVALUATION_ID: id,
  } = inputs
  const plan = Number(PLAN)
  if (
    !tree ||
    !/^[a-f0-9]{40}$/.test(tree) ||
    check !== 'passed' ||
    !text(PLAN) ||
    !Number.isSafeInteger(plan) ||
    plan < 0 ||
    !(evaluateSkills
      ? status === 'complete' && id && /^[a-f0-9]{64}$/.test(id)
      : status === 'skipped' && text(reason))
  )
    return
  const roles = new Set(reviews.map((review) => review.split(':').at(-1)))
  return {
    tree,
    check,
    plan,
    evaluation: status === 'complete' ? { status, id } : { status, reason },
    reviews,
    skipped: [...specialistSources, 'security']
      .filter((source) => !roles.has(source))
      .map((source) => ({
        source,
        reason: 'No matching change or pending finding',
      })),
    outstanding,
  }
}
