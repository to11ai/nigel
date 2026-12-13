import { canBeNull } from './can-be-null.ts'
import type { CrossCheck } from './check.ts'
import { decides } from './decides.ts'
import { delegation } from './delegation.ts'
import { expressions } from './expressions.ts'
import { files } from './files.ts'
import { names } from './names.ts'
import { notActedOn } from './not-acted-on.ts'
import { producers } from './producers.ts'
import { reads } from './reads.ts'
import { references } from './references.ts'
import { required } from './required.ts'
import { runSize } from './run-size.ts'
import { schemas } from './schemas.ts'
import { shape } from './shape.ts'
import { types } from './types.ts'

// Every cross-check that `validateDefinition` runs, in the order in which
// their problems are reported. Each check is one module of this folder and
// one entry here. A check that a later change adds gets its own module and
// its own line, so that changes made side by side do not touch the same
// lines.
export const crossChecks: ReadonlyArray<CrossCheck> = [
  references,
  shape,
  expressions,
  schemas,
  notActedOn,
  names,
  types,
  reads,
  producers,
  required,
  canBeNull,
  decides,
  delegation,
  runSize,
  files,
]
