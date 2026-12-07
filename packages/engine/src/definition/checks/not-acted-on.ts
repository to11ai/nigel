import type { CrossCheck } from './check.ts'

// Warnings for what 0.1 accepts and does not act on, for secrets and for images, and the parts that were not checked.
// It finds nothing yet: the change that builds it fills this module.
export const notActedOn: CrossCheck = () => []
