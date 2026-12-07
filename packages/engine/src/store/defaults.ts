// The default numbers that the code reads, one key for each part. The table
// of default numbers in docs/design/implementation.md holds the same numbers,
// and a number changes in both together.

import { definitionLimits } from '../definition/limits.ts'

export const defaults = {
  // The events in one page of a thread.
  thread: { page: 500 },
  // The limits of a definition.
  definition: definitionLimits,
} as const
