// The default numbers that the code reads, one key for each part. The table
// of default numbers in docs/design/implementation.md holds the same numbers,
// and a number changes in both together.

import { definitionLimits } from '../definition/limits.ts'
import { canonicalLimits } from './canonical.ts'

export const defaults = {
  // The limits of a value that is written in the canonical form.
  canonical: canonicalLimits,
  // The events in one page of a thread, and the bytes of the canonical form
  // of the payload of one event.
  thread: { page: 500, payload: 2 * 1024 * 1024 },
  // The bytes of the text of one stored content in UTF-8.
  content: { bytes: 16 * 1024 * 1024 },
  // The parsed definitions that the control plane keeps in memory.
  snapshots: { parsed: 32 },
  // The limits of a definition.
  definition: definitionLimits,
} as const
