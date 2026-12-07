import type { ReadDefinition } from '../parse.ts'
import type { Problem } from '../problem.ts'

// What a cross-check is given. A cross-check reads only what the parser
// read, and never a file. Why an object: a later input, such as the names
// of the stored secrets, is a new key and changes no check.
export interface CrossCheckInput {
  readonly read: ReadDefinition
  // The names of the secrets that the deployment has stored. Without them
  // nothing is said about stored secrets.
  readonly storedSecrets?: ReadonlyArray<string> | undefined
}

// One cross-check: how the files of a definition fit together. It returns
// its problems with a file and a path and without a position, which
// `validateDefinition` adds. It leaves out a part that was not read, so it
// never repeats a fault of parsing. It does not throw.
export type CrossCheck = (input: CrossCheckInput) => ReadonlyArray<Problem>
