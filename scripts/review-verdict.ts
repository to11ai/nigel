import { review, runReview } from './review.ts'

runReview((input) => {
  const { verdict, counts, reason } = review(input)
  return { verdict, counts, reason }
})
