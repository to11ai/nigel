import type { CrossCheck } from './check.ts'

// The shape of the process: every `needs` names a stage of its own level, nothing forms a cycle, every stage can start, and no two stages could run at the same time.
// It finds nothing yet: the change that builds it fills this module.
export const shape: CrossCheck = () => []
